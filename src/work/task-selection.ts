import { taskCommitment, type PlaneVersion } from "./commitment-state.ts"
import { previousAnswer } from "../core/previous.ts"
import { isVoice, revisionOf } from "../core/inbox.ts"
import type { Context, Runtime } from "../core/runtime.ts"
import type { Outcome, Run } from "../core/types.ts"
import type { Store } from "../core/store.ts"
import { key, minute, requireThat } from "../core/util.ts"
import type { TaskSnapshot } from "./tasks.ts"

const ordinals = [
  "first",
  "second",
  "third",
  "fourth",
  "fifth",
  "sixth",
  "seventh",
  "eighth",
  "ninth",
  "tenth",
  "eleventh",
  "twelfth",
  "thirteenth",
  "fourteenth",
  "fifteenth",
]
const numbers = [
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
  "eleven",
  "twelve",
  "thirteen",
  "fourteen",
  "fifteen",
]
export function itemPosition(text: string) {
  if (
    /^(?:it|that|this|that (?:one|task|issue)|this (?:one|task|issue)|the only (?:one|task|issue))$/.test(
      text,
    )
  )
    return "single" as const
  const match = text.match(
    /^(?:the )?(?:(?:task|issue|item) )?(?:(?:number |#))?([a-z]+|[1-9]|1[0-5])(?: (?:one|task|issue|item))?$/,
  )
  if (!match) return
  const value = match[1]
  if (value === "last") return -1
  const n = ordinals.indexOf(value)
  if (n >= 0) return n
  if (/^\d+$/.test(value)) return Number(value) - 1
  if (/(?:#|number |(?:task|issue|item) )/.test(text) && numbers.includes(value))
    return numbers.indexOf(value)
}
export function taskQuestion(text: string) {
  const q = text
    .trim()
    .toLowerCase()
    .replaceAll("’", "'")
    .replace(/[.!?]+$/, "")
    .replace(/^(?:(?:can|could|would) you )?(?:please )?/, "")
    .replace(/,? please$/, "")
  const change =
    /^(?:mark|set) (.+?) (?:as |to )?(?:done|complete|completed)$/.exec(q) ??
    /^(?:close|complete|i (?:finished|completed)) (.+)$/.exec(q)
  const who =
    /^(?:who (?:owns|has|is handling)|who's handling) (.+)$/.exec(q) ??
    /^who(?: is|'s) (.+?) assigned to$/.exec(q)
  const show =
    /^(?:open|read|show(?: me)?|check|what about|what(?: is|'s)(?: the status of)?|tell me about) (.+)$/.exec(
      q,
    )
  const wording =
    /^(?:what (?:exactly )?did i (?:actually )?(?:say|promise)(?: exactly| word for word)?|when did i (?:promise|say|agree to) that|what were my exact words)$/.test(
      q,
    )
  const evidence =
    /^why is (.+?) (?:on (?:my list|my plate|there|the list)|a task|in (?:there|my tasks))$/.exec(q) ??
    /^(?:what did i (?:say|promise|agree to)|what were my exact words) (?:on|about|for) (.+)$/.exec(q) ??
    /^where did (.+) come from$/.exec(q)
  const target = wording ? "that" : (evidence ?? change ?? who ?? show)?.[1]
  if (!target) return
  const position = itemPosition(target)
  if (position !== undefined)
    return {
      position,
      evidence: !!evidence || wording,
      close: !!change,
      owner: !!who,
      specific: /\b(?:task|issue)\b/.test(q),
    }
}
type Item = {
  id: string
  code: string
  version: string
  identity: string
  commitment?: { id: string; projection: PlaneVersion }
}
type View = { items: Item[]; text: string; expires: number }
export type TaskSelection = {
  source: string
  revision: number
  index: number
  proof: string
  item: Item
  expires: number
}
const identity = (item: TaskSnapshot) =>
  key(item.id, item.key, item.title, item.assignee, item.managed, item.projection)
type Request = Pick<Context, "run" | "turn" | "runtime">
const authorized = (ctx: Request) =>
  ctx.turn.direct &&
  ctx.turn.actor === ctx.runtime.settings.profile.principalRef &&
  ctx.turn.audience === "owner" &&
  (!isVoice(ctx.turn.source) || ctx.turn.consent === true)
export function rememberTasks(ctx: Context, rows: TaskSnapshot[], answer: Outcome, checked: number) {
  if (!rows.length || !authorized(ctx)) return answer
  const { runtime, run, fence } = ctx
  const live = runtime.inbox.current(fence),
    expires = checked + 5 * minute
  requireThat(live?.state === "running" && expires > runtime.store.clock.now(), "expired")
  const items = rows.map((r) => {
    const managed = r.assignee === "principal" ? r.managed : undefined
    const task = managed ? taskCommitment(runtime.store, managed, r.id, r.key, r.projection) : undefined
    requireThat(!managed || task, "expired")
    return {
      code: r.key,
      id: r.id,
      version: r.version,
      identity: identity(r),
      commitment: task ? { id: task.id, projection: r.projection! } : undefined,
    }
  })
  runtime.store.put(
    "task-view",
    revisionOf(run),
    { text: key(answer.text), items, expires },
    { due: expires },
  )
  live.payload = { ...live.payload, taskView: true }
  runtime.inbox.save(live)
  return answer
}
export function tasksCurrent(store: Store, r: Run) {
  if (!r.payload?.taskView) return true
  const view = store.get<View>("task-view", revisionOf(r))
  return (
    !!view &&
    view.expires > store.clock.now() &&
    view.text === key(r.outcome?.text) &&
    view.items.every(
      (item) =>
        !item.commitment ||
        !!taskCommitment(store, item.commitment.id, item.id, item.code, item.commitment.projection),
    )
  )
}
function source(ctx: Request) {
  const old = previousAnswer(ctx)
  if (!old?.proof || !old.payload?.taskView || !tasksCurrent(ctx.runtime.store, old)) return
  return { source: old.id, revision: old.revision, proof: old.proof }
}
// Bind only what had already arrived when the owner asked. A later quick
// question leaves that binding intact. A revision of the source still revokes it.
export function bindTaskReference(runtime: Runtime, run: Run) {
  if (!taskQuestion(run.text)) return
  const turn = runtime.inbox.source(run)
  if (
    !turn ||
    !authorized({ runtime, run, turn }) ||
    turn.media.length ||
    turn.text.trim() !== run.text.trim()
  )
    return
  const binding = source({ runtime, run, turn })
  if (binding)
    runtime.store.add("task-binding", revisionOf(run), binding, {
      due: runtime.store.clock.now() + 5 * minute,
    })
}
export function taskSelection(ctx: Context) {
  const ask = taskQuestion(ctx.run.text)
  if (!ask || !authorized(ctx) || ctx.turn.media.length || ctx.turn.text.trim() !== ctx.run.text.trim())
    return
  const { store, inbox } = ctx.runtime
  const delivered = store.get<NonNullable<ReturnType<typeof source>>>("task-binding", revisionOf(ctx.run))
  if (!delivered) return
  const old = inbox.get(delivered.source)
  if (
    !old ||
    old.session !== ctx.run.session ||
    old.focus !== ctx.run.focus ||
    old.state !== "done" ||
    old.revision !== delivered.revision ||
    old.proof !== delivered.proof ||
    old.payload?.retired ||
    !old.payload?.taskView ||
    !tasksCurrent(store, old)
  )
    return
  const view = store.get<View>("task-view", revisionOf(old))!
  if (ask.position === "single" && view.items.length !== 1) return "ambiguous" as const
  const index = ask.position === "single" ? 0 : ask.position === -1 ? view.items.length - 1 : ask.position
  const item = view.items[index]
  if (!item) return "missing" as const
  return {
    source: old.id,
    revision: old.revision,
    index,
    proof: old.proof!,
    item,
    expires: view.expires,
  } satisfies TaskSelection
}
export function sameSelection(ctx: Context, expected: TaskSelection, current: TaskSnapshot) {
  const latest = taskSelection(ctx)
  return (
    !!latest &&
    typeof latest !== "string" &&
    key(expected) === key(latest) &&
    current.version === expected.item.version &&
    identity(current) === expected.item.identity
  )
}
export function confirmsTask(ctx: Context, code: string, id: string) {
  if (ctx.turn.text.trim() !== ctx.run.text.trim() || ctx.turn.media.length) return false
  const selected = taskSelection(ctx)
  return (
    !!selected &&
    typeof selected !== "string" &&
    taskQuestion(ctx.run.text)?.close === true &&
    selected.item.code === code &&
    selected.item.id === id
  )
}
