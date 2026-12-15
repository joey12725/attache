import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { dirname } from "node:path"
import { Fault, bounded, failure, html, iso, key, minute, requireThat, safeURL } from "../core/util.ts"
import {
  planeHtml,
  planeText,
  type PlaneWorkspace,
  type Project,
  type WorkItem,
} from "../adapters/plane-workspace.ts"
import { hardBoundary, intakePolicy, openStates, quotedRequest, serverWork } from "./plane-intake.ts"

// The assistant's paced Plane worker, ported from a Hermes paced-worker plugin.
// Every poll counts the open items assigned to the assistant (exact state
// Backlog or In Progress) and dispatches one no more often than 24 hours per
// open item, clamped from 15 minutes to a week.
// It resumes In Progress work before starting Backlog work, then goes by
// priority, rank and age. One item per dispatch: claim it, execute it with
// Attaché's own agent, comment the result in the assistant's voice with every artifact
// linked and read back, then set the final state and read it back.
// Boundaries come before the claim: work for a protected organisation and
// server work without the owner's quoted request get one comment and go to
// the owner (see IntakePolicy in plane-intake.ts).

export const finalStates = ["Done", "Needs owner", "Failed", "Cancelled"] as const
export type FinalState = (typeof finalStates)[number]
export const workerSource = "attache-worker"
const rank: Record<string, number> = { urgent: 0, high: 1, medium: 2, low: 3, none: 4 }

export function workInterval(open: number) {
  return Math.max(15 * minute, Math.min(7 * 24 * 60 * minute, open ? (24 * 60 * minute) / open : Infinity))
}
// Transient failures retry after 15 minutes, doubling to six hours.
export function retryDelay(attempt: number) {
  return Math.min(6 * 60 * minute, 15 * minute * 2 ** Math.max(0, attempt - 1))
}
export const transient = (err: unknown) =>
  ["unavailable", "quota", "partial", "expired", "unknown"].includes(failure(err))

export type Task = {
  project: Project
  item: WorkItem
  key: string
  url: string
  title: string
  state: string
  priority: string
  labels: string[]
  description: string
  request?: { quote: string; source: string; at: string }
  comments: { at: string; text: string; mine: boolean }[]
  attempt: number
}
export type Artifact = { title: string; url: string; verified: boolean }
export type Outcome = {
  state: FinalState
  // The assistant's comment, bottom line first, Markdown subset.
  comment: string
  artifacts: Artifact[]
  // What actually ran, for the local receipt only.
  evidence?: Record<string, unknown>
}
export type Executor = (task: Task, signal: AbortSignal) => Promise<Outcome>

type Retry = { attempt: number; next: number; last: string }
export type WorkerState = {
  lastDispatch?: number
  lease?: { item: string; key: string; attempt: number; at: number }
  retry: Record<string, Retry>
  receipts: {
    key: string
    item: string
    at: string
    attempt: number
    final: FinalState | "retry"
    comment?: string
    artifacts?: string[]
    ms?: number
    reason?: string
  }[]
  polls: { at: string; status: string; open: number; eligible: string[] }[]
}

export type WorkerOptions = {
  ws: PlaneWorkspace
  projects: Project[]
  web: string
  stateFile: string
  execute: Executor
  now?: () => number
  maxAttempts?: number
  // The longest one execution may take.
  budget?: number
}
export type TickResult =
  | { status: "no_eligible_work" | "workload_cooldown" | "locked"; open: number; due?: number }
  | {
      status: "dispatched"
      key: string
      final: FinalState | "retry"
      open: number
      ms: number
      comment?: string
      reason?: string
    }

export class PlaneWorker {
  o: Required<Omit<WorkerOptions, "now">> & { now: () => number }
  constructor(o: WorkerOptions) {
    this.o = { maxAttempts: 3, budget: 30 * minute, now: Date.now, ...o } as PlaneWorker["o"]
  }
  load(): WorkerState {
    if (!existsSync(this.o.stateFile)) return { retry: {}, receipts: [], polls: [] }
    const s = JSON.parse(readFileSync(this.o.stateFile, "utf8")) as Partial<WorkerState>
    return { retry: {}, receipts: [], polls: [], ...s }
  }
  save(s: WorkerState) {
    mkdirSync(dirname(this.o.stateFile), { recursive: true, mode: 0o700 })
    s.receipts = s.receipts.slice(-200)
    s.polls = s.polls.slice(-200)
    const tmp = this.o.stateFile + ".tmp"
    writeFileSync(tmp, JSON.stringify(s, null, 1), { mode: 0o600 })
    renameSync(tmp, this.o.stateFile)
  }
  // One worker at a time; a lock older than the budget belongs to a dead run.
  private lock() {
    const file = this.o.stateFile + ".lock"
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    try {
      if (existsSync(file) && this.o.now() - statSync(file).mtimeMs > this.o.budget + 5 * minute)
        unlinkSync(file)
      closeSync(openSync(file, "wx", 0o600))
      return () => unlinkSync(file)
    } catch {
      return undefined
    }
  }
  // Open items assigned to the assistant, in pick order.
  async eligible(signal: AbortSignal) {
    const me = (await this.o.ws.me(signal)).id
    const out: { project: Project; item: WorkItem; state: string }[] = []
    for (const p of this.o.projects) {
      const states = await this.o.ws.states(p.id, signal)
      const name = new Map(states.map((s) => [s.id, s.name.trim()]))
      for (const item of await this.o.ws.list(p.id, signal)) {
        const state = name.get(item.state) ?? ""
        if (openStates.includes(state.toLowerCase()) && item.assignees.includes(me) && !item.archived_at)
          out.push({ project: p, item, state })
      }
    }
    return out.sort(
      (a, b) =>
        Number(b.state.toLowerCase() === "in progress") - Number(a.state.toLowerCase() === "in progress") ||
        (rank[a.item.priority ?? "none"] ?? 4) - (rank[b.item.priority ?? "none"] ?? 4) ||
        (a.item.sort_order ?? 0) - (b.item.sort_order ?? 0) ||
        a.item.created_at.localeCompare(b.item.created_at),
    )
  }
  async tick(signal: AbortSignal, force = false): Promise<TickResult> {
    const release = this.lock()
    if (!release) return { status: "locked", open: 0 }
    try {
      return await this.run(signal, force)
    } finally {
      release()
    }
  }
  private async run(signal: AbortSignal, force: boolean): Promise<TickResult> {
    const s = this.load(),
      now = this.o.now()
    this.o.ws.forget()
    const all = await this.eligible(signal)
    const ready = all.filter((x) => !(s.retry[x.item.id]?.next > now))
    const poll = (status: string) => {
      s.polls.push({
        at: iso(now),
        status,
        open: all.length,
        eligible: ready.map((x) => this.o.ws.key(x.project, x.item)),
      })
      this.save(s)
    }
    if (!ready.length) {
      poll("no_eligible_work")
      return { status: "no_eligible_work", open: all.length }
    }
    const due = (s.lastDispatch ?? 0) + workInterval(all.length)
    if (!force && s.lastDispatch && now < due) {
      poll("workload_cooldown")
      return { status: "workload_cooldown", open: all.length, due }
    }
    const pick = ready[0]
    const code = this.o.ws.key(pick.project, pick.item)
    const attempt = (s.retry[pick.item.id]?.attempt ?? 0) + 1
    s.lastDispatch = now
    s.lease = { item: pick.item.id, key: code, attempt, at: now }
    poll("dispatch_started")
    const start = performance.now()
    const done = (
      final: FinalState | "retry",
      extra: { comment?: string; reason?: string; artifacts?: string[] },
    ) => {
      const ms = Math.round(performance.now() - start)
      s.receipts.push({ key: code, item: pick.item.id, at: iso(this.o.now()), attempt, final, ms, ...extra })
      delete s.lease
      if (final !== "retry") delete s.retry[pick.item.id]
      this.save(s)
      return { status: "dispatched" as const, key: code, final, open: all.length, ms, ...extra }
    }
    const task = await this.task(pick.project, pick.item, pick.state, attempt, signal)
    // Boundaries first: neither kind is claimed or executed.
    const text = [task.title, task.description].join("\n")
    if (hardBoundary(text)) {
      const comment = await this.finish(
        task,
        {
          state: "Needs owner",
          comment:
            "This one touches an organisation on the protected list, so I'm not doing it as written. I can answer questions, read context and draft a proposed solution, but I don't change their systems or contact anyone for them. Tell me which advisory piece you want and I'll take it from there.",
          artifacts: [],
        },
        "boundary@" + now,
        signal,
      )
      return done("Needs owner", { comment, reason: "hard boundary" })
    }
    const isServer = task.labels.includes(intakePolicy().serverLabel) || serverWork(text)
    if (isServer) {
      const comment = await this.finish(
        task,
        task.request
          ? {
              state: "Needs owner",
              comment:
                "This is server work and it carries your request, but Attaché doesn't have a server approval gate yet, so I haven't touched the host. The plan is in the description. Run it yourself or in T3, or tell me to wait until the gate lands here.",
              artifacts: [],
            }
          : {
              state: "Needs owner",
              comment:
                "This is server work and the item doesn't carry your quoted request, so I've left it alone. If you want it done, add your request (your words, where and when you said it) and put it back in Backlog.",
              artifacts: [],
            },
        "server@" + now,
        signal,
      )
      return done("Needs owner", { comment, reason: task.request ? "server: no gate" : "server: no quote" })
    }
    // Claim: Backlog moves to In Progress and reads back. In Progress resumes as it is.
    if (task.state.toLowerCase() === "backlog") {
      const progress = await this.o.ws.stateId(task.project.id, "In Progress", signal)
      const moved = await this.o.ws.update(task.project, task.item, { state: progress }, signal)
      const back = await this.o.ws.item(task.project.id, moved.id, signal)
      requireThat(back.state === progress, "unknown", "The claim did not read back")
      task.item = back
      task.state = "In Progress"
    }
    let outcome: Outcome
    try {
      outcome = await bounded(this.o.budget, (sig) => this.o.execute(task, sig), signal)
    } catch (err) {
      const reason =
        failure(err) + (err instanceof Error && err.message !== failure(err) ? ": " + err.message : "")
      if (transient(err) && attempt < this.o.maxAttempts) {
        s.retry[pick.item.id] = { attempt, next: this.o.now() + retryDelay(attempt), last: reason }
        return done("retry", { reason })
      }
      const comment = await this.finish(
        task,
        {
          state: "Failed",
          comment:
            "I couldn't finish this one. After " +
            attempt +
            (attempt === 1 ? " attempt" : " attempts") +
            " the work kept stopping on the same problem: " +
            reason.slice(0, 300) +
            ". Nothing outward happened. If it's still worth doing, put it back in Backlog and I'll take another run at it.",
          artifacts: [],
        },
        "attempt-" + attempt + "@" + now,
        signal,
      )
      return done("Failed", { comment, reason })
    }
    // A Done claim needs its artifacts actually reachable.
    if (outcome.state === "Done" && outcome.artifacts.some((a) => !a.verified || !safeURL(a.url)))
      outcome = {
        ...outcome,
        state: "Failed",
        comment:
          outcome.comment + "\n\nI couldn't verify the deliverable link, so I'm not calling this done.",
      }
    const comment = await this.finish(task, outcome, "attempt-" + attempt + "@" + now, signal)
    return done(outcome.state, { comment, artifacts: outcome.artifacts.map((a) => a.url) })
  }
  async task(p: Project, item: WorkItem, state: string, attempt: number, signal: AbortSignal): Promise<Task> {
    const me = (await this.o.ws.me(signal)).id
    const labels = await this.o.ws.labels(p.id, signal)
    const comments = await this.o.ws.comments(p.id, item.id, signal)
    return {
      project: p,
      item,
      key: this.o.ws.key(p, item),
      url: this.o.ws.url(this.o.web, p, item),
      title: item.name,
      state,
      priority: item.priority ?? "none",
      labels: labels.filter((l) => item.labels.includes(l.id)).map((l) => l.name),
      description: planeText(item.description_html),
      request: quotedRequest(item.description_html),
      comments: comments
        .sort((a, b) => a.created_at.localeCompare(b.created_at))
        .map((c) => ({ at: c.created_at, text: planeText(c.comment_html), mine: c.created_by === me })),
      attempt,
    }
  }
  // Comment first, with every artifact linked, then the final state. Both
  // read back. The comment's external reference makes a retry idempotent.
  async finish(task: Task, outcome: Outcome, ref: string, signal: AbortSignal) {
    const { ws } = this.o
    for (const a of outcome.artifacts.filter((a) => a.verified && safeURL(a.url)))
      await ws.link(task.project, task.item, a.url, a.title.slice(0, 200), signal)
    const links = outcome.artifacts
      .filter((a) => a.verified && safeURL(a.url) && !outcome.comment.includes(a.url))
      .map((a) => '<p><a href="' + html(a.url) + '">' + html(a.title) + "</a></p>")
      .join("")
    const body = planeHtml(outcome.comment) + links
    const external = key(task.item.id, ref, outcome.state)
    const posted = await ws.comment(task.project, task.item, body, external, workerSource, signal)
    const seen = (await ws.comments(task.project.id, task.item.id, signal)).find((c) => c.id === posted.id)
    requireThat(seen && seen.external_id === external, "unknown", "The comment did not read back")
    const target = await ws.stateId(task.project.id, outcome.state, signal)
    if (task.item.state !== target) await ws.update(task.project, task.item, { state: target }, signal)
    const back = await ws.item(task.project.id, task.item.id, signal)
    if (back.state !== target) throw new Fault("unknown", "The final state did not read back")
    return posted.id
  }
}
