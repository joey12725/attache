import { z } from "zod"
import {
  bounded,
  day,
  excerpt,
  failure,
  hour,
  key,
  minute,
  Mutex,
  redact,
  requireThat,
  sensitive,
  token,
} from "../core/util.ts"
import type { Store } from "../core/store.ts"
import { zone } from "../core/settings.ts"
import type { JobLine } from "../reports/compiler.ts"

const id = z.string().regex(/^[a-z][\w.-]{0,100}$/)
const ms = z.int().positive()
export const contract = z
  .object({
    id,
    owner: id,
    host: id,
    continuous: z.boolean(),
    zone,
    credential: id.optional(),
    schedule: z.string().min(1),
    cadence: ms,
    grace: ms,
    deadline: ms,
    catchUp: ms,
    overlap: z.literal("skip"),
    severity: z.enum(["core", "background", "alarm", "backup"]),
    dependencies: z.array(id),
    freshness: ms,
    schema: id,
    minimum: z.int().nonnegative(),
    allowEmpty: z.string().min(1).optional(),
    canary: id,
    proof: z.enum(["receipt", "manifest", "cursor", "record", "effect"]),
    repair: z.enum(["retry", "refresh-session", "backfill", "restart-collector", "none"]),
    limit: z.int().nonnegative().max(3),
    backfill: z.enum(["window", "resume", "none"]),
    alertOwner: id,
    retired: z.boolean().default(false),
  })
  .strict()
export type Job = z.output<typeof contract>
export type Diagnosis =
  | "healthy"
  | "partial"
  | "hollow"
  | "failed"
  | "hung"
  | "late"
  | "credential"
  | "dependency"
  | "offline"
  | "halted"
  | "skipped"
  | "unknown"
export type Observation = {
  checked: number
  online?: boolean
  lastTimer?: number
  start?: number
  finish?: number
  exit?: number
  running?: boolean
  due?: number
  dependency?: string
  credential?: string
  authenticated?: boolean
  http?: number
  valid?: boolean
  rows?: number
  emptyReason?: string
  claimedHealthy?: boolean
  lastSuccess?: number
  partial?: boolean
  canary?: boolean
  receipt?: string
  destination?: number
  progress?: number
  size?: number
  manifest?: boolean
  bytesComplete?: boolean
  schema?: string
  alarmAt?: number
  weakSource?: boolean
}
export type Reading = {
  id: string
  state: Diagnosis
  reason: string
  cause: string
  at: number
  checked: number
  expires?: number
  misreported: boolean
  lastSuccess?: number
  proof?: string
}
export function diagnose(job: Job, o: Observation, now: number): Reading {
  const checked = Number.isSafeInteger(o.checked) && o.checked > 0 && o.checked <= now ? o.checked : 0
  const observedUntil = checked + Math.min(job.freshness, 30 * minute)
  const startWindow = job.cadence >= day ? job.cadence + job.grace : job.cadence * 2
  const result = (state: Diagnosis, reason: string, cause = job.id): Reading => ({
    id: job.id,
    state,
    reason,
    cause,
    at: now,
    checked,
    proof: o.receipt ? key(o.receipt) : undefined,
    misreported: o.claimedHealthy === true && state !== "healthy" && state !== "halted",
  })
  if (job.retired) return result("halted", "retired")
  if (!checked || now > observedUntil || o.online === undefined)
    return result("unknown", "no current independent observation")
  if (!o.online) return result("offline", "host unreachable", "host." + job.host)
  if (
    [o.lastTimer, o.start, o.finish, o.destination, o.lastSuccess].some(
      (date) => date !== undefined && (!Number.isSafeInteger(date) || date < 0 || date > checked),
    )
  )
    return result("unknown", "evidence postdates or contradicts the observation")
  if (o.lastTimer !== undefined && now - o.lastTimer > 5 * minute)
    return result("late", "timer stopped", "timer." + job.id)
  if (o.authenticated === false || o.http === 401 || o.http === 403)
    return result("credential", "credential rejected", "credential." + (job.credential ?? job.id))
  if (o.dependency && job.dependencies.includes(o.dependency))
    return result("dependency", "required input unavailable", "dependency." + o.dependency)
  if (o.running && o.start !== undefined && now - o.start >= job.deadline)
    return result("hung", "runtime exceeded")
  if (o.due !== undefined && now > o.due + job.grace && (o.start ?? -Infinity) < o.due)
    return result("late", "missed occurrence")
  if (o.start === undefined || o.start > now) return result("unknown", "unverified start")
  if (now - o.start > startWindow) return result("late", "no recent start")
  if (o.running)
    return { ...result("unknown", "in progress"), expires: Math.min(observedUntil, o.start + job.deadline) }
  if (o.finish === undefined || o.finish < o.start || o.finish > now)
    return result("partial", "missing finish")
  if (o.exit === undefined) return result("unknown", "no exit result")
  if (o.exit !== 0 || (o.http !== undefined && (o.http >= 300 || o.http < 200)))
    return result("failed", "run failed")
  if (o.valid !== true || o.schema !== job.schema || o.partial) return result("partial", "shape or coverage")
  if (!Number.isSafeInteger(o.rows) || o.rows! < 0) return result("partial", "invalid yield")
  if (o.rows! < job.minimum || o.rows === 0) {
    if (o.rows !== 0 || !job.allowEmpty || o.emptyReason !== job.allowEmpty || o.canary !== true)
      return result("hollow", "unexpected yield")
  }
  if (o.weakSource || !o.canary) return result("partial", "independent canary missing")
  if (
    !o.receipt ||
    o.destination === undefined ||
    o.destination > now ||
    now - o.destination > job.freshness ||
    (["receipt", "manifest", "effect"].includes(job.proof) && o.destination < o.start)
  )
    return result("partial", "no fresh destination proof")
  if (job.proof === "manifest" && (!o.manifest || !o.bytesComplete || !(o.size! > 0)))
    return result("partial", "backup incomplete")
  if (job.proof === "effect" && !(o.progress! > 0)) return result("partial", "effect not observed")
  // A later local evaluation may shorten the window but can never extend it.
  const expires = Math.min(
    observedUntil,
    o.destination + job.freshness,
    o.start + startWindow,
    o.lastTimer !== undefined ? o.lastTimer + 5 * minute : Infinity,
    o.due !== undefined && o.start < o.due ? o.due + job.grace : Infinity,
  )
  return { ...result("healthy", "verified"), lastSuccess: o.destination, expires }
}

type Incident = {
  cause: string
  since: number
  last: number
  affected: string[]
  attempts: number[]
  closed?: number
  state: Diagnosis
  human?: boolean
  alerted?: number
}
export type Probe = (job: Job, signal: AbortSignal) => Promise<Observation>
export type Recipe = (job: Job, signal: AbortSignal) => Promise<{ human?: boolean; ref: string }>
export class Monitor {
  store: Store
  registry: Map<string, Job>
  probe: Probe
  repair: Partial<Record<Job["repair"], Recipe>>
  lock = new Mutex()
  constructor(store: Store, jobs: Job[], probe: Probe, recipes: Partial<Record<Job["repair"], Recipe>> = {}) {
    this.store = store
    this.probe = probe
    this.repair = recipes
    this.registry = new Map(jobs.map((j) => [j.id, contract.parse(j)]))
    requireThat(this.registry.size === jobs.length && jobs.every((j) => j.repair !== "none" || j.limit === 0))
  }
  drift(list: { id: string; schedule: string; active: boolean }[]) {
    const actual = list.filter((x) => x.active)
    return {
      unknown: actual.filter((x) => !this.registry.has(x.id)).map((x) => x.id),
      changed: actual
        .filter(
          (x) =>
            this.registry.has(x.id) &&
            (this.registry.get(x.id)!.retired || this.registry.get(x.id)!.schedule !== x.schedule),
        )
        .map((x) => x.id),
      missing: [...this.registry.values()]
        .filter((x) => !x.retired && !actual.some((y) => x.id === y.id))
        .map((x) => x.id),
      duplicates: [
        ...new Set(actual.filter((x, i) => actual.findIndex((y) => y.id === x.id) !== i).map((x) => x.id)),
      ],
    }
  }
  async inspect(id: string) {
    const j = this.registry.get(id)
    requireThat(j, "missing-capability")
    const reading = await bounded(4000, (s) => this.probe(j, s)).catch((error): Observation => ({
      checked: this.store.clock.now(),
      online: failure(error) === "auth" ? true : undefined,
      authenticated: false,
    }))
    const r = diagnose(j, reading, this.store.clock.now())
    return this.record(r)
  }
  record(r: Reading) {
    const { store } = this
    requireThat(this.registry.has(r.id) && !sensitive(JSON.stringify(r)))
    return store.tx(() => {
      const last = store.get<Reading>("probe", r.id)
      const previous = last?.checked ?? last?.at ?? 0
      if (last && (previous > r.checked || (previous === r.checked && last.at > r.at))) return last
      if (last?.lastSuccess && !r.lastSuccess) r = { ...r, lastSuccess: last.lastSuccess }
      // Missing evidence or an unfinished retry cannot close a known problem.
      const pending = r.state === "unknown" && last && store.get<Incident>("incident", last.cause)
      if (pending && !pending.closed && pending.affected.includes(r.id)) {
        r = { ...r, cause: pending.cause }
        store.put("probe", r.id, r, { status: r.state, group: r.cause })
        return r
      }
      store.put("probe", r.id, r, { status: r.state, group: r.cause })
      const closed = ["healthy", "halted"].includes(r.state)
      if (last && (closed || last.cause !== r.cause)) {
        const old = store.get<Incident>("incident", last.cause)
        if (old && !old.closed) {
          old.affected = old.affected.filter((x) => x !== r.id)
          if (!old.affected.length) old.closed = r.at
          store.put("incident", old.cause, old, { status: old.closed ? "closed" : "open" })
          if (old.closed)
            store.put("incident-history", key(old.cause, old.since), old, { due: r.at + 90 * day })
        }
      }
      if (!closed && r.reason !== "in progress") {
        const old = store.get<Incident>("incident", r.cause)
        const issue: Incident =
          old && !old.closed
            ? old
            : { cause: r.cause, state: r.state, since: r.at, last: r.at, affected: [], attempts: [] }
        if (!issue.affected.includes(r.id)) issue.affected.push(r.id)
        issue.last = r.at
        issue.state = r.state
        store.put("incident", r.cause, issue, { status: "open" })
      }
      return r
    })
  }
  cases() {
    return this.store.rows<Incident>("incident", { status: "open" }).map((x) => x.data)
  }
  async recover(cause: string) {
    return this.lock.with(cause, async () => {
      const { store } = this,
        now = store.clock.now()
      const incident = store.get<Incident>("incident", cause)
      if (!incident || incident.closed || incident.state === "offline") return "deferred"
      const j = this.registry.get(incident.affected[0])!,
        recipe = this.repair[j.repair]
      if (j.repair === "none" || !recipe) return "unavailable"
      const attempt = store.tx(() => {
        const prior = store
          .rows<{ at: number }>("repair-audit", { group: cause })
          .filter((r) => now - r.data.at < day)
        if (prior.length >= j.limit) return
        const id = token()
        store.put(
          "repair-audit",
          id,
          { at: now, id: j.id, recipe: j.repair },
          { group: cause, status: "reserved", due: now + 90 * day },
        )
        return id
      })
      if (!attempt) return "capped"
      const result = await bounded(Math.min(j.deadline, 60_000), (s) => recipe(j, s)).catch(() => undefined)
      const current = store.get<Incident>("incident", cause)!
      if (!current.closed && current.since === incident.since) {
        current.attempts = [...current.attempts.filter((at) => now - at < day), now]
        current.human = result?.human ?? false
        store.put("incident", cause, current, { status: "open" })
      }
      store.put(
        "repair-audit",
        attempt,
        { at: now, id: j.id, recipe: j.repair, proof: result?.ref ? key(result.ref) : undefined },
        { group: cause, status: result?.ref ? "executed" : "failed", due: now + 90 * day },
      )
      for (const id of incident.affected) await this.inspect(id)
      const verified = incident.affected.every((id) => this.verified(id, now))
      return verified && store.get<Incident>("incident", cause)?.closed ? "verified" : "unresolved"
    })
  }
  falsePositive(cause: string, review: string) {
    const now = this.store.clock.now()
    this.store.add("false-positive", key(cause, review), { at: now }, { group: cause, due: now + 30 * day })
  }
  escalate(issue: Incident) {
    const now = this.store.clock.now(),
      age = now - issue.since
    if (
      issue.closed ||
      issue.alerted ||
      !issue.human ||
      (issue.state === "offline" && issue.affected.every((id) => !this.registry.get(id)?.continuous))
    )
      return
    if (
      this.store.rows("false-positive", { group: issue.cause }).filter((x) => (x.due ?? 0) > now).length >= 2
    )
      return
    const core = issue.affected.some((id) => this.registry.get(id)?.severity !== "background")
    if (age >= (core ? 72 * hour : 14 * day))
      return { cause: issue.cause, since: issue.since, group: "goodnight" }
  }
  acknowledged(cause: string) {
    const incident = this.store.get<Incident>("incident", cause)
    if (incident && !incident.closed)
      this.store.put("incident", cause, { ...incident, alerted: this.store.clock.now() }, { status: "open" })
  }
  verified(id: string, since: number) {
    const j = this.registry.get(id)
    const read = this.store.get<Reading>("probe", id)
    return j && read && read.checked >= since && this.fresh(j, read) ? read.proof : undefined
  }
  private fresh(j: Job, r: Reading, now = this.store.clock.now()) {
    return (
      r.state === "healthy" &&
      r.lastSuccess !== undefined &&
      r.lastSuccess <= r.checked &&
      r.checked <= now &&
      now - r.lastSuccess <= j.freshness &&
      now - r.checked <= Math.min(j.freshness, 30 * minute) &&
      r.expires !== undefined &&
      now <= r.expires
    )
  }
  snapshot(): JobLine {
    const now = this.store.clock.now(),
      active = [...this.registry.values()].filter((j) => !j.retired)
    const incidents = this.cases()
    const pending = new Set(incidents.flatMap((x) => x.affected))
    const issues = incidents.map((x) => ({ name: x.cause, since: x.since }))
    const fresh = active.filter((j) => {
      const r = this.store.get<Reading>("probe", j.id)
      if (!r) return false
      if (this.fresh(j, r, now)) return true
      const until = r.expires ?? r.at
      if (!pending.has(j.id) && until < now && (r.state === "healthy" || r.reason === "in progress"))
        issues.push({ name: j.id + " stale", since: until })
      return false
    })
    const exceptions = issues.sort((a, b) => a.since - b.since || a.name.localeCompare(b.name)).slice(0, 3)
    const repairs = this.store.rows("repair-audit").filter((x) => now - x.updated < day).length
    // Reading a snapshot does not demonstrate that the external watcher ran.
    const at = this.store.get<number>("watcher", "sampled") ?? 0
    return { at, fresh: fresh.length, total: active.length, exceptions, repairs }
  }
}

export type Execution = {
  id: string
  job: string
  generation: number
  start: number
  until: number
  state: string
  checkpoint?: string
  error?: string
  finished?: number
  result?: string
}
export type Execute = (
  signal: AbortSignal,
  checkpoint: (proof: string) => void,
  eligible: () => boolean,
) => Promise<{ exit: number; receipt?: string; stderr?: string }>
export class Ledger {
  store: Store
  constructor(store: Store) {
    this.store = store
  }
  event(run: Execution, phase: string) {
    this.store.put("occurrence", run.id, run, {
      group: run.job,
      status: run.state,
      due: run.start + 90 * day,
    })
    this.store.add(
      "spool",
      token(),
      { ...run, phase, at: this.store.clock.now() },
      { group: run.job, status: "pending" },
    )
  }
  async start(j: Job, scheduled: number, fn: Execute, opts: { ready?: boolean; relevant?: boolean } = {}) {
    const store = this.store,
      now = store.clock.now(),
      id = key(j.id, scheduled)
    requireThat(now >= scheduled && Number.isSafeInteger(scheduled) && !j.retired)
    const reservation = store.tx(() => {
      const old = store.get<Execution>("occurrence", id)
      if (old && old.state !== "running") return { run: old, start: false }
      const lock = store.get<Execution>("occurrence-lock", j.id)
      if (lock && lock.until > now && lock.id === id) return { run: lock, start: false }
      const skip =
        lock && lock.until > now
          ? "overlap"
          : now - scheduled > j.catchUp || opts.relevant === false
            ? "obsolete"
            : opts.ready === false
              ? "prerequisite"
              : ""
      const run: Execution = {
        id,
        job: j.id,
        generation: (lock?.generation ?? 0) + 1,
        start: now,
        until: now + j.deadline,
        state: skip || "running",
      }
      if (skip) {
        run.finished = now
        this.event(run, "skip")
        return { run, start: false }
      }
      store.put("occurrence-lock", j.id, run)
      this.event(run, now - scheduled > j.grace ? "catch-up" : "start")
      return { run, start: true }
    })
    const run = reservation.run
    if (!reservation.start) return run
    const eligible = () => {
      const lock = store.get<Execution>("occurrence-lock", j.id)
      return (
        lock?.id === id &&
        lock.generation === run.generation &&
        lock.until > store.clock.now() &&
        run.state === "running"
      )
    }
    const checkpoint = (ref: string) => {
      requireThat(eligible(), "expired")
      run.checkpoint = key(ref)
      this.event(run, "checkpoint")
    }
    let timedOut = false
    try {
      const result = await bounded(j.deadline, (s) => {
        s.addEventListener(
          "abort",
          () => {
            timedOut = true
          },
          { once: true },
        )
        return fn(s, checkpoint, eligible)
      })
      run.state = !eligible()
        ? "hung"
        : result.exit !== 0
          ? "failed"
          : result.receipt
            ? "unverified"
            : "partial"
      if (result.receipt) run.result = key(result.receipt)
      if (result.stderr) run.error = excerpt(redact(result.stderr.slice(-16000)), 8192)
    } catch (e) {
      run.state =
        failure(e) === "auth"
          ? "credential"
          : timedOut || store.clock.now() - now >= j.deadline
            ? "hung"
            : "failed"
    }
    run.finished = store.clock.now()
    store.tx(() => {
      const lock = store.get<Execution>("occurrence-lock", j.id)
      if (lock?.id !== id || lock.generation !== run.generation) return
      store.put("occurrence-lock", j.id, { ...run, until: run.finished })
      this.event(run, "finish")
    })
    return run
  }
  async flush(write: (id: string, event: Execution) => Promise<string>) {
    let sent = 0
    for (const row of this.store.rows<Execution>("spool", { status: "pending" })) {
      try {
        const receipt = await bounded(2500, () => write(row.id, row.data))
        requireThat(receipt === row.id, "partial")
        this.store.remove("spool", row.id)
        sent++
      } catch {
        break
      }
    }
    return sent
  }
}
