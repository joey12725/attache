import { durationMs, durationText } from "../core/spoken-time.ts"
import { bounded, hour, key, minute, requireThat, sensitive } from "../core/util.ts"
import type { Context } from "../core/runtime.ts"
import type { TripPort, Journey } from "../adapters/routes.ts"
import type { Calendar, CalendarItem } from "../surfaces/lookups.ts"
import { calendarDigest } from "../discovery/versions.ts"
import { clockText } from "../surfaces/agenda.ts"
import type { Venues, Visit } from "../surfaces/venues.ts"
import type { CalendarBinding } from "./plans.ts"
import { arrivalQuestion, estimateStart, type Leaving } from "./arrival-question.ts"

type Place = { label: string } | { venue: string }
export type Stop = { place: Place; stay?: number; leaving?: Leaving; from?: number | "now"; event?: string }
export type StopProof = {
  venue: string
  event: string
  from: number | "now"
  stay?: number
  until: number
  version: string
  schedule: string
}
const amount = (s: string) => {
  try {
    const span = durationMs(s.toLowerCase()) / minute
    if (Number.isInteger(span) && span >= 1 && span <= 180) return span
  } catch {}
  return 0
}
const short = (s: string) =>
  s
    .trim()
    .replace(/[.?!]+$/, "")
    .replace(/\s+/g, " ")
const safe = (s: string) =>
  s.length <= 110 && !/[\p{Cc}\p{Cf}]|@|https?:|[<>`*\[\]]/iu.test(s) && !sensitive(s)

// A stop is hypothetical. It has no calendar, spending or reminder operation.
export function stopQuestion(input: string): { event: string; stop: Stop } | undefined {
  if (input.length > 190 || /[\n\r]/.test(input)) return
  const q = short(input).replace(/^please /i, "")
  const parts = q.split(/ (?:before|on (?:my|our|the) way to) /i)
  if (parts.length > 2) return
  const m =
    /^(?:(?:can|could|would) (?:i|we) (?:still )?(?:make a stop|stop|swing) (?:at|by)|(?:do|would) (?:i|we) (?:still )?have time to (?:stop|swing) (?:at|by)|how (?:long|much time) (?:can|could|do) (?:i|we) (?:spend|stay|stop|have) at) (.{2,110}?)(?: for (.{1,45}))?$/i.exec(
      parts[0],
    )
  const timed =
    /^(?:(?:can|could) (?:i|we) (?:fit in|make) (?:a |an )?(.{1,40}?) stop at|(?:do|would) (?:i|we) have (.{1,40}?) (?:to spend )?at) (.{2,110})$/i.exec(
      parts[0],
    )
  const label = (m?.[1] ?? timed?.[3])?.trim()
  if (!label || !safe(label)) return
  const period = m?.[2] ?? timed?.[1] ?? timed?.[2]
  return { event: parts[1] ?? "that", stop: { place: { label }, stay: period ? amount(period) : undefined } }
}
export function changeStop(input: string, prior: StopProof): Stop | undefined {
  const q = short(input).toLowerCase()
  const stay =
    /^(?:what if (?:i|we) (?:stay|spend)(?: there)?(?: for)?|what about|how about|make (?:it|that)) (.{1,45}?)(?: there)?(?: instead)?$/.exec(
      q,
    )
  const next: Stop = { place: { venue: prior.venue }, stay: prior.stay, from: prior.from, event: prior.event }
  if (stay && durationText(stay[1])) return { ...next, stay: amount(stay[1]) }
  if (/^how (?:long|much time) (?:can|could|do) (?:i|we) (?:stay|spend|have)(?: there)?$/.test(q))
    return { ...next, stay: undefined }
  if (
    /^(?:when|what time) (?:should|do) (?:i|we) (?:need to |have to )?(?:leave there|leave the stop|head out from there)$/.test(
      q,
    )
  )
    return next
  const question = arrivalQuestion(q)
  if (question && !question.event) return { ...next, leaving: question.leaving }
}
export const stopStart = (stop: Stop, at: number, zone: string) => {
  if (!stop.leaving || stop.leaving.type === "repeat") return stop.from ?? "now"
  if (stop.leaving.type === "now") return "now"
  return estimateStart(stop.leaving, at, zone, stop.from)
}
const fresh = (j: Journey, now: number) =>
  j.observed <= j.checked &&
  j.checked <= now &&
  now - j.observed < 5 * minute &&
  now - j.checked < minute &&
  Number.isSafeInteger(j.minutes) &&
  j.minutes > 0 &&
  !!j.reference
const cushion = 5
export type StopCheck = {
  route: TripPort
  hours: Venues
  read: CalendarBinding["read"]
  range: [number, number]
  calendar: Calendar
  event: CalendarItem
  arrive: number
  stop: Stop
  from: number | "now"
  schedule: () => string
  version: string
}
type Result = { text: string; proof: StopProof; expires: number; evidence: string[] } | { failure: string }
function windowAt(v: Visit, arrival: number, last: number, stay?: number) {
  const slots = v.periods
    .map((p) => {
      const begin = Math.max(p.open, arrival),
        end = Math.floor(Math.min(p.close, last) / minute) * minute
      return { begin, end, minutes: Math.floor((end - begin) / minute) }
    })
    .filter((s) => s.minutes > 0)
  return (
    (stay ? slots.find((s) => s.minutes >= stay) : undefined) ??
    slots.toSorted((a, b) => b.minutes - a.minutes)[0]
  )
}
const minuteText = (n: number) => n + (n === 1 ? " minute" : " minutes")

// Check the stop and onward leg before requesting a device fix. Repeat
// both source reads after routing to catch a change during the lookup.
export async function checkStop(ctx: Context, q: StopCheck): Promise<Result> {
  const { signal, runtime } = ctx
  const { route, hours, read, calendar, event, stop, from, arrive, schedule, version } = q
  const zone = runtime.settings.profile.timeZone,
    now = () => runtime.store.clock.now()
  const clock = (ms: number) => clockText(ms, zone, false)
  const begin = from === "now" ? now() : from
  if (!event.place || !safe(event.place) || !route.between)
    return { failure: "I need both destinations mapped before I can check a stop." }
  if (event.kind === "flight")
    return {
      failure:
        "I can’t fit a stop against a flight’s departure time. I need the time you need to be at the airport.",
    }
  if (begin < now() && from !== "now")
    return { failure: "That departure time has passed. What time would you leave?" }
  if (arrive <= begin || arrive > now() + 6 * hour)
    return {
      failure:
        "I can check a stop before a meeting in the next six hours. I need a departure before the meeting.",
    }
  const conflicts = calendar.events.filter(
    (e) => !e.transparent && e !== event && e.start < arrive && e.end > begin,
  )
  if (conflicts.some((e) => e.confirmed))
    return {
      failure: "Another confirmed calendar block overlaps that trip. I can’t count that time as free.",
    }
  const before = calendarDigest(calendar.events)
  const first = await bounded(1900, (s) => hours.visit(stop.place, begin, arrive, s), signal).catch(
    () => undefined,
  )
  if (!first || !safe(first.label))
    return { failure: "I couldn’t verify one location and its opening hours for that stop." }
  const leave = arrive - cushion * minute
  if (!first.periods.some((p) => p.open < leave && p.close > begin))
    return { failure: first.label + " isn’t open during that window." }
  const onward = await bounded(2400, (s) => route.between!(first.label, event.place!, s), signal).catch(
    () => undefined,
  )
  if (!onward || !fresh(onward, now()))
    return { failure: "I couldn’t verify the route from " + first.label + " to the meeting." }
  const last = leave - onward.minutes * minute
  if (last <= begin || !first.periods.some((p) => p.open < last && p.close > begin))
    return {
      failure:
        "There isn’t room for that stop and a five-minute arrival cushion. The onward trip alone takes about " +
        minuteText(onward.minutes) +
        ".",
    }
  if (version !== schedule() || first.version !== hours.revision)
    return { failure: "The itinerary or hours changed while I was checking." }
  const inbound = await bounded(2600, (s) => route.estimate(first.label, s), signal).catch(() => undefined)
  if (!inbound || !fresh(inbound, now()) || inbound.mode !== onward.mode)
    return { failure: "I couldn’t verify both legs from your current position with the same travel mode." }
  const [final, repeat] = await Promise.all([
    bounded(2600, (s) => read(...q.range, s), signal).catch(() => undefined),
    bounded(1900, (s) => hours.visit({ venue: first.venue }, begin, arrive, s), signal).catch(
      () => undefined,
    ),
  ])
  const at = now(),
    start = from === "now" ? at : from
  requireThat(runtime.inbox.current(ctx.fence)?.state === "running" && !signal.aborted, "cancelled")
  if (
    !final?.complete ||
    final.checked < calendar.checked ||
    final.checked > at ||
    at - calendar.checked >= minute ||
    before !== calendarDigest(final.events) ||
    !repeat ||
    first.proof !== repeat.proof ||
    repeat.version !== first.version ||
    first.version !== hours.revision ||
    version !== schedule() ||
    !fresh(inbound, at) ||
    !fresh(onward, at)
  )
    return { failure: "The calendar, route or hours changed. I couldn’t confirm that stop." }
  if (start < at) return { failure: "That departure is already past. Ask me again from now." }
  const reach = start + inbound.minutes * minute
  const slot = windowAt(repeat, reach, last, stop.stay)
  const travel = onward.mode === "auto" ? "driving" : onward.mode === "bicycle" ? "cycling" : "walking"
  const lines: string[] = []
  if (conflicts.length) lines.push("This assumes the tentative hold clears.")
  if (!slot) lines.push("There’s no full minute at " + first.label + " with a five-minute arrival cushion.")
  else {
    const fits = !!stop.stay && stop.stay <= slot.minutes
    const limit = minuteText(slot.minutes) + " at " + first.label
    lines.push(
      fits
        ? "You can spend " + minuteText(stop.stay!) + " at " + first.label + "."
        : stop.stay
          ? "That’s too long. You have up to " + limit + "."
          : "You have up to " + limit + ".",
    )
    if (slot.begin > reach) lines.push("It opens at " + clock(slot.begin) + ".")
    if (fits) {
      const latest = slot.end - (inbound.minutes + stop.stay!) * minute
      if (latest >= start + minute) lines.push("Head out by " + clock(latest) + ".")
      const eta = slot.begin + stop.stay! * minute + onward.minutes * minute
      lines.push(
        "You’d arrive around " +
          clock(eta) +
          ", about " +
          minuteText(Math.floor((arrive - eta) / minute)) +
          " early.",
      )
    }
    lines.push(
      "Leave " +
        first.label +
        " by " +
        clock(Math.floor(slot.end / minute) * minute) +
        " for at least five minutes to spare.",
    )
  }
  lines.push(
    "Leaving " +
      (from === "now" ? "now" : "at " + clock(start)) +
      ", allow " +
      inbound.minutes +
      " min " +
      travel +
      " there and " +
      onward.minutes +
      " min on to " +
      event.title +
      " at " +
      clock(arrive) +
      ".",
  )
  const expires = Math.min(
    at + 20_000,
    calendar.checked + minute,
    first.expires,
    repeat.expires,
    onward.checked + minute,
    inbound.checked + minute,
    inbound.observed + 5 * minute,
    leave,
    from === "now" ? Infinity : from,
  )
  if (expires <= at) return { failure: "That timing is already out of date." }
  return {
    text: lines.join(" "),
    expires,
    proof: {
      event: key(event.account, event.id),
      venue: first.venue,
      from,
      stay: stop.stay,
      version: first.version,
      schedule: version,
      until: at + 5 * minute,
    },
    evidence: [first.proof, before, onward.reference, inbound.reference],
  }
}
