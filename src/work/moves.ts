import { z } from "zod"
import type { Selected } from "./openings.ts"
import { flexibleBlock } from "./time-options.ts"
import { isVoice, revisionOf } from "../core/inbox.ts"
import { bounded, key, minute, requireThat, sensitive, dateAt } from "../core/util.ts"
import type { Context } from "../core/runtime.ts"
import type { Outcome, Run } from "../core/types.ts"
import type { Store } from "../core/store.ts"
import { changedPlan, timeQuestion, timeReply, type MoveContext } from "./plan-time.ts"
import type { CalendarBinding, Plan } from "./plans.ts"
import { operationDigest, type Effect, type Operation } from "./authority.ts"
import { waitForReceipt } from "./receipts.ts"

const safe = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .refine((t) => !sensitive(t) && !/[\p{Cc}\p{Cf}]|https?:|<[@#]/iu.test(t))
const period = z.object({ start: z.int().positive(), end: z.int().positive() }).strict()
const plan = period.extend({ title: safe.max(160), place: safe.max(175).optional() }).strict()
const fields = z
  .object({
    previous: plan,
    event: safe,
    parent: z.string().regex(/^[0-9a-f]{32}$/),
    next: period,
    ref: safe,
  })
  .strict()
const shape = fields.refine((row) =>
  [row.previous, row.next].every((e) => e.end > e.start && e.end - e.start <= 16 * 60 * minute),
)
type Change = z.output<typeof shape>

export function verifiedAppointment(store: Store, id: string, account: string) {
  const effect = store.get<Effect>("effect", id)
  if (
    !effect ||
    effect.retired ||
    effect.state !== "verified" ||
    effect.proof?.state !== "applied" ||
    !effect.proof.ref ||
    effect.proof.key !== id ||
    effect.proof.target !== account ||
    effect.scope.target !== account ||
    effect.scope.capability !== "internal-write"
  )
    return
  const { action, args } = effect.scope
  if (action === "calendar-inferred") {
    const { title, start, end, place } = args
    return { effect, event: effect.proof.ref, plan: plan.parse({ title, start, end, place }) }
  }
  if (action === "calendar-move") {
    const { event, previous, next } = shape.parse(args)
    if (effect.proof.ref === event) return { effect, event, plan: { ...previous, ...next } }
  }
}
const removal = fields
  .pick({ previous: true, event: true, parent: true, ref: true })
  .strict()
  .refine((r) => r.previous.end > r.previous.start && r.previous.end - r.previous.start <= 16 * 60 * minute)
export function removalScope(store: Store, op: Operation, target: string) {
  requireThat(op.capability === "delete" && op.action === "calendar-remove" && op.target === target, "auth")
  const q = removal.parse(op.args)
  const source = verifiedAppointment(store, q.parent, target)
  requireThat(source && source.event === q.event && key(source.plan) === key(q.previous), "auth")
  return q
}
// The earlier operation and the new scope both pin the remote event. An
// observed duplicate or a calendar read is never a grant to move an entry.
export function moveScope(store: Store, op: Operation, target: string) {
  requireThat(
    op.capability === "internal-write" && op.action === "calendar-move" && op.target === target,
    "auth",
  )
  const change = shape.parse(op.args)
  const source = verifiedAppointment(store, change.parent, target)
  requireThat(source && source.event === change.event && key(source.plan) === key(change.previous), "auth")
  return change
}
const failed = (text: string): Outcome => ({ failed: true, text, private: true })
const invalid = () =>
  failed(
    "I can only move the exact private entry I just created or changed. I haven’t submitted another event.",
  )
export const matchesAppointment = (
  row: { title: string; start: number; end: number; place?: string; confirmed: boolean; allDay?: boolean },
  p: Plan,
) =>
  row.confirmed &&
  !row.allDay &&
  row.title === p.title &&
  row.start === p.start &&
  row.end === p.end &&
  row.place === p.place

export async function moveCalendar(ctx: Context, binding?: CalendarBinding): Promise<Outcome | undefined> {
  const { runtime, turn, run, signal, fence } = ctx,
    { store } = runtime
  if (!binding?.move)
    return failed("I can’t safely edit private events on this connection. I haven’t added another entry.")
  if (
    !turn.direct ||
    turn.audience !== "owner" ||
    turn.actor !== runtime.settings.profile.principalRef ||
    !["discord", "t3", "glasses", "discord-voice"].includes(turn.source) ||
    (isVoice(turn.source) && !turn.consent) ||
    turn.media.length ||
    turn.text.trim() !== run.text.trim() ||
    turn.steering ||
    turn.queueAfter
  )
    return invalid()
  const latest = revisionOf({ id: run.id, revision: run.revision - 1 })
  const priorTurn = store.get<Run>("superseded", latest)
  const context = priorTurn?.payload?.moveContext as MoveContext | undefined
  if (
    !priorTurn?.proof ||
    priorTurn.updated > turn.at ||
    priorTurn.session !== run.session ||
    priorTurn.focus !== run.focus
  )
    return invalid()
  const source = context?.source ?? latest
  const old = store.get<Run>("superseded", source)
  const original = old && runtime.inbox.source(old)
  if (
    !old ||
    old.focus !== run.focus ||
    old.session !== run.session ||
    !original ||
    original.room !== turn.room ||
    original.device !== turn.device ||
    old.state !== "done" ||
    !old.proof ||
    turn.at < old.updated ||
    turn.at - old.updated >= 10 * minute ||
    !old.payload?.editableAppointment
  )
    return invalid()
  const selection = old.payload.calendarSelection as Selected | undefined
  if (
    selection &&
    !flexibleBlock(
      selection,
      runtime.inbox.get(selection.source),
      binding.target,
      runtime.settings.profile.timeZone,
    )
  )
    return invalid()
  const parent = String(old.payload.editableAppointment)
  const prior = verifiedAppointment(store, parent, binding.target)
  if (
    !prior ||
    prior.effect.run !== run.id ||
    prior.effect.revision !== old.revision ||
    prior.event !== old.outcome?.evidence?.[0]
  )
    return invalid()
  const previous = prior.plan,
    zone = runtime.settings.profile.timeZone
  const edited = run.payload?.calendarEdit === "edit"
  const clarify = (
    message: string,
    question?: MoveContext["question"],
    unchanged = false,
    proposedDate?: string,
  ): Outcome => {
    const live = runtime.inbox.current(fence)
    requireThat(live && !signal.aborted, "cancelled")
    live.payload = { ...live.payload, moveContext: { source, at: turn.at, question, proposedDate } }
    runtime.inbox.save(live)
    return unchanged ? { text: message, private: true, evidence: [prior.event] } : failed(message)
  }
  const answer = !edited && context?.question ? timeReply(turn.text, context.question) : undefined
  const text = answer ?? turn.text.trim()
  const at = answer && context ? context.at : turn.at
  const next = changedPlan(previous, text, at, zone, edited, context?.proposedDate)
  if (!next) {
    const question = !edited ? timeQuestion(text) : undefined
    if (question)
      return clarify(
        question.time + " AM or " + question.time + " PM?",
        question,
        false,
        context?.proposedDate,
      )
    return clarify("I couldn’t confirm the new date and time. I haven’t moved the calendar entry.")
  }
  const args: Change = {
    previous,
    event: prior.event,
    parent,
    next: { start: next.start, end: next.end },
    ref: run.current,
  }
  const op: Operation = {
    capability: "internal-write",
    action: "calendar-move",
    target: binding.target,
    args,
  }
  const id = key(run.id, "main", operationDigest(op))
  const pending = run.payload?.errand === "calendar-move"
  let effect = store.get<Effect>("effect", id)
  const post = binding.move
  if (pending && (!effect || run.payload?.effect !== id)) return invalid()
  if (effect && ["submitted", "ambiguous"].includes(effect.state))
    effect = await runtime.authority.reconcile(effect, post)
  else if (!effect || effect.state === "reserved") {
    const now = store.clock.now()
    const until = Math.min(turn.at + 10 * minute, old.updated + 10 * minute, previous.start, next.start)
    if (until <= now || turn.at > now + minute) return invalid()
    const read = async (start: number, end: number) => {
      const calendar = await bounded(3000, (s) => binding.read(start, end, s), signal)
      const checked = store.clock.now()
      requireThat(
        calendar.complete && calendar.checked <= checked && checked - calendar.checked < minute,
        "partial",
      )
      return calendar.events.filter((e) => e.start < end && e.end > start)
    }
    const [before, after] = await Promise.all([
      read(previous.start, previous.end),
      read(next.start, next.end),
    ]).catch(() => [undefined, undefined])
    if (!before || !after) return failed("I couldn’t verify all your calendars. I left the entry alone.")
    const same = (e: { account: string; id: string }) => e.account === binding.target && e.id === prior.event
    const found = before.filter(same)
    if (found.length !== 1 || !matchesAppointment(found[0], previous))
      return failed("The original calendar entry changed or disappeared. I haven’t moved it.")
    if (after.some((e) => (same(e) ? !matchesAppointment(e, previous) : !e.transparent)))
      return clarify(
        "That time overlaps another calendar entry. I left the original time in place.",
        undefined,
        false,
        dateAt(next.start, zone),
      )
    if (next.start === previous.start && next.end === previous.end)
      return clarify("It’s already at that time.", undefined, true)
    requireThat(runtime.inbox.current(fence) && !signal.aborted, "cancelled")
    const grant = runtime.authority.issue(run, op, "explicit", run.current, until)
    effect = await runtime.authority.execute(fence, op, grant, post, signal)
  }
  const live = runtime.inbox.current(fence)
  requireThat(live && !signal.aborted, "cancelled")
  if (effect.state === "verified" && effect.proof?.state === "applied" && effect.proof.ref === prior.event) {
    live.payload = {
      ...live.payload,
      editableAppointment: effect.id,
      appointment: { account: binding.target, subject: prior.event },
    }
    runtime.inbox.save(live)
    const format = (at: number, full = false) =>
      new Intl.DateTimeFormat("en-US", {
        timeZone: zone,
        ...(full ? { weekday: "short", month: "short", day: "numeric" } : {}),
        hour: "numeric",
        minute: "2-digit",
        timeZoneName: "short",
      }).format(at)
    const end = format(next.end, dateAt(next.end, zone) !== dateAt(next.start, zone))
    const response =
      next.start === previous.start
        ? next.title + " now ends at " + end + "."
        : "Moved " + next.title + " to " + format(next.start, true) + " – " + end + "."
    return {
      text: (runtime.settings.mode === "fixture" ? "Simulated calendar · " : "") + response,
      evidence: [prior.event],
      private: true,
    }
  }
  if (effect.state === "failed" || (run.deadline !== undefined && run.deadline <= store.clock.now()))
    return failed("I couldn’t verify the move. I won’t submit it again or add a second event.")
  await waitForReceipt(ctx, {
    action: "calendar-move",
    effect: id,
    progress: "Calendar change unconfirmed",
    next: "Read back the original private event",
    notice: "I’m checking the original calendar entry. I won’t submit the move again.",
    until: Math.min(previous.start, next.start),
  })
}
