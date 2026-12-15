import { readFileSync } from "node:fs"
import { z } from "zod"
import { Fault, day, excerpt, hour, key, minute, redact } from "../core/util.ts"
import { zone } from "../core/settings.ts"
import type { Store } from "../core/store.ts"
import { contract, Ledger, type Execution, type Job } from "./monitor.ts"
import { cadence, describe, latest, next, schedule, type Schedule } from "./recurrence.ts"

// The job manifest (spec/06 OP3, OP5) and the host that runs Attaché's
// recurring jobs. One record per periodic job found on a previous scheduler
// (Hermes, server cron, userscripts, containers or the memory service), with
// the owner's keep, keep-as-is, merge or kill decision. Only enabled records hosted by Attaché with runner "host" are
// executed here. The morning and goodnight roles stay with ScheduledJobs, so
// nothing is scheduled twice. Everything else is a registry row for the drift
// scan and the monitor.
const slug = z.string().regex(/^[a-z][a-z0-9.-]{0,80}$/)
export const decisions = z.enum(["keep", "keep-as-is", "merge", "kill"])
export const effectClass = z.enum(["RO", "RIW", "PHY", "CP", "$"])
// Model families only. A numbered release resolves from the live catalog.
export const family = z.enum(["none", "luna", "sol", "astra"])
const destination = z
  .string()
  .regex(
    /^(?:none|morning|discord:[a-z0-9-]+|plane:[a-z0-9-]+|ha:[a-z0-9_.]+|calendar:[a-z0-9-]+|local:[a-z0-9_./-]+|memory:[a-z0-9_-]+)$/,
  )
export const entry = z
  .object({
    id: slug,
    title: z.string().min(1).max(120),
    purpose: z.string().min(1).max(400),
    source: z
      .object({
        system: z.enum(["hermes", "cron", "userscript", "container", "attache"]),
        id: z.string().min(1).max(120),
        name: z.string().min(1).max(160),
      })
      .strict(),
    decision: decisions,
    reason: z.string().min(1).max(600),
    into: slug.optional(),
    host: z.enum(["attache", "server", "memory", "none"]),
    runner: z.enum(["host", "scheduled-jobs", "external", "none"]),
    owner: z.enum(["assistant", "owner", "memory", "operator"]),
    schedule,
    zone,
    enabled: z.boolean(),
    action: slug.optional(),
    model: family,
    budget: z
      .object({
        runMinutes: z.number().positive().max(240),
        modelCalls: z.int().nonnegative().max(400),
      })
      .strict(),
    effect: effectClass,
    destination,
    failures: destination,
    severity: z.enum(["core", "background", "alarm", "backup"]),
    catchUp: z.enum(["none", "once"]),
    graceMinutes: z
      .int()
      .nonnegative()
      .max(7 * 24 * 60),
    dependencies: z.array(slug).max(12),
    proof: z.string().min(1).max(300),
    needs: z.array(z.string().min(1).max(160)).max(8).default([]),
    text: z.string().max(600).optional(),
    // Handler scope, such as the Plane project identifiers a worker reads.
    scope: z
      .array(z.string().regex(/^[A-Za-z0-9_-]{1,40}$/))
      .max(10)
      .optional(),
  })
  .strict()
export type Entry = z.output<typeof entry>
export const manifest = z
  .object({
    version: z.literal(1),
    observed: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    jobs: z.array(entry).min(1).max(200),
  })
  .strict()
  .superRefine((m, ctx) => {
    const ids = new Set<string>()
    const problem = (i: number, message: string) =>
      ctx.addIssue({ code: "custom", path: ["jobs", i], message })
    m.jobs.forEach((j, i) => {
      if (ids.has(j.id)) problem(i, "duplicate id " + j.id)
      ids.add(j.id)
    })
    m.jobs.forEach((j, i) => {
      if (
        j.decision === "merge" &&
        !(
          j.into &&
          m.jobs.some((x) => x.id === j.into && (x.decision === "keep" || x.decision === "keep-as-is"))
        )
      )
        problem(i, j.id + ": merge needs into, naming a kept record")
      if (j.decision !== "merge" && j.into) problem(i, j.id + ": only a merge names into")
      if (j.decision === "kill" && (j.enabled || j.host !== "none" || j.runner !== "none"))
        problem(i, j.id + ": a killed job is disabled with no host")
      if (j.decision === "keep" && j.host !== "attache") problem(i, j.id + ": keep means Attaché hosts it")
      if (j.decision === "keep-as-is" && j.host === "attache")
        problem(i, j.id + ": keep-as-is stays off Attaché")
      if (j.host === "attache" && j.runner === "host" && !j.action)
        problem(i, j.id + ": a hosted job needs an action")
      if (j.runner === "host" && j.host !== "attache") problem(i, j.id + ": only Attaché runs host jobs")
      if (j.model === "none" && j.budget.modelCalls > 0) problem(i, j.id + ": no model, no model calls")
      if (j.model === "astra") problem(i, j.id + ": scheduled work never uses astra")
      if (j.effect === "PHY" || j.effect === "$")
        problem(i, j.id + ": recurring jobs carry no physical or paid effect")
      if (j.action === "reminder" && !j.text) problem(i, j.id + ": a reminder needs text")
    })
  })
export type Manifest = z.output<typeof manifest>
export const manifestFile = new URL("../../config/assistant/jobs.example.json", import.meta.url)
export function loadManifest(file: string | URL = manifestFile): Manifest {
  return manifest.parse(JSON.parse(readFileSync(file, "utf8")))
}

const ms = (minutes: number) => Math.max(1, Math.round(minutes * minute))
// The monitor's registry record for a manifest entry.
export function toContract(j: Entry, now: number): Job {
  const every = cadence(j.schedule, j.zone, now)
  const grace = ms(j.graceMinutes)
  return contract.parse({
    id: j.id,
    owner: j.owner,
    host: j.host === "none" ? "retired" : j.host,
    continuous: every < hour,
    zone: j.zone,
    schedule: describe(j.schedule),
    cadence: every,
    grace,
    deadline: ms(j.budget.runMinutes),
    // A missed one-shot stays useful for a week. A recurring job catches up only its latest occurrence.
    catchUp: j.catchUp === "none" ? grace : j.schedule.kind === "once" ? 7 * day : Math.max(grace, every),
    overlap: "skip",
    severity: j.severity,
    dependencies: j.dependencies,
    freshness: Math.max(every * 2, grace),
    schema: "job." + j.id,
    minimum: 0,
    canary: "job." + j.id,
    proof: "receipt",
    repair: "none",
    limit: 0,
    backfill: "none",
    alertOwner: "assistant",
    retired: !j.enabled || j.decision === "kill",
  })
}

export type Delivery = { receipt: string; sink?: boolean }
export type JobContext = {
  job: Entry
  scheduled: number
  signal: AbortSignal
  checkpoint: (proof: string) => void
  // Count a model call against the job's budget. Throws once it is spent.
  spend: (calls?: number) => void
}
// Silent output is the normal healthy result. A receipt proves the work.
export type JobResult = { output?: string; receipt?: string; silent?: boolean }
export type JobHandler = (ctx: JobContext) => Promise<JobResult>
export type Deliver = (job: Entry, text: string, signal: AbortSignal) => Promise<Delivery>
export type Run = Execution & {
  scheduled: number
  skipped?: number
  delivered?: Delivery
  calls: number
  note?: string
}

export class JobHost {
  store: Store
  jobs: Entry[]
  handlers: Map<string, JobHandler>
  deliver: Deliver
  ledger: Ledger
  constructor(store: Store, m: Manifest, handlers: Record<string, JobHandler>, deliver: Deliver) {
    this.store = store
    this.jobs = m.jobs
    this.handlers = new Map(Object.entries(handlers))
    this.deliver = deliver
    this.ledger = new Ledger(store)
  }
  // Jobs this host runs.
  hosted() {
    return this.jobs.filter(
      (j) => j.host === "attache" && j.runner === "host" && j.enabled && j.decision === "keep",
    )
  }
  // Hosted jobs whose action has no handler yet. They never run silently as healthy.
  missing() {
    return this.hosted().filter((j) => !this.handlers.has(j.action!))
  }
  next(id: string, after = this.store.clock.now()) {
    const j = this.jobs.find((x) => x.id === id)
    return j ? next(j.schedule, j.zone, after) : undefined
  }
  // Start a job's cursor where its previous scheduler left off, such as the
  // last Hermes run, so cutover neither repeats nor drops an occurrence. A job
  // seen for the first time without a seed starts from now.
  seed(id: string, at: number) {
    if (this.store.get<number>("job-cursor", id) === undefined)
      this.store.put("job-cursor", id, at, { group: id })
  }
  // The latest due occurrence per hosted job since its cursor, without running anything.
  due(now = this.store.clock.now()) {
    const out: { job: Entry; at: number; skipped: number }[] = []
    for (const j of this.hosted()) {
      const cursor = this.store.get<number>("job-cursor", j.id)
      if (cursor === undefined) {
        this.seed(j.id, now)
        continue
      }
      // Look back at most 60 days so the superseded count stays exact over a long outage.
      // A one-shot is always found, so a miss is recorded.
      const from = j.schedule.kind === "once" ? cursor : Math.max(cursor, now - 60 * day)
      const { at, count } = latest(j.schedule, j.zone, from, now)
      if (at !== undefined) out.push({ job: j, at, skipped: count - 1 })
    }
    return out
  }
  // Run every due occurrence once. Earlier missed occurrences of the same job
  // are superseded by the latest one and recorded as skipped.
  async tick(signal?: AbortSignal) {
    const runs: Run[] = []
    for (const { job, at, skipped } of this.due()) {
      if (signal?.aborted) break
      runs.push(await this.run(job, at, skipped))
    }
    return runs
  }
  async run(job: Entry, scheduled: number, skipped = 0): Promise<Run> {
    const store = this.store,
      c = toContract(job, store.clock.now())
    store.put("job-cursor", job.id, scheduled, { group: job.id })
    let calls = 0,
      delivered: Delivery | undefined,
      note: string | undefined
    const handler = this.handlers.get(job.action ?? "")
    const exec = await this.ledger.start(c, scheduled, async (s, checkpoint) => {
      if (!handler) return { exit: 2, stderr: "missing-capability: no handler for " + job.action }
      const spend = (n = 1) => {
        calls += n
        if (calls > job.budget.modelCalls) throw new Fault("conflict", "Model-call budget spent")
      }
      const r = await handler({ job, scheduled, signal: s, checkpoint, spend })
      const text = r.output?.trim()
      if (text && !r.silent) {
        delivered = await this.deliver(job, text, s)
        checkpoint("delivered " + delivered.receipt)
      }
      if (r.receipt) note = excerpt(redact(r.receipt), 300)
      const receipt = delivered?.receipt ?? r.receipt
      return { exit: 0, receipt }
    })
    const run: Run = {
      ...exec,
      scheduled,
      calls,
      ...(skipped ? { skipped } : {}),
      ...(delivered ? { delivered } : {}),
      ...(note ? { note } : {}),
    }
    store.put("job-run", key(job.id, scheduled), run, {
      group: job.id,
      status: run.state,
      due: scheduled + 90 * day,
    })
    return run
  }
}

// Compare the manifest with a live scheduler listing. Every enabled job must
// have a record (OP3 drift scan). A job the manifest kills or moves that is
// still enabled is pending the owner's switch, not drift.
export type Listed = { id: string; name: string; enabled: boolean; schedule: string }
export function drift(m: Manifest, system: Entry["source"]["system"], listed: Listed[]) {
  const records = m.jobs.filter((j) => j.source.system === system)
  const byId = new Map(records.map((j) => [j.source.id, j]))
  const unregistered = listed.filter((l) => l.enabled && !byId.has(l.id)).map((l) => l.name)
  const stale = records.filter((j) => !listed.some((l) => l.id === j.source.id)).map((j) => j.id)
  const pendingSwitch = listed
    .filter((l) => l.enabled && byId.get(l.id) && byId.get(l.id)!.decision !== "keep-as-is")
    .map((l) => ({ name: l.name, decision: byId.get(l.id)!.decision }))
  const enabledKeepAsIs = listed.filter((l) => l.enabled && byId.get(l.id)?.decision === "keep-as-is").length
  return {
    listed: listed.length,
    enabled: listed.filter((l) => l.enabled).length,
    unregistered,
    stale,
    pendingSwitch,
    enabledKeepAsIs,
  }
}
// Hermes cron jobs.json rows, reduced to what the drift scan needs.
export function hermesListing(raw: unknown): Listed[] {
  const rows = z
    .object({
      jobs: z.array(
        z
          .object({
            id: z.string(),
            name: z.string(),
            enabled: z.boolean(),
            schedule: z.object({ display: z.string().optional(), expr: z.string().optional() }).passthrough(),
          })
          .passthrough(),
      ),
    })
    .passthrough()
    .parse(raw)
  return rows.jobs.map((j) => ({
    id: j.id,
    name: j.name,
    enabled: j.enabled,
    schedule: j.schedule.display ?? j.schedule.expr ?? "",
  }))
}
export type { Schedule }
