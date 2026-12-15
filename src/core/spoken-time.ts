import { day, hour, minute, requireThat } from "./util.ts"

const small =
  "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(
    " ",
  )
const tens = ["twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"]
const count =
  "(?:\\d{1,8}|" +
  small.join("|") +
  "|(?:" +
  tens.join("|") +
  ")(?:[ -](?:" +
  small.slice(1, 10).join("|") +
  "))?)"
const unit = "(?:days?|hours?|hrs?|minutes?|mins?|seconds?|secs?|[hms])"
const part = "(?:" + count + "|an?)[ -]?" + unit
const delay =
  "(?:half (?:an? )?hour|(?:a )?quarter (?:of )?an? hour|(?:an?|one) hour and a half|" +
  part +
  "(?: (?:and )?" +
  part +
  "){0,2})"
const clock =
  "(?:noon|midnight|(?:\\d{1,2}(?::\\d\\d)?|" +
  small
    .slice(1, 13)
    .map((w) => w + "(?: (?:oh )?" + count + ")?")
    .join("|") +
  ")\\s*(?:[ap]\\.?m\\.?)?)"
const date =
  "(?:tonight|(?:today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday)(?: (?:morning|afternoon|evening))?)"
const time =
  "(?:(?:on |for )?(?<early>" +
  date +
  ") )?(?:at |for )?(?<time>" +
  clock +
  ")(?: (?:on )?(?<late>" +
  date +
  "))?"
const prefix = "^(?:(?:please |(?:can|could|would) you (?:please )?))?"
const wake = "(?:(?:set (?:me )?(?:a |an |my |the )?)?(?:gentle )?alarm|wake me(?: up)?)"
const patterns = [
  new RegExp(prefix + "(?<timer>(?:set (?:me )?(?:a |the )?)?(?<length>" + delay + ") timer)$", "id"),
  new RegExp(
    prefix +
      "(?<timer>(?:set (?:me )?(?:a |the )?)?timer) (?:for |in )?(?<length>" +
      delay +
      ")(?: to (?<note>.+))?$",
    "id",
  ),
  new RegExp(prefix + "(?<alarm>" + wake + ") in (?<length>" + delay + ")$", "id"),
  new RegExp(prefix + "(?<remind>remind me) (?:in |for )(?<length>" + delay + ")(?: to (?<note>.+))?$", "id"),
  new RegExp(prefix + "(?<remind>remind me) to (?<note>.+?) in (?<length>" + delay + ")$", "id"),
  new RegExp(
    prefix + "(?:(?<alarm>" + wake + ")|(?<remind>remind me)) " + time + "(?: to (?<note>.+))?$",
    "id",
  ),
  new RegExp(
    prefix +
      "(?<remind>remind me) to (?<note>.+?) (?=(?:at |(?<!\\bfor )(?:on )?" +
      date +
      " ))" +
      time +
      "$",
    "id",
  ),
]

type Span = { start: number; end: number; value: string }
type Parts = {
  kind: "timer" | "reminder" | "alarm"
  note?: string
  length?: Span
  clock?: Span
  date?: Span
  gentle: boolean
}

export function timing(text: string): Parts | undefined {
  if (
    text.length > 1200 ||
    !/(?:\btimer|\balarm|\bwake me|\bremind me)\b/i.test(text) ||
    /[\n\r]/u.test(text)
  )
    return
  const start = text.length - text.trimStart().length
  const clean = text
    .trim()
    .replace(/[.!?]+$/, "")
    .replace(/,? please$/i, "")
  for (const re of patterns) {
    const m = re.exec(clean)
    if (!m) continue
    const group = m.groups!
    const span = (name: string) => {
      const pos = m.indices!.groups?.[name]
      if (pos) return { start: start + pos[0], end: start + pos[1], value: group[name].trim() }
    }
    if (group.early && group.late) return
    const note = group.note?.trim()
    const kind = group.alarm ? "alarm" : note || (group.remind && !group.length) ? "reminder" : "timer"
    return {
      kind,
      note,
      gentle: !!group.alarm && /\bgentle\b/i.test(group.alarm),
      length: span("length"),
      clock: span("time"),
      date: span("early") ?? span("late"),
    }
  }
}

function numberOf(token: string) {
  if (/^\d+$/.test(token)) return Number(token)
  if (token === "an" || token === "a") return 1
  const [first, extra] = token.split(/[ -]/)
  const n = small.indexOf(first)
  if (n >= 0) return n
  requireThat(tens.includes(first) && (!extra || small.includes(extra)))
  return (tens.indexOf(first) + 2) * 10 + (extra ? small.indexOf(extra) : 0)
}
const integer = new RegExp("^" + count + "$", "i")
export function spokenInteger(text: string) {
  const s = text.toLowerCase().trim()
  if (integer.test(s)) return numberOf(s)
}
const expression = new RegExp("^" + delay + "$", "i")
const relative = new RegExp("(" + count + "|an?)[ -]?(" + unit + ")", "gi")
export function durationText(text: string) {
  return expression.test(text.trim())
}
export function durationMs(text: string) {
  const source = text.toLowerCase().trim()
  requireThat(durationText(source))
  if (source.startsWith("half")) return 30 * minute
  if (source.includes("quarter")) return 15 * minute
  if (source.endsWith("and a half")) return 90 * minute
  let total = 0,
    lastSize = Infinity
  for (const m of source.matchAll(relative)) {
    const size = ({ d: day, h: hour, m: minute, s: 1000 } as Record<string, number>)[m[2][0]]
    requireThat(size < lastSize)
    total += numberOf(m[1]) * size
    lastSize = size
  }
  requireThat(total > 0 && total < 366 * day && Number.isSafeInteger(total))
  return total
}
export function clockValue(source: string, tonight = false) {
  const text = source.toLowerCase().trim().replaceAll(".", "")
  if (text === "noon") return "12:00"
  if (text === "midnight") return "00:00"
  const suffix = text.match(/[ap]m$/)?.[0]
  const hms = text.replace(/\s*[ap]m$/, "").trim()
  const [first, second] = /^\d/.test(hms) ? hms.split(":") : hms.replace(" oh ", " ").split(/ (.*)/s)
  let h = numberOf(first)
  const minutes = second ? numberOf(second) : 0
  requireThat(h <= 23 && (!suffix || (h >= 1 && h <= 12)) && minutes < 60 && minutes >= 0)
  if (suffix) h = (h % 12) + (suffix === "pm" ? 12 : 0)
  if (tonight && h > 0 && h < 12 && !suffix) h += 12
  requireThat(!tonight || h >= 12)
  return String(h).padStart(2, "0") + ":" + String(minutes).padStart(2, "0")
}

const dayOnly = new RegExp("^" + date + "$", "i")
const datedClock = new RegExp("^" + time + "$", "i")
function calendarPart(text: string) {
  if (dayOnly.test(text)) return { date: text }
  const fields = datedClock.exec(text)?.groups
  if (!fields || (fields.early && fields.late)) return
  return { date: fields.early ?? fields.late, clock: fields.time }
}
export function calendarDetail(text: string) {
  return !!calendarPart(text)
}

// Match the schedule itself, never a time or quantity embedded in the
// reminder body. Preserve the user's meridiem unless a new one is supplied.
export function amendTiming(original: string, change: string) {
  const parts = timing(original)
  if (!parts) return
  const replacement = change
    .replace(/^(?:make it|move it to|do|at|for|on|use|in)\s+/i, "")
    .replace(/\s+instead[.!?]*$|[.!?]+$/i, "")
    .trim()
  const swap = (span: Span, text: string) => original.slice(0, span.start) + text + original.slice(span.end)
  if (parts.length && durationText(replacement)) return swap(parts.length, replacement)
  const next = calendarPart(replacement)
  if (
    parts.kind === "reminder" &&
    parts.note &&
    ((parts.clock && durationText(replacement)) || (parts.length && next?.clock))
  ) {
    const candidate = "Remind me " + (parts.clock ? "in " : "") + replacement + " to " + parts.note
    if (timing(candidate)?.note === parts.note) return candidate
  }
  if (!next || !parts.clock) return
  const period = next.date?.match(/\b(morning|afternoon|evening|tonight)$/i)?.[1]
  const suffix = /\s*[ap]\.?m\.?$/i
  const originalClock = parts.clock.value
  const prior = originalClock.match(suffix)?.[0]
  let value = next.clock ?? (period ? originalClock.replace(suffix, "") : originalClock)
  const first = /^\d/.test(value) ? Number(value.split(":")[0]) : 1
  if (
    !period &&
    prior &&
    first >= 1 &&
    first <= 12 &&
    !suffix.test(value) &&
    !/^(?:noon|midnight)$/i.test(value)
  )
    value += prior
  const edits: [Span, string][] = [[parts.clock, value + (!parts.date && next.date ? " " + next.date : "")]]
  if (parts.date && next.date) edits.push([parts.date, next.date])
  let result = original
  for (const [span, text] of edits.sort(([a], [b]) => b.start - a.start)) {
    result = result.slice(0, span.start) + text + result.slice(span.end)
  }
  const check = timing(result)
  if (check && check.note === parts.note && check.kind === parts.kind) return result
}
