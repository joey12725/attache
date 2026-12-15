import { taskCommitment, discardTaskIndex } from "./commitment-state.ts"
import { rememberTasks, taskQuestion, taskSelection, sameSelection } from "./task-selection.ts"
import { z } from "zod"
import type { Context, Runtime } from "../core/runtime.ts"
import { bounded, key, minute, requireThat, sensitive, token } from "../core/util.ts"
import type { Outcome } from "../core/types.ts"
import { operationDigest, type Committer, type Effect, type Operation } from "./authority.ts"
import type { Intake } from "./intake.ts"
import { lateReceipts } from "./receipts.ts"

const code = "[a-z][a-z0-9_]{0,31}-[1-9][0-9]{0,9}"
const read = new RegExp(
  "^(?:(?:open|show(?: me)?|find|check|look up|what is|what['’]s|status of)(?: the status of)? (?:plane )?(?:issue |task )?)?(" +
    code +
    ")[.!?]?$",
  "i",
)
const change = new RegExp(
  "^(?:please )?(?:(?:close|complete|finish|i finished|i completed) (?:plane )?(?:issue |task )?(" +
    code +
    ")|(?:mark |set )?(?:plane )?(?:issue |task )?(" +
    code +
    ") (?:as |to |is )?(?:done|completed|complete))[.!]?$",
  "i",
)
export const taskSnapshot = z
  .object({
    id: z.string().min(1),
    key: z.string().regex(new RegExp("^" + code + "$", "i")),
    title: z.string().max(250),
    dueDate: z.iso.date().nullable().optional(),
    state: z.enum(["open", "done", "cancelled", "archived"]),
    assignee: z.enum(["principal", "assistant", "other"]),
    url: z.string(),
    managed: z.string().optional(),
    projection: z
      .object({ revision: z.int().positive(), version: z.string().min(1) })
      .strict()
      .optional(),
    version: z.string(),
  })
  .strict()
export type TaskSnapshot = z.output<typeof taskSnapshot>
export interface PersonalBoard extends Committer {
  task: (code: string, signal: AbortSignal) => Promise<TaskSnapshot>
  openTasks: (signal: AbortSignal) => Promise<TaskSnapshot[]>
}
export function taskOperation(item: TaskSnapshot): Operation {
  return {
    capability: "internal-write",
    action: "plane",
    target: item.id,
    args: { key: item.key, version: item.version, assignee: item.assignee, state: "done" },
  }
}
const failed = (text: string): Outcome => ({ text, failed: true, private: true })
export type TaskIndex = { checked: number; rows: TaskSnapshot[]; stamp: string }
export class TaskActions {
  private loading?: { source: PersonalBoard; nonce: string; pending: Promise<string> }
  port?: PersonalBoard
  intake: Intake
  constructor(intake: Intake, port?: PersonalBoard) {
    this.intake = intake
    this.port = port
  }
  get store() {
    return this.intake.runtime.store
  }
  async refresh(force = false) {
    const source = this.port,
      store = this.store
    if (!source) return
    const now = store.clock.now()
    if (!force) {
      if (this.loading?.source === source && store.get("task-cache", "loading") === this.loading.nonce)
        return this.loading.pending
      if ((store.get<number>("task-cache", "next") ?? 0) > now) return
    }
    const nonce = token()
    // A changed-board signal supersedes even an in-flight paginated read.
    this.invalidate()
    store.put("task-cache", "loading", nonce)
    const current = () => source === this.port && store.get("task-cache", "loading") === nonce
    const pending = bounded(6500, (s) => source.openTasks(s))
      .then((rows) => {
        requireThat(
          current() &&
            rows.length <= 2000 &&
            new Set(rows.map((x) => x.id)).size === rows.length &&
            new Set(rows.map((x) => x.key.toUpperCase())).size === rows.length,
          "partial",
        )
        const allowed = rows.filter((x) => x.assignee !== "other" && x.state === "open")
        const stamp = key(now, allowed)
        store.tx(() => {
          store.put("task-cache", "index", { rows: allowed, checked: now, stamp } satisfies TaskIndex, {
            due: now + 5 * minute,
          })
          store.put("task-cache", "next", now + 5 * minute)
        })
        return stamp
      })
      .catch((error) => {
        if (current()) store.put("task-cache", "next", now + 30_000)
        throw error
      })
      .finally(() => {
        if (current()) store.remove("task-cache", "loading")
        if (this.loading?.nonce === nonce) this.loading = undefined
      })
    this.loading = { source, nonce, pending }
    return pending
  }
  invalidate() {
    discardTaskIndex(this.store)
  }
  async index() {
    requireThat(this.port, "unavailable")
    await this.refresh()
    const saved = this.store.get<TaskIndex>("task-cache", "index"),
      now = this.store.clock.now()
    // Earlier snapshots had no field coverage for date-sensitive answers.
    requireThat(
      saved && saved.stamp && saved.checked <= now && now - saved.checked < 5 * minute,
      "unavailable",
    )
    return saved
  }
  async search(query: string, assignment?: "principal" | "assistant", limit = 15) {
    return (await this.matching(query, assignment, limit)).rows
  }
  private async matching(query: string, assignment?: "principal" | "assistant", limit = 15) {
    const saved = await this.index()
    const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean)
    let held = 0
    const rows = saved.rows
      .filter(
        (x) =>
          (!assignment || x.assignee === assignment) &&
          words.every((w) => (x.key + " " + x.title).toLowerCase().includes(w)),
      )
      .filter((x) => {
        if (
          x.assignee !== "principal" ||
          !x.managed ||
          taskCommitment(this.store, x.managed, x.id, x.key, x.projection)
        )
          return true
        held++
        return false
      })
      .slice(0, limit)
    return { rows, held, checked: saved.checked }
  }
  async reconcile(runtime: Runtime) {
    if (!this.port) return
    await lateReceipts(runtime, new Map([["plane", this.port]]))
  }
  async handle(ctx: Context): Promise<Outcome | undefined> {
    const { runtime, run, turn, fence, signal } = ctx,
      text = run.text.trim()
    const direct = change.exec(text),
      lookup = read.exec(text),
      follow = taskQuestion(text)
    const list =
      /^(?:please )?(?:show(?: me)?|list|find|what are|what['’]s on) (?:(my|our|your) )?(?:open )?(?:plane )?(?:tasks|task list)(?: (?:about|for|matching) (.{2,80}?))?[.!?]?$/i.exec(
        text,
      )
    const mine =
      /^(?:what(?:['’]s| is) (?:still )?on my plate|what (?:open )?tasks do i (?:still )?have(?: open)?)[.!?]?$/i.test(
        text,
      )
    if (follow?.evidence || (!direct && !lookup && !list && !mine && !follow)) return
    const checking = run.payload?.taskWait ? String(run.payload.taskCode ?? "") : undefined
    const selection = follow && !checking ? taskSelection(ctx) : undefined
    if (follow && !checking && !selection && !follow.close && !follow.specific) return
    if (!this.port) return failed("I can’t read the project here.")
    requireThat(
      turn.direct &&
        turn.actor === runtime.settings.profile.principalRef &&
        turn.audience === "owner" &&
        turn.text.trim() === text &&
        !sensitive(text),
      "auth",
    )
    if (list || mine) {
      const assignment = mine ? "my" : list?.[1]?.toLowerCase()
      const {
        rows: all,
        held,
        checked,
      } = await this.matching(
        list?.[2] ?? "",
        assignment === "my" ? "principal" : assignment === "your" ? "assistant" : undefined,
        16,
      )
      const items = all.slice(0, 15)
      const rows = items.map((x, i) => i + 1 + ". " + x.title + " · [" + x.key + "](" + x.url + ")")
      if (all.length > 15) rows.push("There’s more. Tell me a word from the task to narrow it down.")
      if (held)
        rows.push(
          "I couldn’t verify whether " +
            (held === 1 ? "one commitment is" : held + " commitments are") +
            " still open.",
        )
      return rememberTasks(
        ctx,
        items,
        {
          text: rows.join("\n") || "I don’t see a matching open task.",
          evidence: items.map((x) => x.id),
          private: true,
        },
        checked,
      )
    }
    if (selection === "ambiguous")
      return failed("Which task? Reply to the list with its number, or use the Plane key.")
    if (selection === "missing") return failed("I didn’t show that many tasks. Which Plane key did you mean?")
    if (follow && !checking && !selection)
      return failed("Which task? I need its Plane key or a reply to a recent list.")
    const completion = !!direct || follow?.close === true
    const code = (
        checking ??
        selection?.item.code ??
        direct?.[1] ??
        direct?.[2] ??
        lookup?.[1] ??
        ""
      ).toUpperCase(),
      now = this.store.clock.now()
    requireThat(code, "conflict")
    if (completion)
      requireThat(
        !turn.media.length &&
          turn.at <= now + minute &&
          (!!run.payload?.taskWait || now - turn.at < 30 * minute),
        "expired",
      )
    const item = await bounded(3500, (s) => this.port!.task(code, s), signal)
    requireThat(item.key === code && !signal.aborted && runtime.inbox.current(fence), "conflict")
    if (checking && run.payload?.taskTarget !== item.id)
      return failed("The task identity changed. I couldn’t verify the prior update.")
    if (item.assignee === "other") return failed("That project item isn’t assigned to either of us.")
    if (selection && !sameSelection(ctx, selection, item)) {
      this.invalidate()
      return failed(
        "That task or its reference changed. I left it alone. Check " + code + " for the latest version.",
      )
    }
    if (
      item.assignee === "principal" &&
      item.managed &&
      item.state === "open" &&
      !taskCommitment(this.store, item.managed, item.id, item.key, item.projection) &&
      !checking
    )
      return failed("I couldn’t verify the current commitment behind " + item.key + ". I left it alone.")
    if (!completion) {
      const owner = item.assignee === "principal" ? "It’s assigned to you." : "It’s assigned to me."
      return rememberTasks(
        ctx,
        [item],
        {
          text: item.key + " · " + item.title + " (" + item.state + "). " + owner,
          url: item.url,
          evidence: [item.id],
          private: true,
        },
        now,
      )
    }
    if (item.state === "archived" || item.state === "cancelled")
      return failed("That item was archived or cancelled. I left it alone.")
    const title = item.managed ? item.key : item.key + " · " + item.title
    if (item.state === "done" && !run.payload?.taskWait)
      return { text: title + " was already complete.", url: item.url, evidence: [item.id], private: true }
    let receipt: string | undefined, waiting: string | undefined
    if (item.managed) {
      const r = runtime.inbox.get(item.managed)
      if (!r || r.plane?.id !== item.id || r.intent !== "obligation" || item.assignee !== "principal")
        return failed("I can’t close my own unfinished work without a verified result.")
      if (r.state === "waiting") await this.intake.confirm(r.id, ctx)
      const check = runtime.inbox.get(r.id)
      requireThat(check?.state === "done" && check.proof, "conflict")
      if (await runtime.plane.flush(r.id)) receipt = check.proof
      else waiting = r.id
    } else {
      const previousId = run.payload?.taskWait ? String(run.payload.taskWait) : undefined
      const op = taskOperation(item)
      let result: Effect
      if (previousId) {
        const e = this.store.get<Effect>("effect", previousId)
        requireThat(
          e?.run === run.id &&
            e.scope.action === "plane" &&
            e.scope.target === item.id &&
            e.scope.args.key === code,
          "auth",
        )
        result = await runtime.authority.reconcile(e, this.port)
      } else {
        const grant = runtime.authority.issue(
          run,
          op,
          "explicit",
          run.current,
          Math.min(turn.at + 30 * minute, selection?.expires ?? Infinity),
        )
        const port = this.port
        const guarded: Committer = selection
          ? {
              commit: (id, operation, approval, s, eligible) =>
                port.commit(
                  id,
                  operation,
                  approval,
                  s,
                  () => !!eligible?.() && sameSelection(ctx, selection, item),
                ),
              reconcile: (...args) => port.reconcile(...args),
            }
          : port
        result = await runtime.authority.execute(fence, op, grant, guarded, signal)
        requireThat(operationDigest(result.scope) === operationDigest(op), "conflict")
      }
      if (result.state === "verified") receipt = result.proof?.ref
      else if (result.state === "ambiguous") waiting = result.id
    }
    if (receipt) {
      this.invalidate()
      return { text: "Completed " + title + ".", url: item.url, evidence: [receipt], private: true }
    }
    if (!waiting || (run.deadline && run.deadline <= now))
      return failed("I couldn’t confirm the change to " + code + ". I won’t repeat it.")
    const live = runtime.inbox.current(fence)
    requireThat(live && !signal.aborted, "cancelled")
    live.deadline ??= now + 10 * minute
    live.due = Math.min(live.deadline, now + Math.min(minute, 3000 * live.attempt))
    // The target already has its own Plane work item. Don't file a task to close it.
    live.state = "waiting"
    live.lease = undefined
    live.progress = "Checking " + code
    live.remaining = "Verify the original Plane update"
    live.payload = { ...live.payload, taskWait: waiting, taskCode: code, taskTarget: item.id }
    runtime.inbox.save(live)
    if (!run.payload?.taskWait)
      await runtime.notice(live, "I’m checking whether " + code + " was marked complete.", "ack")
  }
}
