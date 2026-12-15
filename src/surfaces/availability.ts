import { Temporal } from "@js-temporal/polyfill"
import { dateAt, key, minute, requireThat, zoned } from "../core/util.ts"
import { previousAnswer } from "../core/previous.ts"
import { isVoice } from "../core/inbox.ts"
import type { Outcome } from "../core/types.ts"
import type { Context } from "../core/runtime.ts"
import type { Followups } from "../discovery/next.ts"
import { calendarText, clockText, intervalText, uniqueOccurrences, type CalendarRange } from "./agenda.ts"
import { stableRead, type CalendarItem } from "./lookups.ts"
import { wakePrefix } from "../core/names.ts"

const weekdays = "monday tuesday wednesday thursday friday saturday sunday".split(" ")
const days = "(?:today|tomorrow|tonight|" + weekdays.join("|") + ")"
const part = "(?:morning|afternoon|evening)"
const datePart = "(?:" + days + "(?: " + part + ")?|this " + part + ")"
const time = String.raw`(?:noon|midnight|\d{1,2}(?::[0-5]\d)?(?:\s*[ap]\.?m\.?)?)`
const suffix = new RegExp(" (?:on |for )?(" + datePart + ")$")
const prefix = new RegExp("^(?:on |for )?(" + datePart + ")(?: |$)")
const specific = new RegExp("^(?:at )?(" + time + ")$")
const between = new RegExp(
  "^(?:from |between )?(" + time + ")(?: to | through | until | and | ?[-–—] ?)(" + time + ")$",
)
type Part = "morning" | "afternoon" | "evening"
type Query = {
  date: string
  part?: Part
  mode: "openings" | "period" | "point" | "interval" | "now"
  from?: string
  to?: string
  minutes?: number
}
type Answer = { query: Query; at: number; until: number; prompt?: string }
const normalize = (text: string) =>
  text
    .trim()
    .toLowerCase()
    .replace(/[?!.]+$/, "")
    .replaceAll("’", "'")
    .replace(/\s+/g, " ")
    .replace(wakePrefix(), "")
    .replace(/^(?:(?:please |can you |could you )?(?:tell me |check )?)?/, "")
const unavailable = (text: string): Outcome => ({ text, failed: true, private: true })
function on(date: string, at: number, zone: string) {
  const base = zoned(at, zone).toPlainDate()
  const [day, part] = date.split(" ")
  const weekday = weekdays.indexOf(day) + 1
  const offset = day === "tomorrow" ? 1 : weekday ? (weekday - base.dayOfWeek + 7) % 7 : 0
  if (day === "tonight" && part) return
  return {
    date: base.add({ days: offset }).toString(),
    part: (day === "tonight" ? "evening" : part) as Part | undefined,
  }
}

export function availabilityRequest(text: string, at: number, zone: string): Query | undefined {
  if (text.length > 180 || /[\r\n]/.test(text)) return
  const body = normalize(text)
  const direct =
    /^(?:am i (?:free|available|busy)|is my calendar (?:free|open|clear)|do i have (?:anything|any plans)(?: scheduled)?|if i(?:'m| am) (?:free|available|busy)) (.+)$/.exec(
      body,
    )
  const search =
    /^(?:when am i (?:free|available)|what time am i free|what (?:openings|free time) do i have|show me (?:my )?(?:openings|free time)|any openings)(?: (.+))?$/.exec(
      body,
    )
  const duration =
    /^(?:do i have (?:the next )?|am i free for (?:the next )?)(\d{1,3}) (minutes?|mins?|hours?|hrs?)(?: (?:free|open))?(?: (?:right )?now)?$/.exec(
      body,
    )
  if (duration) {
    const minutes = Number(duration[1]) * (duration[2].startsWith("h") ? 60 : 1)
    if (minutes > 0 && minutes <= 360) return { mode: "now", minutes, date: dateAt(at, zone) }
    return
  }
  if (!direct && !search) return
  let value = direct?.[1] ?? search?.[1] ?? "today"
  if (!search && /^(?:right )?now$/.test(value)) return { mode: "now", date: dateAt(at, zone) }
  const first = prefix.exec(value)
  const last = !first ? suffix.exec(value) : undefined
  const window = on((first ?? last)?.[1] ?? "today", at, zone)
  if (!window) return
  if (first) value = value.slice(first[0].length)
  else if (last) value = value.slice(0, last.index)
  if (!value) return { ...window, mode: search ? "openings" : "period" }
  if (search) return
  const range = between.exec(value)
  if (range) return { ...window, mode: "interval", from: range[1], to: range[2] }
  const start = specific.exec(value)
  if (start) return { ...window, mode: "point", from: start[1] }
}

const clean = (x: string) => x.replace(/[. ]/g, "")
function clock(text: string, part?: Part, implicit?: string) {
  const value = clean(text)
  if (value === "noon") return "12:00"
  if (value === "midnight") return "00:00"
  const m = /^(\d{1,2})(?::([0-5]\d))?([ap]m)?$/.exec(value)
  if (!m) return
  const hour = Number(m[1])
  const suffix =
    m[3] ?? implicit ?? (hour >= 1 && hour <= 12 && part ? (part === "morning" ? "am" : "pm") : undefined)
  if ((suffix && (hour < 1 || hour > 12)) || hour > 23) return
  if (!suffix && (!m[2] || (hour > 0 && hour <= 12 && !m[1].startsWith("0")))) return
  const h = suffix ? (hour % 12) + (suffix === "pm" ? 12 : 0) : hour
  return String(h).padStart(2, "0") + ":" + (m[2] ?? "00")
}
function windowFor(q: Query, now: number, zone: string): CalendarRange | undefined {
  if (q.mode === "now")
    return {
      from: now,
      to: q.minutes
        ? now + q.minutes * minute
        : zoned(now, zone).startOfDay().add({ days: 1 }).epochMilliseconds,
    }
  const d = Temporal.PlainDate.from(q.date)
  const when = (time: string) =>
    d.toPlainDateTime(Temporal.PlainTime.from(time)).toZonedDateTime(zone, { disambiguation: "reject" })
      .epochMilliseconds
  const end = d.add({ days: 1 }).toZonedDateTime(zone).epochMilliseconds
  if (q.mode === "openings" || q.mode === "period") {
    const list = q.mode === "openings"
    const hours =
      q.part === "morning"
        ? [list ? 8 : 6, 12]
        : q.part === "afternoon"
          ? [12, 17]
          : q.part === "evening"
            ? [17, list ? 21 : 24]
            : list
              ? [9, 20]
              : [0, 24]
    const h = (n: number) => (n === 24 ? end : when(String(n).padStart(2, "0") + ":00"))
    return { from: Math.max(now, h(hours[0])), to: h(hours[1]) }
  }
  const suffix = q.to ? clean(q.to).match(/([ap]m)$/)?.[1] : undefined
  const start = clock(q.from!, q.part, suffix),
    stop = q.to ? clock(q.to, q.part) : undefined
  if (!start || (q.to && !stop)) return
  const from = when(start),
    to = stop && q.to !== "midnight" ? when(stop) : end
  if (q.part) {
    const h = Number(start.split(":")[0])
    if (q.part === "morning" ? h >= 12 : q.part === "afternoon" ? h < 12 || h >= 17 : h < 17) return
  }
  if (q.to && (to <= from || (to - from > 6 * 60 * minute && !/[ap]m$/.test(clean(q.from!)) && !!suffix)))
    return
  return { from, to }
}

export function gaps(window: CalendarRange, items: CalendarItem[]) {
  const result: CalendarRange[] = []
  let cursor = window.from
  for (const row of items
    .filter((e) => !e.transparent && e.end > window.from && e.start < window.to)
    .sort((a, b) => a.start - b.start)) {
    if (row.start > cursor) result.push({ from: cursor, to: row.start })
    cursor = Math.max(cursor, row.end)
  }
  if (cursor < window.to) result.push({ from: cursor, to: window.to })
  return result
}
function describe(q: Query, window: CalendarRange, rows: CalendarItem[], zone: string) {
  const { from, to } = window
  const busy = uniqueOccurrences(rows)
    .filter((e) => !e.transparent && e.end > from && e.start < to)
    .sort((a, b) => a.start - b.start || Number(b.confirmed) - Number(a.confirmed))
  const time = (at: number) => clockText(at, zone, dateAt(at, zone) !== dateAt(from, zone))
  const day = (at: number) => clockText(at, zone)
  const span = (a: number, b: number) =>
    day(a) + " – " + clockText(b, zone, dateAt(b, zone) !== dateAt(a, zone))
  const length = (ms: number) =>
    ms < minute ? "under 1 min" : intervalText(Math.floor(ms / minute) * minute)
  if (q.mode === "openings") {
    const open = gaps(window, busy)
    if (!open.length) return "No calendar openings between " + day(from) + " and " + time(to) + "."
    if (open.length === 1 && open[0].from === from && open[0].to === to)
      return "Your calendar is clear for " + span(from, to) + " (" + length(to - from) + ")."
    const windows = open
      .slice(0, 8)
      .map((w) => time(w.from) + " – " + time(w.to) + " (" + length(w.to - w.from) + ")")
    return [
      "Calendar openings · " + span(from, to),
      ...windows,
      ...(open.length > 8 ? [String(open.length - 8) + " more openings."] : []),
    ].join("\n")
  }
  const point = q.mode === "point" || (q.mode === "now" && !q.minutes)
  const first = busy[0]
  if (point && (!first || first.start > from)) {
    const end = first?.start ?? to
    return (
      "Your calendar is clear from " + day(from) + " until " + time(end) + " (" + length(end - from) + ")."
    )
  }
  if (!first) return "Your calendar is clear for " + span(from, to) + "."
  const title = calendarText(first.title) ?? "Calendar event"
  const conflicts = point ? busy.filter((e) => e.start <= from) : busy
  const label =
    (first.confirmed ? "Busy" : "Tentative hold") + " · " + title + " · " + span(first.start, first.end)
  return label + (conflicts.length > 1 ? "\n" + (conflicts.length - 1) + " more overlapping." : "")
}

function follow(ctx: Context, zone: string, now: number): { query: Query; at: number } | undefined {
  if (ctx.turn.audience !== "owner" || (isVoice(ctx.turn.source) && !ctx.turn.consent)) return
  const text = normalize(ctx.run.text)
  const detail = /^(?:what about|how about|and) (.+)$/.exec(text)
  const response = /^(?:(\d{1,2}(?::[0-5]\d)?)\s*)?([ap])\.?m$/.exec(text)
  if (!detail && !response) return
  const parent = previousAnswer(ctx)
  const prior = parent?.payload?.freeReading as Answer | undefined
  if (!prior || Math.max(ctx.turn.at, now) >= prior.until) return
  if (response && prior.prompt && (!response[1] || response[1] === prior.prompt)) {
    return { at: prior.at, query: { ...prior.query, from: prior.prompt + response[2] + "m" } }
  }
  if (!detail || prior.query.mode === "now") return
  if (new RegExp("^" + datePart + "$").test(detail[1])) {
    const window = on(detail[1], ctx.turn.at, zone)
    if (window)
      return { at: ctx.turn.at, query: { ...prior.query, ...window, part: window.part ?? prior.query.part } }
  }
  if (specific.test(detail[1]) || between.test(detail[1])) {
    const query = availabilityRequest("am i free " + detail[1], ctx.turn.at, zone)
    if (query) return { at: ctx.turn.at, query: { ...query, date: prior.query.date, part: prior.query.part } }
  }
}
export async function freeTime(ctx: Context, service?: Followups): Promise<Outcome | undefined> {
  const { run, runtime, turn, fence, signal } = ctx
  if (!service || run.media.length || turn.media.length || !turn.direct || run.intent !== "turn") return
  const now = runtime.store.clock.now(),
    zone = runtime.settings.profile.timeZone
  const held = run.payload?.freeReading as Answer | undefined
  const request = availabilityRequest(run.text, turn.at, zone)
  const source = held ?? (request ? { query: request, at: turn.at } : follow(ctx, zone, now))
  if (!source) return
  const { query: q, at } = source
  const allowed = turn.audience === "owner" && (!isVoice(turn.source) || turn.consent)
  const retain = (prompt?: string) => {
    const current = runtime.inbox.current(fence)
    requireThat(current?.state === "running" && !signal.aborted, "cancelled")
    if (!allowed) return
    const answer: Answer = { query: q, at, until: Math.min(turn.at + 5 * minute, now + 5 * minute), prompt }
    current.payload = { ...current.payload, freeReading: answer }
    runtime.inbox.save(current)
  }
  if (q.mode === "point" && !q.part && q.from && /^(?:[1-9]|1[012])(?::[0-5]\d)?$/.test(q.from)) {
    retain(q.from)
    return { text: q.from + " AM or " + q.from + " PM?", private: true }
  }
  let window: CalendarRange | undefined
  try {
    window = windowFor(q, now, zone)
  } catch {}
  if (!window) return unavailable("Which time? Include AM or PM and a local time that occurs once.")
  if (window.from < now - 30_000 || window.from >= window.to)
    return unavailable("That time has already passed. Which day and time did you mean?")
  const range = window
  const calendar = await stableRead(
    service.port,
    "calendar",
    "",
    (s) => service.port.calendar(s, range),
    signal,
  ).catch(() => undefined)
  const checked = runtime.store.clock.now()
  if (
    !calendar?.complete ||
    !Number.isSafeInteger(calendar.checked) ||
    calendar.checked > checked ||
    checked - calendar.checked >= minute ||
    range.to <= checked ||
    calendar.events.some(
      (e) => !Number.isSafeInteger(e.start) || !Number.isSafeInteger(e.end) || e.start >= e.end,
    )
  )
    return unavailable("I couldn’t verify all your calendars, so I can’t confirm that time.")
  const edge = calendar.events
    .filter((e) => !e.transparent)
    .map((e) => (e.start > checked ? e.start : e.end))
    .filter((t) => t > checked)
  service.availability(ctx, calendar, Math.min(range.to, checked + minute, ...edge))
  retain()
  const evidence = key(
    calendar.checked,
    range,
    calendar.events.map((e) => [e.account, e.id, e.start, e.end, e.confirmed, !!e.transparent]),
  )
  return { text: describe(q, range, calendar.events, zone), private: true, evidence: [evidence] }
}
