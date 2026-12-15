import { Temporal } from "@js-temporal/polyfill"
import { clockValue, durationMs, durationText } from "../core/spoken-time.ts"
import type { Selected } from "./openings.ts"
import type { Run, Turn } from "../core/types.ts"
import { day, key, minute, sensitive, zoned } from "../core/util.ts"

const weekdays = "monday tuesday wednesday thursday friday saturday sunday".split(" ")
const weekday = weekdays.join("|")
const spans =
  "(?:this|next) (?:weekend|workweek|week)|the next (?:seven|7) days|(?:the )?rest of (?:this|the) week"
const dates =
  "today|tonight|tomorrow|" + spans + "|(?:before |by |next )?(?:" + weekday + ")|\\d{4}-\\d\\d-\\d\\d"
const period = "morning|afternoon|evening"
const datePattern = new RegExp(
  "\\b(?:on |for |during )?(?:(" + dates + ")(?: (" + period + "))?|this (" + period + "))\\b",
  "i",
)
const hour = String.raw`(?:noon|midnight|(?:\d{1,2}(?::[0-5]\d)?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s*(?:[ap]\.?m\.?)?)`
const bound = new RegExp("\\b(after|before) (" + hour + ")(?= |$)", "i")
const interval = new RegExp("\\b(?:between|from) (" + hour + ") (?:and|to|until) (" + hour + ")(?= |$)", "i")
const find =
  /^(?:(?:find|suggest|give|show|look for)(?: me)?|(?:when|where) (?:can|could) i (?:find|fit in|get)|(?:when )?do i have|i need|is there) (.+)$/i
const general =
  /^(?:(?:find|suggest|give|show|look for)(?: me)? (?:some |a |an |two |three )?(?:open |possible |free )?(?:times?|slots?|openings?|windows?) (?:for|to)|when (?:could|can|should) (?:we|i)|when (?:am i|are we) free (?:for|to)|(?:help me )?plan) (.+)$/i
const simple = (s: string) =>
  s
    .trim()
    .replace(/ +/g, " ")
    .replace(/[,?!. ]+$/, "")
    .replace(/,? please$/i, "")
const remove = (s: string, m: RegExpExecArray) =>
  simple(
    s.slice(0, m.index).trim().replace(/,$/, "") +
      " " +
      s
        .slice(m.index + m[0].length)
        .trim()
        .replace(/^, */, ""),
  )
const fail = () => {
  throw Error("Ambiguous window")
}

type Part = "morning" | "afternoon" | "evening"
type Limit = { after?: number; before?: number }
export type SearchTime = Limit & { title: string; dates: string[]; part?: Part; length: number }
type History = { query: SearchTime; target: string; zone: string; expires: number }
type Revision = {
  query: SearchTime
  target: string
  zone: string
  source: string
  revision: number
  receipt: string
  expires: number
}

function onDays(raw: string, at: number, zone: string) {
  const today = zoned(at, zone).toPlainDate(),
    weekday = weekdays.indexOf(raw.replace(/^(?:before|by|next) /, "")) + 1
  const offset = (days: number) => today.add({ days })
  let start = today,
    length = 1
  if (raw.endsWith("rest of this week") || raw.endsWith("rest of the week")) length = 8 - today.dayOfWeek
  else if (raw === "tomorrow") start = offset(1)
  else if (raw === "today" || raw === "tonight") start = today
  else if (raw === "the next seven days" || raw === "the next 7 days") length = 7
  else if (/^(?:this|next) (?:week|workweek|weekend)$/.test(raw)) {
    const first = raw.endsWith("weekend") ? 6 : 1,
      last = raw.endsWith("workweek") ? 5 : 7
    const base = (raw.startsWith("next") ? 7 : 0) - today.dayOfWeek
    const delta = Math.max(0, base + first)
    start = offset(delta)
    length = base + last - delta + 1
  } else if (weekday) {
    const delta = (weekday + 7 - today.dayOfWeek) % 7
    if (raw.startsWith("next ")) start = offset(7 - today.dayOfWeek + weekday)
    else if (raw.startsWith("before ")) length = delta
    else if (raw.startsWith("by ")) length = delta + 1
    else start = offset(delta)
  } else start = Temporal.PlainDate.from(raw)
  if (length < 1 || length > 7) return fail()
  return Array.from({ length }, (_, days) => start.add({ days }).toString())
}

function dateIn(body: string, at: number, zone: string) {
  const m = datePattern.exec(body)
  if (!m) return
  const date = m[1]?.toLowerCase() ?? "today"
  const part = (m[2] ?? m[3])?.toLowerCase() as Part | undefined
  const rest = remove(body, m)
  if (datePattern.test(rest) || (date === "tonight" && part && part !== "evening")) return fail()
  return { rest, dates: onDays(date, at, zone), part: date === "tonight" ? ("evening" as const) : part }
}

function wallMinutes(raw: string, until: boolean, suffix?: string) {
  const value = raw.toLowerCase().replace(/[ .]/g, "")
  if (value === "midnight") return until ? 1440 : 0
  if (value === "noon") return 720
  const explicit = /[ap]m$/.test(value)
  const military = /^(?:0\d|1[3-9]|2[0-3]):[0-5]\d$/.test(value)
  if (!explicit && !military && !suffix) return fail()
  const [h, m] = clockValue(value + (!explicit && !military && suffix ? suffix : ""))
    .split(":")
    .map(Number)
  return h * 60 + m
}
function limits(input: string) {
  const span = interval.exec(input)
  const window: Limit = {}
  let rest = input
  if (span) {
    const suffix = span[2]
      .toLowerCase()
      .replace(/[ .]/g, "")
      .match(/[ap]m$/)?.[0]
    window.after = wallMinutes(span[1], false, suffix)
    window.before = wallMinutes(span[2], true)
    rest = remove(rest, span)
  }
  for (let i = 0; i < 2; i++) {
    const m = bound.exec(rest)
    if (!m) break
    const side = m[1].toLowerCase() as keyof Limit
    if (window[side] !== undefined || span) return fail()
    window[side] = wallMinutes(m[2], side === "before")
    rest = remove(rest, m)
  }
  if (window.after !== undefined && window.before !== undefined && window.after >= window.before)
    return fail()
  return { rest, window }
}

function minutes(raw: string) {
  const cleaned = raw
    .replace(/^(?:an? )?(?:uninterrupted |free |solid |clear |open |spare )/i, "")
    .replace(/^an? (?=\d)/i, "")
    .replace(/^hour$/i, "one hour")
  if (!durationText(cleaned)) return
  const n = durationMs(cleaned) / minute
  if (n < 10 || n > 360 || !Number.isInteger(n)) return fail()
  return n
}
function fromStart(body: string) {
  const words = body.split(" ")
  for (let n = Math.min(12, words.length); n > 0; n--) {
    const length = minutes(words.slice(0, n).join(" "))
    if (length === undefined) continue
    const rest = words
      .slice(n)
      .join(" ")
      .replace(/^(?:of )?(?:uninterrupted |free |quiet |open )?(?:blocks?|slots?|windows?|time)(?: |$)/i, "")
      .replace(/^(?:free|open|available|uninterrupted)(?: |$)/i, "")
    if (rest && !/^(?:to|for) /i.test(rest)) return
    return { length, title: rest.replace(/^(?:to|for) /i, "") || "Focus time" }
  }
}
function validTitle(raw: string) {
  const title = raw.replace(/^(?:go (?:for )?|do |have |fit in |make time for )/i, "").trim()
  if (
    !title ||
    title.length > 100 ||
    sensitive(title) ||
    /[\p{Cc}\p{Cf}]|(?:\b(?:or|if|at|before|after|by|between|until|invite|send|email|book|reserve|recurring|every|instead|except|next|maybe|don't|don’t|cancel|reschedule|move|from|hour|hours|minutes|week|for \d+|there|it|them|that|this|morning|afternoon|evening|today|tomorrow|tonight|actually|unless|not|skip)\b)|https?:|@everyone|@here|<[@#]|[?;"\[\]<>]/iu.test(
      title,
    )
  )
    return fail()
  return title
}

function request(text: string, at: number, zone: string): SearchTime | undefined {
  const q = simple(text).replace(/^(?:(?:can|could|would) you )?(?:please )?/i, "")
  if (!general.test(q) && !find.test(q)) return
  const when = dateIn(q, at, zone)
  if (!when) return
  const { window, rest } = limits(when.rest)
  const start = find.exec(rest),
    match = general.exec(rest)
  const first = start ? fromStart(start[1]) : undefined
  if (!first && !match) return
  const suffix = !first ? /^(.+) for (.+)$/i.exec(match![1]) : undefined
  const n = suffix ? minutes(suffix[2]) : undefined
  const raw = first?.title ?? (suffix && n ? suffix[1] : match![1])
  return {
    title: validTitle(raw),
    length: first?.length ?? n ?? 60,
    dates: when.dates,
    part: when.part,
    ...window,
  }
}

function compile(query: SearchTime, at: number, zone: string) {
  const { dates, length, title, part, after, before } = query
  const hours =
    part === "morning" ? [8, 12] : part === "afternoon" ? [12, 17] : part === "evening" ? [17, 21] : [9, 20]
  const from = after === undefined ? hours[0] * 60 : Math.max(after, part ? hours[0] * 60 : 0)
  const to = before === undefined ? hours[1] * 60 : Math.min(before, part ? hours[1] * 60 : 1440)
  if (from >= to || length < 10 || length > 360 || dates.length > 7) return
  const windows = dates.map((date) => {
    const d = Temporal.PlainDate.from(date)
    const point = (minutes: number) =>
      d.toPlainDateTime().add({ minutes }).toZonedDateTime(zone, { disambiguation: "reject" })
        .epochMilliseconds
    return { start: point(from), end: point(to) }
  })
  if (!windows.length || windows[0].start > at + 180 * day || windows.at(-1)!.end <= at) return
  return { title, windows, length, query }
}

export function openingRequest(text: string, at: number, zone: string, adjusted?: SearchTime) {
  if (text.length > 260 || /[\r\n]/.test(text)) return
  try {
    const input = adjusted ?? request(text, at, zone)
    if (input) return compile(input, at, zone)
  } catch {
    return
  }
}

function refine(input: string, prior: SearchTime, at: number, zone: string): SearchTime | undefined {
  if (input.length > 125 || /[\r\n]/.test(input)) return
  const text = simple(input)
    .toLowerCase()
    .replace(/^(?:actually,? |please |okay,? |ok,? )/, "")
    .replace(
      /^(?:how about|what about|anything|any|look|try|show me|make (?:it|that)|could we do|can we do) /,
      "",
    )
    .replace(/(?: instead|\*+)$/, "")
  const length = minutes(text.replace(/^for /, ""))
  if (length) return { ...prior, length }
  const exclude = new RegExp("^(?:skip|not|except) (" + weekday + ")$").exec(text)
  if (exclude) {
    const remaining = prior.dates.filter(
      (d) => Temporal.PlainDate.from(d).dayOfWeek !== weekdays.indexOf(exclude[1]) + 1,
    )
    if (remaining.length && remaining.length !== prior.dates.length) return { ...prior, dates: remaining }
    return
  }
  const date = dateIn(text, at, zone)
  const { rest, window } = limits(date?.rest ?? text)
  const part = /^(?:(?:in )?the |that )?(morning|afternoon|evening)$/.exec(rest)?.[1] as Part | undefined
  if ((rest && !part) || (!date && !part && window.after === undefined && window.before === undefined)) return
  const timeOfDay = part ?? date?.part
  return {
    ...prior,
    dates: date?.dates ?? prior.dates,
    part: timeOfDay ?? prior.part,
    ...(timeOfDay ? { after: undefined, before: undefined } : {}),
    ...window,
  }
}

// A refinement is a new read. It cannot edit a running build, grant an
// event or quietly reuse a question from a different room or installation.
export function revisedWindow(
  previous: Run,
  source: Turn | undefined,
  turn: Turn,
  now: number,
  zone: string,
): Revision | undefined {
  const history = previous.payload?.openingSearch as History | undefined
  if (
    !history ||
    history.zone !== zone ||
    history.expires <= now ||
    !source ||
    previous.state !== "done" ||
    !previous.proof ||
    previous.outcome?.failed ||
    !turn.direct ||
    turn.audience !== "owner" ||
    turn.media.length ||
    turn.actor !== source.actor ||
    turn.source !== source.source ||
    turn.room !== source.room ||
    turn.device !== source.device ||
    turn.at < previous.updated ||
    turn.at > now + minute ||
    source.thread !== turn.thread ||
    source.venue !== turn.venue ||
    (turn.reply && (turn.reply.venue !== source.venue || turn.reply.thread !== source.thread))
  )
    return
  try {
    const query = refine(turn.text, history.query, turn.at, zone)
    if (!query || !compile(query, turn.at, zone)) return
    return {
      ...history,
      query,
      source: previous.id,
      revision: previous.revision,
      receipt: key(previous.proof, previous.outcome?.text),
    }
  } catch {
    return
  }
}
export function previousWindow(
  run: Run,
  read: (id: string) => Run | undefined,
  now: number,
  target: string,
  zone: string,
) {
  const edit = run.payload?.openingRefinement as Revision | undefined
  if (!edit) return
  const old = read(edit.source)
  if (
    !old ||
    old.state !== "done" ||
    old.session !== run.session ||
    old.focus !== run.focus ||
    old.revision !== edit.revision ||
    !old.proof ||
    edit.receipt !== key(old.proof, old.outcome?.text) ||
    edit.zone !== zone ||
    edit.target !== target ||
    edit.expires <= now ||
    old.payload?.retired
  )
    return
  return edit.query
}

// Only a privately chosen free block belongs to the owner's editable plan.
// A ticketed event, venue, report item or negotiated time has other terms.
export function flexibleBlock(pick: Selected, source: Run | undefined, target: string, zone: string) {
  const history = source?.payload?.openingSearch as History | undefined
  return (
    !!source &&
    source.id === pick.source &&
    source.revision === pick.revision &&
    source.proof &&
    source.state === "done" &&
    !source.payload?.retired &&
    history?.target === target &&
    history.zone === zone &&
    !pick.report &&
    !pick.offer &&
    !pick.listing &&
    !pick.dispatch &&
    !pick.arrival &&
    !pick.choice.place &&
    pick.choice.title === history.query.title &&
    pick.choice.end - pick.choice.start === history.query.length * minute
  )
}
