import { dateAt, day, instant, key, minute, offsetDate, sensitive, zoned } from "../core/util.ts"
import type { Outcome } from "../core/types.ts"
import type { CalendarItem } from "./lookups.ts"
import { wakePrefix } from "../core/names.ts"

const weekdays = "monday tuesday wednesday thursday friday saturday sunday".split(" ")
const period = "today|tomorrow|the day after tomorrow|tonight|this weekend|" + weekdays.join("|")
const suffix = new RegExp(" (?:for |on )?(" + period + ")(?: (morning|afternoon|evening|night))?$")
const slot = / (?:this )?(morning|afternoon|evening)$/
const dateWord = new RegExp("^(" + period + ")$", "i")
const compact = (text: string) =>
  text
    .toLowerCase()
    .replaceAll("’", "'")
    .trim()
    .replace(/\s+/g, " ")
    .replace(wakePrefix(), "")
    .replace(/^(?:(?:please|can you|could you|would you) )?(?:tell me (?!about |more about ))?/, "")
    .replace(/[!?.]+$/, "")
    .replace(/,? please$/, "")
type Span = { period?: string; part?: string; view?: "whole" | "earlier" }
export type CalendarRange = { from: number; to: number }
const pastDate = new RegExp(
  "^(?:(?:on|for) )?(yesterday|today|earlier today|last night|last (?:" +
    weekdays.join("|") +
    "))(?: (morning|afternoon|evening|night))?$",
)
function calendarHistory(q: string): Ask | undefined {
  const whole =
    /^(?:show(?: me)?|read(?: me)?|give me|what(?:'s| is)(?: on)?) (?:my |the )?(?:full|entire|whole) (?:calendar|day|agenda|schedule)(?: (?:for )?(today|yesterday))?$/.exec(
      q,
    )
  if (whole) return { kind: "day", period: whole[1] ?? "today", meetings: false, view: "whole" }
  const past =
    /^(?:what was (?:on |in )?(?:my|the) (?:agenda|schedule|calendar)|what did i have (?:on (?:my |the )?(?:agenda|calendar|schedule)|scheduled)|(?:what|which) (?:meetings|appointments) did i have|what was i scheduled for) (.+)$/.exec(
      q,
    )
  const read =
    past ??
    /^(?:(?:show(?: me)?|read(?: me)?|check|what(?:'s| is) on) (?:my|the) (?:agenda|calendar|schedule|meetings|appointments)) (.+)$/.exec(
      q,
    )
  const previous = q.match(
    /^(?:show me |read me |what was |what was on )?yesterday's (?:agenda|calendar|schedule|meetings|appointments)$/,
  )
  const date = previous ? "yesterday" : read?.[1]?.replace(/^this (morning|afternoon|evening)$/, "today $1")
  if (!date) return
  const match = pastDate.exec(date)
  if (!match || (match[1] === "today" && !past) || (match[1] === "last night" && match[2])) return
  const period = match[1] === "earlier today" ? "today" : match[1] === "last night" ? "yesterday" : match[1]
  return {
    kind: "day",
    period,
    part: match[1] === "last night" ? "evening" : match[2],
    meetings: /meetings|appointments/.test(q),
    view: period === "today" ? "earlier" : "whole",
  }
}
export type Detail = "start" | "end" | "place" | "duration" | "wait" | "itinerary" | "summary" | "both"
type Ask = Span &
  ({ kind: "day"; meetings: boolean } | { kind: "event"; flight: boolean; meetings: boolean; detail: Detail })

export function calendarQuestion(text: string): Ask | undefined {
  if (text.length > 240 || /[\r\n]/.test(text)) return
  let q = compact(text)
  const historical = calendarHistory(q)
  if (historical) return historical
  const possessive = q.match(
    /^(?:what(?:'s| is) |show me |read me )?(today|tomorrow)'s (?:agenda|calendar|schedule)$/,
  )
  if (possessive) return { kind: "day", period: possessive[1], meetings: false }
  const dayPlan = q.match(
    /^(?:what(?:'s| does| is) |how(?:'s| is) )(today|tomorrow|my day|the day|my morning|my afternoon|my evening)(?: look(?:ing)?(?: like)?)?(?: (today|tomorrow))?$/,
  )
  if (dayPlan && (dayPlan[1].includes(" ") || q.includes(" look")))
    return {
      kind: "day",
      period: dayPlan[2] ?? (dayPlan[1] === "tomorrow" ? "tomorrow" : "today"),
      part: dayPlan[1].match(slot)?.[1],
      meetings: false,
    }
  const match = q.match(suffix),
    part = match ? match[2] : q.match(slot)?.[1]
  const span = { period: match?.[1] ?? (part ? "today" : undefined), part }
  if (match) q = q.slice(0, match.index)
  else if (part) q = q.replace(slot, "")
  if ((span.period === "this weekend" && part) || (span.period === "tonight" && part)) return
  if (
    /^(?:what (?:meetings|appointments) do i have|what(?:'s| is) (?:left )?(?:on |in )?(?:my |the )(?:schedule|calendar|agenda)(?: for (?:the )?day)?|(?:show me|read(?: me)?|check|give me|walk me through) (?:my |the )(?:day|calendar|agenda|schedule)|(?:what do i have|what have i got|what(?:'s| have) i got)(?: (?:planned|scheduled|coming up|on (?:my |the )?(?:schedule|calendar|agenda)))?|do i have (?:anything|any meetings|any appointments|any conflicts)|any (?:meetings|appointments|calendar conflicts))$/.test(
      q,
    )
  ) {
    if (!span.period && /^(?:what(?:'s| is) (?:on )?my calendar)$/.test(q))
      return { kind: "event", flight: false, meetings: false, detail: "start" }
    if (
      !span.period &&
      !/\b(?:day|calendar|agenda|schedule|planned|scheduled|meetings|appointments|conflicts)\b/.test(q)
    )
      return
    return { kind: "day", ...span, period: span.period ?? "today", meetings: /meetings|appointments/.test(q) }
  }
  if (/^(?:when|what time) (?:do|will) (?:i|we) (?:land|get in|touch down)$/.test(q))
    return { kind: "event", ...span, flight: true, meetings: false, detail: "end" }
  if (/^(?:when|what time) (?:do|will) (?:i|we) (?:fly out|take off)$/.test(q))
    return { kind: "event", ...span, flight: true, meetings: false, detail: "start" }
  if (
    /^(?:what(?:'s| is) next(?: (?:on my calendar|for me))?|what do i have next)$/.test(q) &&
    q.includes("calendar")
  )
    return { kind: "event", ...span, flight: false, meetings: false, detail: "start" }
  // Only an entire supported request can take the fast path. A mention
  // inside a draft or a further instruction belongs to the full agent.
  const subject =
    /(?<!\S)(?:(?:my|the|our) )?(?:(next) )?(?:([a-z]+) )?(thing|event|appointment|meeting|plan|flight)(?: on my calendar)?(?=$| )/.exec(
      q,
    )
  if (!subject) return
  const [, next, weekday, item] = subject
  const flight = item === "flight"
  if ((!next && !flight) || (weekday && (!dateWord.test(weekday) || span.period))) return
  if (weekday) span.period = weekday
  const question = q.slice(0, subject.index) + "@" + q.slice(subject.index + subject[0].length)
  let detail: Detail
  if (
    /^(?:when(?:'s| is)|what(?:'s| is)|what (?:time|day) is|which day is) @$/.test(question) ||
    /^(?:when|what time) (?:does|will) @ (?:start|begin|leave|take off|depart)$/.test(question)
  )
    detail = "start"
  else if (
    /^(?:when|what time) (?:does|will) @ (?:end|finish|wrap up|arrive|land|get in|touch down)$/.test(question)
  )
    detail = "end"
  else if (/^(?:where(?:'s| is) @(?: at)?|where (?:does|will) @ (?:take place|happen))$/.test(question))
    detail = "place"
  else if (/^(?:how long is @|how long (?:does|will) @ (?:last|take))$/.test(question)) detail = "duration"
  else if (
    /^(?:how (?:much (?:longer|time)|long) (?:do i have )?(?:until|till|before|to) @|how soon is @|how far (?:away|out) is @)$/.test(
      question,
    )
  )
    detail = "wait"
  else if (/^(?:(?:when|what time) and where|where and (?:when|what time)) is @$/.test(question))
    detail = "both"
  else if (
    /^(?:what(?:'s| are) the details (?:of|for) @|tell me about @|(?:show|give) me @|@ details)$/.test(
      question,
    )
  )
    detail = flight ? "itinerary" : "summary"
  else return
  return { kind: "event", ...span, flight, meetings: item === "meeting" || item === "appointment", detail }
}

function windowFor(q: Span, now: number, zone: string) {
  const past = q.period?.startsWith("last ")
  const weekday = weekdays.indexOf(q.period?.replace(/^last /, "") ?? "") + 1
  const local = zoned(now, zone),
    weekend = q.period === "this weekend"
  const offset =
    q.period === "yesterday"
      ? -1
      : past && weekday
        ? -((7 + local.dayOfWeek - weekday) % 7 || 7)
        : q.period === "tomorrow"
          ? 1
          : q.period === "the day after tomorrow"
            ? 2
            : weekend
              ? Math.max(0, 6 - local.dayOfWeek)
              : weekday
                ? (weekday + 7 - local.dayOfWeek) % 7
                : 0
  const date = offsetDate(dateAt(now, zone), offset),
    days = weekend && local.dayOfWeek !== 7 ? 2 : 1
  const end = offsetDate(date, days)
  const part = q.period === "tonight" ? "evening" : q.part
  const from = instant(
    date,
    part === "morning" ? "06:00" : part === "afternoon" ? "12:00" : part ? "17:00" : "00:00",
    zone,
  )
  const to =
    part === "morning" || part === "afternoon"
      ? instant(date, part === "morning" ? "12:00" : "17:00", zone)
      : instant(end, "00:00", zone)
  const label = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    weekday: "short",
    month: "short",
    day: "numeric",
  })
  return {
    from,
    to,
    label: label.format(from) + (days === 2 ? " – " + label.format(to - 1) : part ? " " + part : ""),
  }
}

// Keep the date anchored to the utterance through retries and overnight
// delivery. A historical question needs exactly the selected local day.
export function agendaRange(q: Ask, at: number, zone: string): CalendarRange | undefined {
  if (q.kind !== "day" || !q.view) return
  const { from, to } = windowFor(q, at, zone)
  return { from, to: q.view === "earlier" ? Math.min(at, to) : to }
}
export const inWindow = (e: CalendarItem, range: CalendarRange) => e.start < range.to && e.end > range.from
export function calendarText(s: string | undefined) {
  if (!s || sensitive(s) || /[\p{Cc}\p{Cf}]|@everyone|@here|<[@#]|(?:https?|file|data):|www\./iu.test(s))
    return
  return s.trim().replace(/\s+/g, " ").slice(0, 180) || undefined
}
export function clockText(at: number, zone: string, withDate = true) {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    ...(withDate ? { weekday: "long", month: "short", day: "numeric" } : {}),
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(at)
}
export function intervalText(ms: number) {
  const mins = Math.ceil(ms / minute)
  if (mins <= 0) return "0 min"
  const days = Math.floor(mins / 1440),
    hours = Math.floor((mins % 1440) / 60)
  return [
    days ? days + (days === 1 ? " day" : " days") : "",
    hours ? hours + " hr" : "",
    mins % 60 ? (mins % 60) + " min" : "",
  ]
    .filter(Boolean)
    .join(" ")
}
export function calendarDetail(e: CalendarItem, detail: Detail, at: number, shared = false): Outcome {
  const title = calendarText(e.title) ?? "Calendar event"
  const place = calendarText(e.place)
  const when = clockText(e.start, e.zone),
    ending = clockText(e.end, e.endZone ?? e.zone)
  const info = { evidence: [e.id] }
  const start = e.allDay ? dateAt(e.start, e.zone) + " · all day" : when
  if (detail === "wait")
    return {
      text: e.start > at ? "In " + intervalText(e.start - at) + "." : "It’s already started.",
      ...info,
    }
  if (detail === "start") return { text: (shared ? "" : title + " · ") + start + ".", ...info }
  if (detail === "end")
    return {
      text: e.allDay ? "It’s all day through " + offsetDate(dateAt(e.end, e.zone), -1) + "." : ending + ".",
      ...info,
    }
  if (detail === "duration") {
    const length = e.allDay
      ? zoned(e.end, e.zone).toPlainDate().since(zoned(e.start, e.zone).toPlainDate(), { largestUnit: "day" })
          .days
      : 0
    return {
      text: (length ? length + (length === 1 ? " day" : " days") : intervalText(e.end - e.start)) + ".",
      ...info,
    }
  }
  if (detail === "place")
    return {
      text: place ?? "There’s no verified location in the entry.",
      private: true,
      failed: !place,
      ...info,
    }
  const time = detail === "both" || e.allDay ? start : when + " – " + ending
  const line = title + " · " + time
  return {
    text:
      line + (place ? "\n" + place : detail === "both" ? "\nThere’s no verified location in the entry." : ""),
    private: true,
    ...info,
  }
}

export function uniqueOccurrences(events: CalendarItem[]) {
  const seen = new Set<string>()
  return events.filter((e) => {
    // Equal labels across two accounts can be unrelated. Fold only the
    // same provider occurrence with identical relevant facts.
    const id = key(
      e.instance ?? key(e.id, e.account),
      e.start,
      e.end,
      e.zone,
      e.endZone,
      e.place,
      e.title,
      e.confirmed,
      !!e.transparent,
    )
    if (seen.has(id)) return false
    seen.add(id)
    return true
  })
}

type Answer = {
  outcome: Outcome
  selected?: CalendarItem
  shown?: CalendarItem[]
  known?: string[]
  until: number
}
export function calendarAnswer(
  events: CalendarItem[],
  q: Ask,
  now: number,
  zone: string,
  shared: boolean,
  at = now,
): Answer {
  const range = q.period ? windowFor(q, at, zone) : undefined
  const window = agendaRange(q, at, zone)
  const all = uniqueOccurrences(
    events
      .filter(
        (e) =>
          (window ? window.from < window.to && inWindow(e, window) : e.end > now) &&
          (!q.meetings || (!e.allDay && e.kind !== "flight")) &&
          (q.kind === "day" || !q.flight || e.kind === "flight"),
      )
      .sort((a, b) => a.start - b.start || Number(b.confirmed) - Number(a.confirmed)),
  )
  const relevant = all.filter((e) => {
    const ongoing = q.kind === "day" || (q.flight && q.detail === "end")
    if (!ongoing && e.start <= now) return false
    if (!range) return true
    if (q.kind === "day") return e.start < range.to && e.end > range.from && (!q.part || !e.allDay)
    // Flight dates are the dates printed on the itinerary.
    const w = q.flight ? windowFor(q, at, e.zone) : range
    return e.start >= w.from && e.start < w.to
  })
  const confirmed = relevant.filter((e) => e.confirmed)
  const first = confirmed[0]
  const until = Math.min(
    now + minute,
    range && range.to > now ? range.to : Infinity,
    ...relevant
      .slice(0, 32)
      .filter((e) => e.end > now)
      .map((e) => (e.start > now ? e.start : e.end)),
  )
  const none = (text: string): Answer => ({ outcome: { text }, until, shown: [] })
  if (q.kind === "event") {
    if (!first) {
      const noun = q.flight ? "flight" : q.meetings ? "meeting" : "event"
      return none(
        "I don’t see a confirmed " + noun + (range ? " for " + range.label : " in the calendar window") + ".",
      )
    }
    if (confirmed[1]?.start !== first.start) {
      const outcome = calendarDetail(first, q.detail, now, shared)
      const known =
        q.detail === "both"
          ? ["both", "place"]
          : q.detail === "summary" || q.detail === "itinerary"
            ? [q.detail, "place", "end"]
            : [q.detail]
      return { selected: first, known, until, outcome }
    }
  } else if (!relevant.length) {
    if (window)
      return none(
        "I don’t see any " +
          (q.meetings ? "meetings" : "events") +
          " listed for " +
          range!.label +
          (q.view === "earlier" ? " earlier today" : "") +
          ".",
      )
    return none(
      "I don’t see any remaining " +
        (q.meetings ? "meetings" : "events") +
        " on the calendars for " +
        range!.label +
        ".",
    )
  }
  const tied = q.kind === "event"
  const items = tied ? confirmed.filter((e) => e.start === first.start) : relevant
  const shown = items.slice(0, 15)
  const head = tied
    ? "These start at the same time."
    : (window ? "Scheduled · " : "") + range!.label + (q.view === "earlier" ? " · earlier today" : "")
  let through = 0
  const lines = shown.map((e, i) => {
    const title = calendarText(e.title) ?? "Calendar event"
    const start = clockText(e.start, zone, false)
    const nextDay = dateAt(e.start, zone) !== dateAt(e.end, zone)
    const showDate =
      tied || (!!range && (range.to - range.from > day + 2 * 60 * minute || e.start < range.from))
    const interval = e.allDay
      ? "All day"
      : (showDate ? clockText(e.start, zone) : start) + " – " + clockText(e.end, zone, nextDay)
    const overlap = !e.allDay && !e.transparent && e.start < through
    if (!e.allDay && !e.transparent) through = Math.max(through, e.end)
    const tag = [
      e.transparent ? "shows as free" : "",
      !e.confirmed ? "tentative" : "",
      overlap ? "overlaps" : "",
      !e.allDay && e.start <= now && e.end > now ? "in progress" : "",
    ].filter(Boolean)
    return i + 1 + ". " + interval + " · " + title + (tag.length ? " (" + tag.join(", ") + ")" : "")
  })
  const more = items.length - shown.length
  const text = [head, ...lines, ...(more ? [more + " more on the calendar."] : [])].join("\n")
  return { outcome: { text, evidence: shown.map((e) => e.id), private: true }, shown, until }
}

const numbers = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"]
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
  "last",
]
const numbered = new RegExp(
  "(?<!\\S)(?:the )?(?:#|(?:(?:event |meeting |appointment )?number )|(?:event|meeting|appointment) )?(" +
    [...ordinals, ...numbers, "[1-9]", "1[0-5]"].join("|") +
    ")(?: (?:one|event|meeting|appointment))?(?=$| )",
)
export function agendaDetail(text: string) {
  const q = compact(text)
  const match = numbered.exec(q)
  if (!match) return
  const token = match[1]
  const index =
    token === "last"
      ? -1
      : ordinals.includes(token)
        ? ordinals.indexOf(token)
        : numbers.includes(token)
          ? numbers.indexOf(token)
          : Number(token) - 1
  const request = q.slice(0, match.index) + "@" + q.slice(match.index + match[0].length)
  let detail: Detail
  if (/^(?:where(?:'s| is| was) @(?: at)?|where do i go for @)$/.test(request)) detail = "place"
  else if (
    /^(?:when(?:'s| is| was) @|what time (?:is|was) @|(?:when|what time) (?:does|did) @ (?:start|begin))$/.test(
      request,
    )
  )
    detail = "start"
  else if (/^(?:when|what time) (?:does|did) @ (?:end|finish|wrap up)$/.test(request)) detail = "end"
  else if (/^(?:how long (?:is|was) @|how long (?:does|did) @ (?:last|take))$/.test(request))
    detail = "duration"
  else if (/^(?:how (?:much time|long) (?:until|before|till) @)$/.test(request)) detail = "wait"
  else if (
    /^(?:@|(?:what(?:'s| is| about)|tell me(?: more)? about|show me|details (?:for|on)) @)$/.test(request)
  )
    detail = "summary"
  else return
  return { detail, index }
}
export function anotherDay(text: string, meetings = false) {
  const q = compact(text).replace(/^(?:and |what about |how about |what do i have |what have i got )/, "")
  if (pastDate.test(q) && !/^today(?: |$)/.test(q)) {
    const past = calendarHistory("show me my " + (meetings ? "meetings " : "calendar ") + q)
    if (past?.kind === "day") return past
  }
  if (!new RegExp("^(?:" + period + ")(?: (?:morning|afternoon|evening|night))?$").test(q)) return
  const query = calendarQuestion((meetings ? "any meetings " : "what's on my calendar ") + q)
  if (query?.kind === "day") return query
}
