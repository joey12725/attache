import { z } from "zod"
import { bounded, dateAt, failure, instant, key, minute, requireThat } from "../core/util.ts"
import type { Store } from "../core/store.ts"
import type { Installation } from "../core/installation.ts"
import type { Client, Submission, Event } from "../surfaces/jobs.ts"

export const roles = z.enum([
  "morning.draft",
  "morning.deliver",
  "alarm.playback",
  "work.reconcile",
  "work.intake",
  "taste.review",
  "attention.goodnight",
])
export type ScheduledRole = z.infer<typeof roles>
export type RoleBinding = { role: ScheduledRole; target: "home" | "dm" | "passive" }
export type Occurrence = {
  acceptedAt: number
  id: string
  owner: string
  digest: string
  revision: 1
  date: string
  role: ScheduledRole
  target: RoleBinding["target"]
  state: "pending" | "running" | "done" | "failed" | "cancelled"
  generation: number
  progress: string
  proof?: string
}
export const dailyPlan = z
  .object({
    morning: z.boolean(),
    goodnight: z
      .string()
      .regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/)
      .optional(),
  })
  .strict()
export type DailyPlan = z.output<typeof dailyPlan> & {
  wake?: (s: AbortSignal) => Promise<number | undefined>
}
const internalRoles = (plan?: DailyPlan): ScheduledRole[] => [
  ...(plan?.morning ? (["morning.draft", "morning.deliver"] as const) : []),
  ...(plan?.goodnight ? (["attention.goodnight"] as const) : []),
]
export function uniqueSchedules(bindings: Record<string, RoleBinding>, daily?: DailyPlan) {
  const local = internalRoles(daily)
  return !Object.values(bindings).some((b) => local.includes(b.role))
}
export class ScheduledJobs {
  system: Installation
  store: Store
  bindings: Record<string, RoleBinding>
  daily?: DailyPlan
  nextLookup = 0
  wake?: number
  constructor(system: Installation, bindings: Record<string, RoleBinding>, daily?: DailyPlan) {
    requireThat(uniqueSchedules(bindings, daily), "conflict")
    this.system = system
    this.store = system.runtime.store
    this.bindings = { ...bindings }
    this.daily = daily
    for (const role of internalRoles(daily)) this.bindings["@" + role] = { role, target: "dm" }
  }
  async schedule(kind: "morning" | "ordinary") {
    const daily = this.daily
    if (!daily) return
    const now = this.store.clock.now(),
      date = this.date(),
      s = this.system.runtime.settings,
      zone = s.profile.timeZone
    const queue = (role: ScheduledRole) => {
      const client: Client = { id: "@" + role, role: "job", project: "daily", environment: s.installation }
      this.submit(client, { id: role, session: date, text: role, target: "dm" })
    }
    if (kind === "ordinary") {
      if (daily.goodnight) {
        const at = instant(date, daily.goodnight, zone)
        if (now >= at && now < at + 90 * minute) queue("attention.goodnight")
      }
      return
    }
    if (!daily.morning) return
    const send = instant(date, s.morning.send, zone),
      start = instant(date, s.morning.start, zone)
    if (daily.wake && now < send && now >= this.nextLookup) {
      this.nextLookup = now + 5 * minute
      try {
        this.wake = await bounded(1800, daily.wake)
      } catch {
        this.store.metric("morning", "custom-wake-unavailable")
      }
    }
    const expected = instant(date, s.morning.wake, zone)
    const wake = this.wake && dateAt(this.wake, zone) === date ? Math.min(expected, this.wake) : expected
    const due = Math.min(send, wake - 35 * minute)
    if (this.date() !== date) return
    if (now >= due) queue("morning.deliver")
    else if (now >= Math.min(start, due - 45 * minute)) queue("morning.draft")
  }
  date() {
    return dateAt(this.store.clock.now(), this.system.runtime.settings.profile.timeZone)
  }
  submit(client: Client, input: Submission) {
    const config = this.bindings[client.id]
    requireThat(
      client.role === "job" &&
        Object.hasOwn(this.bindings, client.id) &&
        !input.images?.length &&
        !input.model &&
        config.target === input.target &&
        input.text === config.role &&
        input.session === this.date(),
      "auth",
    )
    const id = key("scheduled", client.id, client.environment, client.project, input.id, input.session)
    const digest = key(config, input)
    const row = this.store.get<Occurrence>("job-command", id)
    if (row) {
      requireThat(row.digest === digest, "conflict")
      return row
    }
    const job: Occurrence = {
      acceptedAt: this.store.clock.now(),
      id,
      owner: client.id,
      digest,
      revision: 1,
      date: input.session,
      role: config.role,
      target: config.target,
      state: "pending",
      generation: 0,
      progress: "Accepted the registered occurrence",
    }
    requireThat(
      this.store.add("job-command", id, job, { status: "pending", due: this.store.clock.now() }),
      "conflict",
    )
    return job
  }
  get(c: Client, id: string) {
    const job = this.store.get<Occurrence>("job-command", id)
    requireThat(c.role === "job" && job?.owner === c.id, "auth")
    return job
  }
  status(c: Client, id: string, after = 0) {
    const j = this.get(c, id)
    const events: Event[] = this.store
      .rows<{ text: string }>("job-command-event", { group: id, after })
      .map((r) => ({ seq: r.seq, type: "checkpoint", text: r.data.text }))
    return { state: j.state, events, progress: j.progress, text: j.proof ? j.progress : undefined }
  }
  cancel(c: Client, id: string) {
    const j = this.get(c, id)
    if (j.state === "pending") {
      j.state = "cancelled"
      j.progress = "Cancelled before execution"
      this.store.put("job-command", id, j, { status: j.state })
      return "Stopped."
    }
    return j.state === "running"
      ? "Already processing. Any submitted effect will be reconciled."
      : "That occurrence ended."
  }
  async execute(j: Occurrence) {
    const s = this.system,
      m = s.morning,
      now = this.store.clock.now()
    requireThat(
      Object.hasOwn(this.bindings, j.owner) &&
        this.bindings[j.owner].role === j.role &&
        this.bindings[j.owner].target === j.target &&
        j.date === this.date(),
      "expired",
    )
    switch (j.role) {
      case "morning.draft":
      case "morning.deliver": {
        requireThat(m && j.target === "dm", "missing-capability")
        const { report, status } = await m.run({ draft: j.role === "morning.draft" })
        requireThat(
          j.role === "morning.draft" ||
            (status.dm &&
              status.video &&
              status.artifact &&
              status.markdown &&
              status.memory &&
              !status.linkGaps),
          "partial",
        )
        return key(report.id, j.role, status.dm)
      }
      case "alarm.playback": {
        requireThat(m && j.target === "home", "missing-capability")
        requireThat(now >= j.acceptedAt && now - j.acceptedAt <= 90_000, "expired")
        const status = await m.alarm()
        requireThat(status.playing, "partial")
        return status.playing
      }
      case "work.intake":
        await s.intake.poll()
        return key(j.id, now)
      case "work.reconcile":
        await s.runtime.tick()
        return key(j.id, now)
      case "taste.review": {
        const rows = this.store.rows<{ domain: string }>("taste", { status: "labeled" })
        return key(
          [...new Set(rows.map((x) => x.data.domain))].map((domain) => s.learning.calibration(domain)),
        )
      }
      case "attention.goodnight": {
        requireThat(j.target === "dm", "auth")
        requireThat(now >= j.acceptedAt && now - j.acceptedAt <= 90 * minute, "expired")
        const decision = await s.decisions.night()
        requireThat(!!decision.delivered || decision.quiet === true, "partial")
        return decision.delivered ?? key(j.date, "quiet")
      }
    }
  }
  async poll(lane: "all" | "alarm" | "morning" | "ordinary" = "all", boot = false) {
    if (lane === "all" || lane === "morning") await this.schedule("morning")
    if (lane === "all" || lane === "ordinary") await this.schedule("ordinary")
    const now = this.store.clock.now()
    const entries = this.store.rows<Occurrence>("job-command", { due: boot ? Number.MAX_SAFE_INTEGER : now })
    for (const r of entries) {
      const kind =
        r.data.role === "alarm.playback"
          ? "alarm"
          : r.data.role.startsWith("morning.")
            ? "morning"
            : "ordinary"
      if (lane !== "all" && lane !== kind) continue
      if ((r.due ?? Infinity) > now && (!boot || r.data.state !== "running")) continue
      const job = this.store.tx(() => {
        const row = this.store.get<Occurrence>("job-command", r.id)
        if (!row || row.generation !== r.data.generation || !["pending", "running"].includes(row.state))
          return
        row.state = "running"
        row.generation++
        this.store.put("job-command", r.id, row, { status: row.state, due: now + 10 * minute })
        return row
      })
      if (!job) continue
      try {
        job.proof = await bounded(9 * minute, () => this.execute(job))
        job.progress = "Verified " + job.role
        job.state = "done"
      } catch (e) {
        job.state = "failed"
        job.progress = "Unverified " + job.role + " (" + failure(e) + ")"
      }
      if (this.store.get<Occurrence>("job-command", r.id)?.generation !== job.generation) continue
      this.store.tx(() => {
        const retry =
          job.owner.startsWith("@") &&
          job.state === "failed" &&
          job.generation <= 3 &&
          job.date === this.date() &&
          ["morning.deliver", "attention.goodnight"].includes(job.role)
        if (retry) job.state = "pending"
        this.store.put("job-command", r.id, job, {
          status: job.state,
          due: retry ? this.store.clock.now() + minute * 2 ** (job.generation - 1) : undefined,
        })
        this.store.add(
          "job-command-event",
          key(r.id, job.generation),
          { text: job.progress },
          { group: r.id },
        )
      })
    }
  }
}
