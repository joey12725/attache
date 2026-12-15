import type { Context } from "../core/runtime.ts"
import type { Outcome } from "../core/types.ts"
import { bounded, key, minute, requireThat } from "../core/util.ts"
import { previousAnswer } from "../core/previous.ts"
import { isVoice } from "../core/inbox.ts"
import type { CalendarBinding } from "./plans.ts"
import { matchesAppointment, removalScope, verifiedAppointment } from "./moves.ts"
import { operationDigest, type Effect, type Operation } from "./authority.ts"
import { waitForReceipt } from "./receipts.ts"
import { calendarRemoval } from "./plan-time.ts"

const failed = (text: string): Outcome => ({ text, private: true, failed: true })
const unavailable = () =>
  failed(
    "I can only remove a private calendar entry I just added or moved. Reply to its confirmation within ten minutes.",
  )
// Treat "take that off my calendar" as a separate, explicit request. Never
// infer it from editing an earlier message or from stopping unfinished work.
export async function removeAppointment(
  ctx: Context,
  binding?: CalendarBinding,
): Promise<Outcome | undefined> {
  const { runtime, turn, run, signal, fence } = ctx,
    { store } = runtime
  if (
    !turn.direct ||
    turn.audience !== "owner" ||
    turn.actor !== runtime.settings.profile.principalRef ||
    !["discord", "t3", "glasses", "discord-voice"].includes(turn.source) ||
    (isVoice(turn.source) && !turn.consent) ||
    turn.steering ||
    turn.queueAfter ||
    turn.media.length ||
    turn.attachmentCount ||
    run.revision !== 1 ||
    turn.revision !== 1 ||
    run.current !== run.source ||
    !calendarRemoval(turn.text) ||
    turn.text.trim() !== run.text.trim()
  )
    return unavailable()
  const post = binding?.remove
  if (!binding || !post)
    return failed(
      run.payload?.effect || store.rows("effect", { group: run.id }).length
        ? "I lost access to the calendar before I could confirm the removal. I won’t repeat it."
        : "This connection can’t verify calendar removals. I haven’t submitted a removal.",
    )
  const target = binding.target
  // A restart may follow dispatch but precede the first reconciliation or
  // the waiting notice. Recover the exact persisted operation either way.
  const original = store
    .rows<Effect>("effect", { group: run.id })
    .filter((r) => r.data.revision === run.revision)
  if (original.length > 1) return unavailable()
  let effect: Effect | undefined = original[0]?.data
  if (effect) {
    const live = removalScope(store, effect.scope, target)
    if (
      effect.run !== run.id ||
      live.ref !== run.current ||
      effect.id !== key(run.id, "main", operationDigest(effect.scope)) ||
      (run.payload?.effect && effect.id !== run.payload.effect)
    )
      return unavailable()
    if (effect.state === "submitted" || effect.state === "ambiguous")
      effect = await runtime.authority.reconcile(effect, post)
  } else if (run.payload?.effect) return unavailable()

  if (!effect || effect.state === "reserved") {
    const old = previousAnswer(ctx)
    const parent = old?.payload?.editableAppointment
    if (!old || typeof parent !== "string") return unavailable()
    const prior = verifiedAppointment(store, parent, target)
    if (
      !prior ||
      prior.effect.run !== old.id ||
      prior.effect.revision !== old.revision ||
      prior.event !== old.outcome?.evidence?.[0] ||
      old.origin.audience !== "owner"
    )
      return unavailable()
    const { plan: previous, event } = prior
    const op: Operation = {
      capability: "delete",
      action: "calendar-remove",
      target,
      args: { previous, event, parent, ref: run.current },
    }
    if (effect && operationDigest(effect.scope) !== operationDigest(op)) return unavailable()
    const until = Math.min(turn.at + 10 * minute, old.updated + 10 * minute, previous.start)
    const eligible = () => {
      const now = store.clock.now()
      const current = runtime.inbox.get(old.id)
      return (
        !signal.aborted &&
        turn.at <= now + minute &&
        now < until &&
        !!runtime.inbox.current(fence) &&
        current?.current === old.current &&
        current.revision === old.revision &&
        current.state === "done" &&
        current.proof === old.proof &&
        current.payload?.editableAppointment === parent
      )
    }
    if (!eligible()) return unavailable()
    const snapshot = await bounded(3000, (s) => binding.read(previous.start, previous.end, s), signal).catch(
      () => undefined,
    )
    const at = store.clock.now()
    if (!snapshot?.complete || !(at >= snapshot.checked && at - snapshot.checked < minute))
      return failed("I couldn’t verify the calendar. I haven’t submitted a removal.")
    const rows = snapshot.events.filter((e) => e.account === target && e.id === event)
    if (rows.length !== 1 || !matchesAppointment(rows[0], previous))
      return failed("That calendar entry changed or disappeared. I haven’t submitted a removal.")
    if (!eligible()) return unavailable()
    const grant = runtime.authority.issue(run, op, "explicit", run.current, until)
    effect = await runtime.authority.execute(
      fence,
      op,
      grant,
      {
        commit: (id, item, g, s, current) =>
          post.commit(id, item, g, s, () => eligible() && current?.() === true),
        reconcile: (id, item, s) => post.reconcile(id, item, s),
      },
      signal,
    )
  }
  requireThat(runtime.inbox.current(fence) && !signal.aborted, "cancelled")
  const { previous, event } = removalScope(store, effect.scope, target)
  if (effect.state === "verified" && effect.proof?.state === "applied" && effect.proof.ref === event) {
    store.remove("event-arrival", key(target, event))
    const zone = runtime.settings.profile.timeZone
    const when = new Intl.DateTimeFormat("en-US", {
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZone: zone,
    }).format(previous.start)
    const from = runtime.settings.mode === "fixture" ? "the simulated calendar" : "the calendar"
    return {
      text: "Removed “" + previous.title + "” (" + when + ") from " + from + ".",
      private: true,
      evidence: [event],
    }
  }
  if (effect.state === "failed" || effect.state === "cancelled")
    return failed("I couldn’t verify that unchanged private entry for removal. I left it alone.")
  if (run.deadline !== undefined && store.clock.now() >= run.deadline)
    return failed("The calendar hasn’t confirmed the removal. I won’t repeat the request.")
  await waitForReceipt(ctx, {
    action: "calendar-remove",
    effect: effect.id,
    progress: "Requested the removal",
    next: "Check the same calendar entry",
    notice: "I’m checking whether that calendar entry was removed.",
  })
}
