import { z } from "zod"
import { Temporal } from "@js-temporal/polyfill"
import { day, instant, minute, offsetDate, requireThat, zoned } from "../core/util.ts"

// Recurring schedules for the job host (spec/06 OP1, OP3). Times are local
// wall-clock times in an IANA zone and execute as UTC instants. A wall time
// that falls in a spring-forward gap runs at the shifted instant, once. A wall
// time repeated by a fall-back fold runs on its earlier occurrence only. Two
// local times that land on the same instant run once.
export const schedule = z.discriminatedUnion("kind", [
  // Five-field cron: minute hour day-of-month month day-of-week (0 or 7 is Sunday).
  z.object({ kind: z.literal("cron"), expr: z.string().min(9).max(120) }).strict(),
  // A fixed interval from the Unix epoch, independent of the zone and of DST.
  z
    .object({
      kind: z.literal("every"),
      minutes: z
        .int()
        .min(1)
        .max(7 * 24 * 60),
    })
    .strict(),
  // One local wall time, then never again.
  z
    .object({
      kind: z.literal("once"),
      at: z.string().regex(/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d$/),
    })
    .strict(),
])
export type Schedule = z.output<typeof schedule>

type Field = { any: boolean; values: number[] }
export type Cron = { minute: Field; hour: Field; dom: Field; month: Field; dow: Field }
const ranges: [number, number][] = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
]
function field(text: string, [lo, hi]: [number, number], dow = false): Field {
  const set = new Set<number>()
  for (const part of text.split(",")) {
    const m = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(part)
    requireThat(m, "bad-input", "Unsupported cron field " + text)
    const step = m[3] === undefined ? 1 : Number(m[3])
    const from = m[1] === "*" ? lo : Number(m[1])
    // "a/n" means from a to the end of the range, as in Vixie cron.
    const to = m[2] !== undefined ? Number(m[2]) : m[1] === "*" || m[3] !== undefined ? hi : from
    requireThat(step >= 1 && from >= lo && to <= hi && from <= to, "bad-input", "Cron value out of range")
    for (let v = from; v <= to; v += step) set.add(dow && v === 7 ? 0 : v)
  }
  return { any: text === "*", values: [...set].sort((a, b) => a - b) }
}
export function parseCron(expr: string): Cron {
  const parts = expr.trim().split(/\s+/)
  requireThat(parts.length === 5, "bad-input", "Cron needs five fields")
  const [minute, hour, dom, month, dow] = parts.map((p, i) => field(p, ranges[i], i === 4))
  return { minute, hour, dom, month, dow }
}
function dayMatches(c: Cron, date: Temporal.PlainDate) {
  if (!c.month.values.includes(date.month)) return false
  const dom = c.dom.values.includes(date.day),
    dow = c.dow.values.includes(date.dayOfWeek % 7)
  // Standard cron: when both day fields are restricted, either one matches.
  if (c.dom.any && c.dow.any) return true
  if (c.dom.any) return dow
  if (c.dow.any) return dom
  return dom || dow
}
const pad = (n: number) => String(n).padStart(2, "0")

// Occurrences in (after, until], ascending. Iterates local days, so the cost
// is bounded by the window rather than by the epoch.
export function* occurrences(s: Schedule, zone: string, after: number, until: number): Generator<number> {
  if (until <= after) return
  if (s.kind === "every") {
    const step = s.minutes * minute
    for (let t = Math.floor(after / step) * step + step; t <= until; t += step) yield t
    return
  }
  if (s.kind === "once") {
    const [date, time] = s.at.split("T")
    const t = instant(date, time, zone)
    if (t > after && t <= until) yield t
    return
  }
  const c = parseCron(s.expr)
  // A day before the window covers a gap or fold that shifts a time across midnight.
  let date = offsetDate(zoned(after, zone).toPlainDate().toString(), -1)
  const last = offsetDate(zoned(until, zone).toPlainDate().toString(), 1)
  let previous = after
  while (date <= last) {
    const plain = Temporal.PlainDate.from(date)
    if (dayMatches(c, plain)) {
      // A gap can move an earlier wall time past a later one, so sort the day.
      const times: number[] = []
      for (const h of c.hour.values)
        for (const m of c.minute.values) times.push(instant(date, pad(h) + ":" + pad(m), zone))
      for (const t of times.sort((a, b) => a - b))
        if (t > previous && t <= until) {
          previous = t
          yield t
        }
    }
    date = offsetDate(date, 1)
  }
}
export function next(s: Schedule, zone: string, after: number, horizon = 400 * day) {
  // Search in widening windows so frequent schedules stay cheap.
  for (let span = day; span <= horizon * 2; span *= 8) {
    const first = occurrences(s, zone, after, after + Math.min(span, horizon)).next()
    if (!first.done) return first.value
    if (span >= horizon) break
  }
  return undefined
}
export function latest(s: Schedule, zone: string, after: number, until: number) {
  let found: number | undefined,
    count = 0
  for (const t of occurrences(s, zone, after, until)) {
    found = t
    count++
  }
  return { at: found, count }
}
// The nominal spacing between runs, for freshness and lateness defaults.
export function cadence(s: Schedule, zone: string, from: number) {
  if (s.kind === "every") return s.minutes * minute
  if (s.kind === "once") return 365 * day
  // The widest of the next few gaps, so an uneven schedule is not called late early.
  let widest = 0,
    a = next(s, zone, from)
  for (let i = 0; i < 8 && a !== undefined; i++) {
    const b = next(s, zone, a)
    if (b === undefined) break
    widest = Math.max(widest, b - a)
    a = b
  }
  return widest || 365 * day
}
export const describe = (s: Schedule) =>
  s.kind === "cron" ? s.expr : s.kind === "every" ? "every " + s.minutes + "m" : "once at " + s.at
