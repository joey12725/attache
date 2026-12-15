import { amendAdvance, advanceRequest } from "./event-time.ts"
import { amendReplyTime, replyRequest } from "./reply-time.ts"
import { amendTiming, calendarDetail, durationText, timing } from "./spoken-time.ts"
import { hour } from "./util.ts"
import { terminal, type Run } from "./types.ts"

const qualifier = /^(?:actually|i meant|sorry,? i meant|make that|instead)[,\s]+/i
const addition = /^(?:also|and\b|plus\b|add\b|please add\b)/i
const schedule =
  /^(?:let me know|tell me when|notify me|ping me|remind me|wake me|(?:(?:set )?(?:a |an |my )?)?(?:(?:gentle )?alarm|(?:\d+[ -]\w+ )?timer))\b/i
const dateWords = /\b(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day|today|tomorrow)\b/gi
const dayChange =
  /^(?:(?:make it|do|for|on|move it to|use)\s+)?((?:(?:mon|tues|wednes|thurs|fri|satur|sun)day|today|tomorrow))(?:\s+instead)?[.!]?$/i
const timeChange =
  /^(?:(?:make it|move it to|at|for)\s+)?(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)(?:\s+instead)?[.!]?$/i
const durationChange = /^(?:(?:make it|for|in)\s+)?(\d+)[ -](second|minute|hour|day)s?(?:\s+instead)?[.!]?$/i
const duration = /\b\d+[ -](?:second|minute|hour|day)s?\b/gi
const time = /\b\d{1,2}(?::\d{2})?(?:\s*[ap]m)?\b/gi
function fragment(text: string) {
  return text.trim().replace(qualifier, "").replace(/\*+$/, "").trim()
}
export function scheduleRequest(text: string) {
  return schedule.test(text) || !!timing(text) || !!advanceRequest(text)
}
export function replaceDetail(prior: string, text: string) {
  const change = fragment(text)
  const conditional = replyRequest(prior)
  if (conditional) return amendReplyTime(conditional, change)
  if (advanceRequest(prior)) return amendAdvance(prior, change)
  if (timing(prior)) return amendTiming(prior, change)
  const day = dayChange.exec(change)?.[1]
  if (day && prior.match(dateWords)?.length === 1) return prior.replace(dateWords, () => day)
  if (!scheduleRequest(prior)) return
  const length = durationChange.exec(change)
  if (length && prior.match(duration)?.length === 1) {
    const suffix = Number(length[1]) === 1 ? "" : "s"
    return prior.replace(duration, () => length[1] + " " + length[2] + suffix)
  }
  const at = timeChange.exec(change)?.[1]?.trim()
  if (at && !prior.match(duration) && prior.match(time)?.length === 1) {
    return prior.replace(time, (original) => {
      const suffix =
        !/[ap]m$/i.test(at) && Number(at.split(":")[0]) <= 12 ? (original.match(/\s*[ap]m$/i)?.[0] ?? "") : ""
      return at + suffix
    })
  }
}
function spokenDetail(change: string) {
  const detail = change
    .replace(/^(?:(?:make it|move it to|for|in|at) )/i, "")
    .replace(/\s+instead[.!?]*$|[.!?]+$/i, "")
    .trim()
  return durationText(detail) || calendarDetail(detail)
}
export function detailAmendment(text: string) {
  const change = fragment(text)
  return (
    (qualifier.test(text) || /\*+$/.test(text) || /^(?:make it|move it to) | instead[.!]?$/i.test(text)) &&
    (dayChange.test(change) || timeChange.test(change) || durationChange.test(change) || spokenDetail(change))
  )
}
export function correction(text: string) {
  return (
    qualifier.test(text) ||
    /^(?:also\b|and add\b|please add\b|.{1,64}\*+$)/i.test(text) ||
    detailAmendment(text)
  )
}
export function amendmentText(prior: string, text: string, isWorker: (text: string) => boolean) {
  const change = fragment(text)
  const replacement = replaceDetail(prior, text)
  if (replacement !== undefined) return replacement
  if (addition.test(change)) return prior + "\n" + change
  if (isWorker(change) || scheduleRequest(change)) return change
  return prior + "\nOwner correction (supersedes conflicting details) — " + change
}
const completeAsk =
  /^(?:\/|(?:please )?(?:(?:what|when|where|how|who|why|which|is|are|did|does|do|was|were|will|should|could|can|would)\b|(?:turn|switch|put|play|pause|resume|mute|unmute|quiet|stop|show|open|read|call|send|text|email|pay|buy|book|order|remember|forget|tell me|find me|check)\b))/i
export function standalone(text: string, old?: Run) {
  // A polite, fully addressed list or calendar request is independent even
  // while a page build is active. Keep the exact authenticated wording.
  if (
    /^please add .+ (?:to|on|onto) (?:my |the |our )?(?:calendar|[a-z][a-z0-9 -]{0,34} list)[?!.]*$/i.test(
      text,
    )
  )
    return text
  const stripped = text.replace(/^(?:actually|also|and also)[,\s]+/i, "").trim()
  if (stripped === text || !stripped) return
  if (scheduleRequest(stripped)) {
    if (/^actually\b/i.test(text) && old && scheduleRequest(old.text)) return
    return stripped
  }
  if (completeAsk.test(stripped)) {
    if (
      old?.intent === "worker" &&
      /^(?:can|could|would) you (?:please )?(?:make (?:it|that)|change|add|include|use|remove|move|edit|update|try)\b/i.test(
        stripped,
      )
    )
      return
    return stripped
  }
  if (addition.test(text) && old?.intent !== "worker") return stripped
}
export function localSubject(
  text: string,
  active: Run | undefined,
  last: Run | undefined,
  now: number,
  others: () => Run[],
) {
  // A running build, an alarm and an intervening quick question can all
  // coexist. A correction must match what it can actually replace.
  const live = (r?: Run) =>
    r && !r.payload?.retired && now - r.updated < 6 * hour && r.state !== "cancelled" ? r : undefined
  const recent = live(last),
    ongoing = live(active)
  if (detailAmendment(text)) {
    const matches = (r?: Run) => !!r && replaceDetail(r.text, text) !== undefined
    if (matches(recent)) return recent
    if (matches(ongoing) && !terminal.has(ongoing!.state)) return ongoing
    const candidates = others().filter((r) => live(r) && !terminal.has(r.state) && matches(r))
    return candidates.length === 1 ? candidates[0] : undefined
  }
  if (recent?.payload?.privateNote && qualifier.test(text)) return recent
  if (scheduleRequest(fragment(text))) {
    if (recent && scheduleRequest(recent.text)) return recent
    if (ongoing && scheduleRequest(ongoing.text) && !terminal.has(ongoing.state)) return ongoing
    return
  }
  if (ongoing && !terminal.has(ongoing.state) && ongoing.intent === "worker") return ongoing
  return recent ?? (ongoing && !terminal.has(ongoing.state) ? ongoing : undefined)
}
