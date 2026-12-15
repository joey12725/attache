import { isVoice } from "../core/inbox.ts"
import { privateReading, transient } from "../core/private-read.ts"
import type { Context } from "../core/runtime.ts"
import type { Store } from "../core/store.ts"
import type { Outcome, Run } from "../core/types.ts"
import { bounded, excerpt, key, minute, parallel, requireThat, sensitive } from "../core/util.ts"
import { calendarText, clockText } from "../surfaces/agenda.ts"
import { activeCommitment, taskCommitment, type Tracking } from "./commitment-state.ts"
import { isResolved, type Commitment } from "./intake.ts"
import { readDue } from "./due.ts"
import {
  rememberTasks,
  sameSelection,
  taskQuestion,
  taskSelection,
  type TaskSelection,
} from "./task-selection.ts"
import type { TaskActions, TaskSnapshot } from "./tasks.ts"

type Scope = "open" | "mine" | "others"
type Proof = { stamp: string; scope: Scope; until: number }
const failed = (text: string): Outcome => ({ text, private: true, failed: true })
const missing = () =>
  failed("I couldn’t verify the original promise and its current status. I left the task alone.")
function scopeFor(text: string): Scope | undefined {
  const q = text
    .toLowerCase()
    .trim()
    .replaceAll("’", "'")
    .replace(/[.?!]+$/, "")
    .replace(/^(?:can you |could you )?(?:please )?/, "")
    .replace(/\s+/g, " ")
  if (
    /^(?:(?:list|show)(?: me)? my (?:open |outstanding |pending )?(?:promises|commitments)|what (?:open |outstanding )?(?:promises|commitments) (?:do i (?:still )?have|are (?:still )?(?:open|outstanding))|what (?:did i (?:promise|commit to)|have i (?:promised|committed to))(?: to do)?|what have i agreed to do)$/.test(
      q,
    )
  )
    return "open"
  if (
    /^(?:what(?:'s| is) (?:still )?waiting on me|what am i (?:still )?on the hook for|what do i (?:still )?owe (?:people|others)|which (?:promises|commitments) (?:still )?need (?:me|my attention))$/.test(
      q,
    )
  )
    return "mine"
  if (
    /^(?:(?:who|what) am i (?:still )?waiting (?:on|for)|am i (?:still )?waiting (?:on|for) (?:anyone|anybody)|who (?:still )?owes me (?:an answer|a reply))$/.test(
      q,
    )
  )
    return "others"
}
function rows(store: Store, scope: Scope) {
  const pending = store.rows<Tracking>("intake", { status: "pending", limit: 61 })
  const held = store.rows("intake", { status: "held", limit: 1 }).length > 0
  const selected = pending
    .filter(
      ({ data: { item: c } }) =>
        scope === "open" || (scope === "mine" ? c.waitingOn === c.principal : c.waitingOn !== c.principal),
    )
    .sort(
      (a, b) =>
        (a.data.item.due ?? Infinity) - (b.data.item.due ?? Infinity) ||
        b.data.item.observed - a.data.item.observed,
    )
  return {
    gap: held || pending.length > 60 || selected.length > 15,
    selected: selected.slice(0, 15),
    stamp: key(
      held,
      selected.map(({ id, data: r }) => [id, r.revision, r.generation, r.item.ref, r.item.version]),
    ),
  }
}
export function commitmentViewCurrent(store: Store, r: Run) {
  const proof = r.payload?.commitmentView as Proof | undefined
  return !proof || (proof.until > store.clock.now() && rows(store, proof.scope).stamp === proof.stamp)
}
const sourceNames = { chat: "chat", wave: "Wave", sms: "SMS", mail: "email", voice: "voice" } as const
const name = (s: string) => (/^[\p{L}][\p{L}\p{M} .’'-]{0,47}$/u.test(s) ? s : "the other person")
function wait(c: Commitment) {
  if (c.waitingOn === c.principal) return "your move"
  if (c.waitingOn === c.counterparty) return "waiting on " + name(c.counterparty)
  return "waiting on someone else"
}
const usable = (s: string) => calendarText(s)?.replace(/[[\]*_`~|]/g, "")
async function verify(tasks: TaskActions, row: TaskSnapshot, signal: AbortSignal) {
  const { store, intake } = tasks
  if (!row.managed || row.assignee !== "principal" || row.state !== "open") return
  const run = taskCommitment(store, row.managed, row.id, row.key, row.projection)
  const data = run && activeCommitment(store, run)
  if (!data || intake.current?.(data.item) === false) return
  const c = data.item
  const sample = await intake.inspect(c, signal).catch(() => undefined)
  const now = store.clock.now()
  if (
    !sample?.complete ||
    sample.through < c.known ||
    sample.through > now ||
    sample.through + 5 * minute <= now ||
    signal.aborted ||
    intake.current?.(c) === false ||
    !run ||
    key(activeCommitment(store, run)) !== key(data)
  )
    return
  if (isResolved(c, sample)) return "resolved"
  return { c, until: sample.through + 5 * minute, row }
}
function handoff(ctx: Context, proof?: Proof) {
  const { runtime, turn, fence } = ctx
  const live = runtime.inbox.current(fence)
  requireThat(live?.state === "running" && !ctx.signal.aborted, "expired")
  live.payload = { ...live.payload, commitmentView: proof, privateDelivery: isVoice(turn.source) }
  runtime.inbox.save(live)
}
async function explain(ctx: Context, tasks: TaskActions, pick: TaskSelection): Promise<Outcome> {
  const { store } = tasks,
    zone = ctx.runtime.settings.profile.timeZone
  if (!pick.item.commitment || !tasks.port) return failed("I don’t have a verified acceptance for that task.")
  const found = await bounded(
    2400,
    async (signal) => {
      const item = await tasks.port!.task(pick.item.code, signal)
      if (!sameSelection(ctx, pick, item)) return
      const verified = await verify(tasks, item, signal)
      if (!verified || verified === "resolved" || !sameSelection(ctx, pick, item)) return
      return verified
    },
    ctx.signal,
  ).catch(() => undefined)
  if (!found) return missing()
  const { c, row, until } = found
  const original = c.acceptance.trim()
  if (
    !original ||
    sensitive(original) ||
    /[\p{Cc}\p{Cf}]|[@<>[\]`*~|]|(?:https?|data|file):|www\./iu.test(original)
  )
    return missing()
  privateReading(ctx, Math.min(until, pick.expires))
  handoff(ctx)
  const text =
    "You said “" + original + "” in " + sourceNames[c.source] + " on " + clockText(c.observed, zone) + "."
  const status = (c.due ? "Due " + clockText(c.due, zone) + " · " : "") + wait(c) + "."
  return rememberTasks(
    ctx,
    [row],
    { text: text + "\n" + status, url: row.url, evidence: [c.ref, row.id], private: true },
    store.clock.now(),
  )
}

// Read through the current Plane binding and the same cross-channel resolver
// used by reminders. A question never files a task or marks one complete.
export async function commitmentTurn(ctx: Context, tasks: TaskActions): Promise<Outcome | undefined> {
  const { run, turn, runtime, signal } = ctx,
    { store } = tasks
  if (run.intent !== "turn" || run.text.length > 152) return
  const scope = scopeFor(run.text)
  const ask = scope ? undefined : taskQuestion(run.text)
  if (!scope && !ask?.evidence) return
  const pick = ask?.evidence ? taskSelection(ctx) : undefined
  if (!scope && !pick && !ask?.specific) return
  if (
    !turn.direct ||
    turn.audience !== "owner" ||
    turn.actor !== runtime.settings.profile.principalRef ||
    (isVoice(turn.source) && !turn.consent) ||
    turn.media.length ||
    turn.attachmentCount ||
    run.text.trim() !== turn.text.trim()
  ) {
    transient(ctx)
    return failed("Ask me privately to check your commitments.")
  }
  privateReading(ctx)
  if (!scope) {
    if (pick === "ambiguous" || pick === "missing") return failed("Which task number did you mean?")
    return pick ? explain(ctx, tasks, pick) : missing()
  }
  const { selected, gap, stamp } = rows(store, scope)
  const index = selected.length ? await readDue(tasks, signal) : undefined
  if (selected.length && !index)
    return failed("I couldn’t verify your commitments against the current Plane list.")
  const found = await bounded(
    2200,
    (s) =>
      parallel(selected, 4, async ({ id }) => {
        const row = index?.rows.find((r) => r.managed === id)
        return row && verify(tasks, row, s)
      }),
    signal,
  ).catch(() => undefined)
  if (
    !found ||
    stamp !== rows(store, scope).stamp ||
    (index && store.get<{ stamp: string }>("task-cache", "index")?.stamp !== index.stamp)
  )
    return missing()
  let partial = gap
  const now = store.clock.now(),
    zone = runtime.settings.profile.timeZone
  let until = (index?.checked ?? now) + 5 * minute
  const items: TaskSnapshot[] = [],
    lines: string[] = [],
    evidence: string[] = []
  for (const result of found) {
    if (result === "resolved") continue
    if (!result) {
      partial = true
      continue
    }
    const { c, row } = result,
      action = usable(c.action)
    if (!action) {
      partial = true
      continue
    }
    until = Math.min(until, result.until)
    const due = c.due ? " · " + clockText(c.due, zone) : ""
    items.push(row)
    evidence.push(c.ref, row.id)
    lines.push(
      items.length +
        ". " +
        excerpt(action, 100) +
        " · " +
        wait(c) +
        due +
        " · [" +
        row.key +
        "](" +
        row.url +
        ")",
    )
  }
  if (partial) lines.push("I couldn’t verify the full list. There may be other commitments.")
  privateReading(ctx, until)
  handoff(ctx, { stamp, scope, until })
  const none =
    scope === "mine"
      ? "I don’t see a verified open promise waiting on you."
      : scope === "others"
        ? "I don’t see a verified open promise waiting on someone else."
        : "I don’t have any verified open promises on file."
  return rememberTasks(
    ctx,
    items,
    { text: lines.join("\n") || none, private: true, evidence },
    index?.checked ?? now,
  )
}
