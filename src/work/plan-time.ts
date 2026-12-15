import { durationText, durationMs } from "../core/spoken-time.ts"
import { Temporal } from "@js-temporal/polyfill"
import { day, minute, requireThat, sensitive, zoned } from "../core/util.ts"
import type { Plan } from "./plans.ts"
const command =
  /^(?:(?:can|could|would) you )?(?:please )?(?:(?:add|put) (?:.{1,180} )?(?:on|to) (?:my |the |your )?calendar\b|(?:schedule|calendar|confirmed plan|\/plan)(?:\b|:))/i
const start =
  /^(?:(?:can|could|would) you )?(?:please )?(?:add|put|schedule|calendar|confirmed plan|\/plan):?\s+(?:to (?:my |the )?calendar:\s*)?/i
export const appointmentDay =
  "(?:today|tomorrow|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\\d{4}-\\d\\d-\\d\\d)"
const date = appointmentDay
const time = "(?:\\d{1,2}(?::\\d\\d)?(?:\\s*[ap]\\.?m\\.?)?|noon|midnight)"
const span = new RegExp(
  "^(.{1,160}?)\\s+(?:on |for )?(" +
    date +
    "),?\\s+(?:from |at )?(" +
    time +
    ")(?:\\s*(?:to|until|through|[-–—])\\s*(" +
    time +
    ")|\\s+for\\s+(\\d{1,3})\\s*(min(?:ute)?s?|hr?s?|hours?))$",
  "i",
)
const weekdays = "monday tuesday wednesday thursday friday saturday sunday".split(" ")
function clock(source: string, implicit?: string) {
  const input = source.replace(/[. ]/g, "").toLowerCase()
  if (input === "noon") return "12:00"
  if (input === "midnight") return "00:00"
  const m = /^(\d{1,2})(?::([0-5]\d))?([ap]m)?$/.exec(input)
  requireThat(m)
  const hour = Number(m[1]),
    suffix = m[3] ?? (!m[2] ? implicit : undefined)
  if (suffix) requireThat(hour >= 1 && hour <= 12)
  else requireThat(hour <= 23 && m[2] !== undefined && (hour === 0 || hour > 12 || m[1].startsWith("0")))
  const h = suffix ? (hour % 12) + (suffix === "pm" ? 12 : 0) : hour
  return String(h).padStart(2, "0") + ":" + (m[2] ?? "00")
}
export function calendarSource(text: string) {
  if (!command.test(text) || !start.test(text) || text.length > 360 || /[\p{Cc}\p{Cf}]/u.test(text)) return
  const input = /^(?:can|could|would) you /i.test(text) ? text.replace(/\?$/, "") : text
  return input
    .replace(start, "")
    .replace(/[.!]+$/, "")
    .replace(/\s+(?:to|on) (?:my |the |your )?calendar\b/i, "")
    .trim()
}
export function validTitle(title: string) {
  if (
    !title.trim() ||
    title.length > 160 ||
    sensitive(title) ||
    /[\p{Cc}]|https?:|^\[|^["“>]|(?:\b(?:maybe|tentative|possibly|if|don['’]?t|cancel|invite|every|weekly|recurring|book a|send|email|call me|pending|change|instead|not|unsure|or|except|unconfirmed|next|reschedule|move|unsubscribe|delete|when|before|after|unless|remind|timer|pay|buy|cancelled|perhaps|hypothetical)\b)|\?/iu.test(
      title,
    )
  )
    return false
  return !/^(?:it|that|this|one|that one|this one|(?:my |the )?(?:first|second|third|next|last|\d+)(?: (?:one|slot|option|time))?)$/i.test(
    title.trim(),
  )
}
export function localDate(when: string, at: number, zone: string) {
  const local = zoned(at, zone),
    d = when.toLowerCase()
  const weekday = weekdays.indexOf(d) + 1
  const base = local.toPlainDate()
  return weekday
    ? base.add({ days: (weekday - local.dayOfWeek + 7) % 7 })
    : d === "tomorrow"
      ? base.add({ days: 1 })
      : ["today", "tonight"].includes(d)
        ? base
        : Temporal.PlainDate.from(d)
}
export function planTime(text: string, at: number, zone: string): Plan | undefined {
  const rest = calendarSource(text)
  if (!rest) return
  const m = span.exec(rest)
  if (!m) return
  const [_, title, when, begin, until, amount, unit] = m
  if (!validTitle(title)) return
  try {
    const d = when.toLowerCase(),
      target = localDate(d, at, zone)
    const instant = (time: string) =>
      target
        .toPlainDateTime(Temporal.PlainTime.from(time))
        .toZonedDateTime(zone, { disambiguation: "reject" }).epochMilliseconds
    const suffix = until
      ?.toLowerCase()
      .replace(/[ .]/g, "")
      .match(/([ap]m)$/)?.[1]
    const startAt = instant(clock(begin, suffix))
    const endAt = until
      ? instant(clock(until))
      : startAt + Number(amount) * minute * (unit.toLowerCase().startsWith("h") ? 60 : 1)
    if (startAt <= at || startAt > at + 366 * day || endAt <= startAt || endAt - startAt > 16 * 60 * minute)
      return
    if (d === "tonight" && zoned(startAt, zone).hour < 15) return
    if (!/[ap]\.?m/i.test(begin) && !begin.includes(":") && until && endAt - startAt > 6 * 60 * minute) return
    return { title: title.trim(), start: startAt, end: endAt }
  } catch {
    return
  }
}

export { command as calendarCommand }

const moveCue =
  /^(?:actually\b|i meant\b|sorry,? i meant\b|make (?:that|it)\b|(?:reschedule|move|change|shift) (?:it|that|that event|that one|that appointment)\b|.*(?:\*+| instead[.!]?)$)/i
const direction =
  /^(?:(?:actually|sorry,? i meant|i meant)[, ]+)?(?:(?:make (?:that|it)|(?:move|shift|reschedule|change) (?:it|that (?:event|appointment|one)|that)) (?:to |for )?)?/i
const when = new RegExp(
  "^(?:(?:on |for )?(" +
    date +
    ")\\b,?\\s*)?(?:(?:at |from )?(" +
    time +
    ")(?:\\s*(?:to|until|through|[-–—])\\s*(" +
    time +
    "))?)?$",
  "i",
)

function moveParts(s: string) {
  const text = s.trim()
  if (text.length > 160 || /[\r\n]/.test(text) || !moveCue.test(text)) return
  const change = text
    .replace(direction, "")
    .replace(/\**[.!\s]*$/, "")
    .replace(/ instead$/i, "")
    .trim()
  const m = when.exec(change)
  if (m && (m[1] || m[2])) return { date: m[1], time: m[2], to: m[3] }
}
export type MissingTime = { date?: string; time: string }
export function timeQuestion(text: string): MissingTime | undefined {
  const part = moveParts(text)
  if (!part?.time || part.to || !/^(?:[1-9]|1[012])(?::[0-5]\d)?$/.test(part.time)) return
  return { date: part.date, time: part.time }
}
export function timeReply(text: string, pending: MissingTime) {
  const q = /^(?:(\d{1,2}(?::[0-5]\d)?)\s*)?([ap])\.?m\.?[!.]*$/i.exec(text.trim())
  if (!q || (q[1] && q[1] !== pending.time)) return
  return "Make it " + (pending.date ? pending.date + " at " : "") + pending.time + " " + q[2] + "m"
}
export type MoveContext = { source: string; at: number; question?: MissingTime; proposedDate?: string }
function relativeChange(text: string) {
  if (text.length > 130 || /[\r\n]/.test(text)) return
  const q = text
    .trim()
    .toLowerCase()
    .replace(/[.!]+$/, "")
    .replace(/^(?:(?:can|could|would) you )?(?:please )?/, "")
  const shift =
    /^(?:(?:actually|i meant)[, ]+)?(?:move|shift|make|push) (?:it|that|that event|the appointment) (.+?) (earlier|later)$/.exec(
      q,
    )
  const delay = /^(?:push (?:it|that|that event) back|delay (?:it|that|that event)) (?:by )?(.+)$/.exec(q)
  const change = /^(extend|shorten) (?:it|that|that event|the appointment) by (.+)$/.exec(q)
  const total =
    /^(?:actually[, ]+|i meant |make (?:it|that|that event) (?:last |for )?)(.+?)(?: long| instead)?$/.exec(q)
  const span = shift?.[1] ?? delay?.[1] ?? change?.[2] ?? total?.[1]
  if (!span || !durationText(span)) return
  try {
    const amount = durationMs(span)
    if (amount % minute || amount > 16 * 60 * minute) return
    if (shift || delay) return { shift: shift?.[2] === "earlier" ? -amount : amount }
    if (change) return { adjust: change[1] === "shorten" ? -amount : amount }
    return { length: amount }
  } catch {
    return
  }
}
// A specific request to remove a calendar entry has its own authority.
// General cancellations, quoted instructions and edits cannot imply this.
export function calendarRemoval(raw: string) {
  if (raw.length > 180 || /[\p{Cc}\p{Cf}]/u.test(raw)) return false
  const text = raw
    .toLowerCase()
    .trim()
    .replace(/^(?:actually|on second thought|i changed my mind)[,.]? +/, "")
  if (text.includes("?") && !/^(?:can|could|would) you /.test(text)) return false
  const command = text
    .replace(/^(?:can|could|would) you /, "")
    .replace(/^please /, "")
    .replace(/[.?!]$/, "")
    .replace(/,? please$/, "")
  return /^(?:take (?:it|that|this|that one|that event|that block|that appointment) (?:off|off of) (?:my|the|your) calendar|(?:delete|remove|cancel) (?:it|that|this|that one|that event|that block|that appointment) (?:from|on) (?:my|the|your) calendar|(?:delete|remove|cancel|undo) (?:that|this|the last) calendar (?:entry|event|block))$/.test(
    command,
  )
}
export const calendarCorrection = (text: string, pending?: MissingTime) =>
  !!moveParts(text) || !!relativeChange(text) || (!!pending && !!timeReply(text, pending))

// Changing only the day preserves the original local wall time. Changing
// only the start preserves duration. Ambiguous wall times require a new turn.
export function changedPlan(
  previous: Plan,
  text: string,
  at: number,
  zone: string,
  edited: boolean,
  proposedDate?: string,
): Plan | undefined {
  if (edited) {
    const next = planTime(text, at, zone)
    if (next?.title === previous.title && next.place === previous.place) return next
    return
  }
  const relative = relativeChange(text)
  if (relative) {
    const start = previous.start + (relative.shift ?? 0)
    const elapsed = relative.length ?? previous.end - previous.start + (relative.adjust ?? 0)
    const end = start + elapsed
    if (start <= at || elapsed <= 0 || elapsed > 16 * 60 * minute || !Number.isSafeInteger(end)) return
    try {
      for (const when of [start, end]) {
        const local = zoned(when, zone)
        if (
          local.toPlainDateTime().toZonedDateTime(zone, { disambiguation: "reject" }).epochMilliseconds !==
          when
        )
          return
      }
    } catch {
      return
    }
    return { ...previous, start, end }
  }
  const m = moveParts(text)
  if (!m) return
  const original = zoned(previous.start, zone),
    length = (previous.end - previous.start) / minute
  if (!Number.isInteger(length) || length < 1 || length > 960) return
  const date = m.date ?? proposedDate ?? original.toPlainDate().toString()
  // For a time copied from the source use an unambiguous local representation.
  const local =
    m.time ??
    String(original.hour % 12 || 12) +
      ":" +
      String(original.minute).padStart(2, "0") +
      (original.hour < 12 ? " am" : " pm")
  const range = m.to ? "from " + local + " to " + m.to : "at " + local + " for " + length + " minutes"
  const plan = planTime("Schedule Appointment " + date + " " + range, at, zone)
  if (plan) return { ...plan, title: previous.title, place: previous.place }
}
