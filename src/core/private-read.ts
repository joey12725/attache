import type { Context } from "./runtime.ts"
import type { Run } from "./types.ts"
import { minute, requireThat } from "./util.ts"

// Keep a transient reading out of durable conversation memory, display
// mirrors and later model contexts. The requesting endpoint can still poll
// for its verified result. An ambiguous delivery must always be reconciled.
export function privateReading(ctx: Context, expires?: number) {
  const { turn, runtime } = ctx
  requireThat(
    turn.audience === "owner" && turn.direct && turn.actor === runtime.settings.profile.principalRef,
    "auth",
  )
  transient(ctx, expires)
}
// A refusal should not turn a private question into a durable note. This
// controls retention only. A source lookup still requires privateReading.
export function transient(ctx: Context, expires?: number) {
  const { runtime, fence, signal } = ctx,
    now = runtime.store.clock.now()
  const live = runtime.inbox.current(fence)
  requireThat(live && live.state === "running" && !signal.aborted, "auth")
  const until = Math.min(
    expires ?? Infinity,
    Number(live.payload?.readingUntil ?? Infinity),
    now + 5 * minute,
  )
  requireThat(Number.isSafeInteger(until) && until > now, "expired")
  live.payload = { ...live.payload, privateReading: true, readingUntil: until }
  runtime.inbox.save(live)
}
export function readingCurrent(r: Run, now: number) {
  return !r.payload?.readingUntil || now < Number(r.payload.readingUntil)
}
export function mirrorAllowed(r: Run) {
  const p = r.payload
  return (
    r.origin.surface === "discord" &&
    r.origin.audience === "owner" &&
    r.state === "done" &&
    !!r.proof &&
    !!r.outcome &&
    !r.outcome.private &&
    !p?.privateReading &&
    !p?.privateProfile &&
    !p?.privateNote &&
    !p?.privateRecall &&
    !p?.privateDelivery &&
    !p?.verbatimFile &&
    !p?.roster &&
    !p?.retired
  )
}
// These channels have dedicated bounded readers which project specific fields.
// A generic conversation search must never return the raw source instead.
export const protectedChannel = (channel: string) =>
  /^(?:location|simplefin|health|email|imap|beeper)(?:\.|$)/i.test(channel)
