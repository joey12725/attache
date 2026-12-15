import type { Outcome, Run } from "../core/types.ts"
import type { Effect, Proof } from "./authority.ts"
import { key } from "../core/util.ts"

// An operation can outlive the provider turn that was meant to explain it.
// Keep this path independent of that provider. No targets, arguments, external
// receipt text or earlier private details belong in these messages.
function confirmation(e: Effect, p: Proof) {
  const { action, capability } = e.scope
  if (p.state === "accepted") {
    if (capability === "communicate") return "The service accepted the message. Delivery is unconfirmed."
    if (action === "media-add") return "The library request was accepted. Availability is unconfirmed."
    return "The request was accepted. Completion is unconfirmed."
  }
  if (capability === "communicate")
    return p.state === "delivered"
      ? "The message was delivered."
      : "The messaging service confirmed the send."
  if (capability === "delete" && action === "calendar-remove" && p.state === "applied")
    return "I verified the calendar entry was removed."
  if (capability === "device") {
    if (action === "print")
      return p.state === "complete" ? "The print finished." : "The printer started the job."
    if (action === "resume" || action === "play") return "I verified playback."
    if (action === "pause") return "I verified that playback paused."
    if (action === "volume") return "I verified the volume change."
    if (action === "alarm") return "I verified the alarm change."
    return "I verified the device change."
  }
  if (capability === "internal-write") {
    if (action === "recover" && p.state === "delivered") return "The missing delivery was confirmed."
    if (action === "transcribe" && p.state === "complete") return "The transcript is ready."
    if (action === "media-add" && p.state === "complete") return "I verified that the item is in the library."
    if (action === "calendar-inferred" || action === "calendar" || action === "calendar-move")
      return "I verified the calendar change."
    if (action === "prepare") return "I verified the prepared result."
    if (action === "plane") return "I verified the change in Plane."
  }
  return "I verified the change."
}

export function interrupted(run: Pick<Run, "id" | "revision">, effects: Effect[]): Outcome | undefined {
  const lines = new Map<string, number>(),
    evidence: string[] = []
  let uncertain = false,
    prior = false
  for (const e of effects) {
    if (e.run !== run.id || e.revision > run.revision) continue
    if (e.state === "ambiguous" || e.state === "submitted") {
      uncertain = true
      continue
    }
    if (e.state !== "verified") continue
    const p = e.proof
    if (
      !p ||
      !p.ref ||
      p.key !== e.id ||
      p.target !== e.scope.target ||
      !["applied", "delivered", "complete", "accepted"].includes(p.state)
    ) {
      uncertain = true
      continue
    }
    if (e.revision !== run.revision) {
      prior = true
      continue
    }
    const line = confirmation(e, p)
    lines.set(line, (lines.get(line) ?? 0) + 1)
    evidence.push(key(e.id, p.ref, p.state))
  }
  if (!lines.size && !uncertain && !prior) return
  const result = Array.from(lines, ([line, count]) =>
    count === 1 ? line : count + " separate receipts. " + line,
  )
  if (prior) result.push("A change from your earlier instruction already went through.")
  if (uncertain)
    result.push(
      "I couldn’t confirm " +
        (result.length ? "another" : "the") +
        " request. It may already have gone through, so I haven’t repeated it.",
    )
  else result.push("I couldn’t verify the rest of my reply.")
  return { text: result.join(" "), failed: true, private: true, evidence }
}
