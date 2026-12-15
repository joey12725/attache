import { confirmedControls } from "../surfaces/compound.ts"
import { retryLibrary } from "../work/library-followups.ts"
import type { Run } from "./types.ts"

// Re-read only the originally selected item. Never re-run a completed effect
// or start an unrestricted lookup from a newer conversation.
export function readRetry(r: Run) {
  if (r.payload?.replyChecked && r.payload?.replyCheck && Number(r.payload.replyRetry ?? 0) < 2)
    return {
      replyRetry: Number(r.payload.replyRetry ?? 0) + 1,
      replyChecked: undefined,
      chatView: undefined,
      readingUntil: undefined,
    }
  const library = retryLibrary(r)
  if (library) return library
  const p = r.payload
  const trip = p?.itinerary as { event?: string; stop?: unknown } | undefined
  if (trip) {
    const n = Number(p?.tripRetry ?? 0)
    if (n < 2)
      return {
        tripRetry: n + 1,
        tripEvent: trip.event,
        tripStop: trip.stop,
        itinerary: undefined,
        ...(p?.checkTarget ? { readingUntil: undefined } : {}),
      }
    return
  }
  const proof = p?.readProof as { origin?: string } | undefined
  const n = Number(p?.readRetry ?? 0)
  if (proof && n < 2)
    return {
      readRetry: n + 1,
      readOrigin: proof.origin,
      readProof: undefined,
      following: undefined,
      rundown: undefined,
      dueProof: undefined,
    }
}

// Each freshness check has a matching plain-language fallback. Remove all
// expired evidence before attempting to deliver that fallback on its own key.
const reasons = {
  replyChecked:
    "I couldn’t verify the reply before delivering that reminder. Check the original conversation.",
  chatView: "That private chat changed or the reading expired before delivery.",
  appointmentQuestion: "That scheduling question expired. I haven’t added an event.",
  libraryItem: "The library status changed before delivery. I couldn’t confirm availability.",
  commitmentView:
    "Your commitments changed before I could deliver that. I couldn’t confirm the current list.",
  roster: "The guest check expired before delivery. I don’t have a current count.",
  readingUntil: "That reading expired before delivery. Ask me again for a fresh check.",
  rundown: "Your day changed before I could deliver that answer. I couldn’t verify the latest rundown.",
  dueProof: "The deadlines changed before delivery. I couldn’t verify the latest list.",
  taskView: "That task list expired before delivery. I couldn’t verify the current list.",
  recallSource:
    "That earlier source changed or expired before delivery. I couldn’t verify your original wording.",
  sharedDetail: "That outing changed before I could confirm the details.",
  listing: "The listings or calendar check expired. I don’t have a current match.",
  listingDetail: "The listings or calendar check expired. I don’t have a current match.",
  readProof: "The source changed while I was checking it. I couldn’t verify the latest answer.",
  itinerary: "The itinerary changed before delivery. I couldn’t verify the current time.",
  hours: "The venue or its hours changed. Which place should I check?",
  screen: "That view has changed. Show me the item again?",
}

export function expiredAnswer(r: Run) {
  const detail = Object.entries(reasons).find(([flag]) => r.payload?.[flag])?.[1]
  if (!detail && !r.outcome?.offer) return
  const info =
    detail ??
    "That opening changed before I could confirm it. I don’t have another verified suggestion right now."
  const text = [confirmedControls(r), info].filter(Boolean).join("\n")
  const payload = { ...r.payload }
  for (const flag of [
    ...Object.keys(reasons),
    "forecastReceipt",
    "forecastPattern",
    "viewedOption",
    "eventPrepared",
    "guestView",
    "tripStop",
  ])
    delete payload[flag]
  return { payload, outcome: { text, private: true, failed: !!detail } }
}
