import { clockValue, durationMs, durationText } from "../core/spoken-time.ts"
import type { Run, Turn } from "../core/types.ts"
import { key, minute, zoned } from "../core/util.ts"
import { appointmentDay, calendarSource, localDate, planTime, validTitle } from "./plan-time.ts"
import type { Plan } from "./plans.ts"

type Draft = {
  title: string
  date?: string
  tonight?: boolean
  start?: string
  end?: string
  minutes?: number
  expires: number
  zone: string
  target: string
}
export type Question = { draft: Draft; digest: string }
export type Response = { draft: Draft; cancel?: boolean; interrupted?: boolean }
const date = new RegExp("\\b(" + appointmentDay + ")\\b", "i")
const firstDay = new RegExp("^(.{1,160}?) (?:on |for )?(" + appointmentDay + ")(?:,? (.+))?$", "i")
const answerDay = new RegExp("^(?:on |for )?(" + appointmentDay + ")(?:,? (.+))?$", "i")
const clockMatch =
  /^(?:noon|midnight|(?:\d{1,2}(?::[0-5]\d)?|(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)(?: (?:fifteen|thirty|forty[- ]five))?)\s*(?:[ap]\.?m\.?)?)$/i
const vague = (s?: string) => !!s && /^(?:[1-9]|1[0-2])(?::[0-5]\d)?$/.test(s)
const clean = (text: string) =>
  text
    .trim()
    .replace(/[.!]+$/, "")
    .replace(/\s+/g, " ")
function clock(value: string) {
  if (!clockMatch.test(value)) return
  const time = clockValue(value)
  if (
    /^(?:noon|midnight)$|[ap]\.?m\.?$/i.test(value) ||
    /^0\d:/.test(value) ||
    Number(time.slice(0, 2)) > 12
  ) {
    const h = Number(time.slice(0, 2)),
      m = time.slice(3)
    return (h % 12 || 12) + (m === "00" ? "" : ":" + m) + (h < 12 ? " am" : " pm")
  }
  return String(Number(time.slice(0, 2))) + (time.endsWith(":00") ? "" : time.slice(2))
}
function length(value: string) {
  if (!durationText(value)) return
  const minutes = durationMs(value) / minute
  if (Number.isInteger(minutes) && minutes > 0 && minutes <= 960) return minutes
}
function timeChange(original: Draft, value: string): Draft | undefined {
  const d = { ...original }
  const duration = length(value.replace(/^for /i, ""))
  if (duration) {
    d.minutes = duration
    delete d.end
    return d
  }
  const until = /^(?:until|to|through|ends? at) (.+)$/i.exec(value)
  if (until && d.start) {
    d.end = clock(until[1])
    delete d.minutes
    if (d.end) return d
    return
  }
  const [range, span, extra] = value.replace(/^(?:at|from|for) /i, "").split(/ for /i)
  if (extra !== undefined) return
  const suffix = /^([ap])\.?m\.?$/i.exec(range)
  if (suffix && d.start) {
    if (vague(d.end)) d.end += " " + suffix[1].toLowerCase() + "m"
    else if (vague(d.start)) d.start += " " + suffix[1].toLowerCase() + "m"
    else return
  } else {
    const [begin, end, more] = range.split(/ (?:to|until|through) | *[-–—] */i)
    if (more !== undefined || (end !== undefined && span !== undefined)) return
    d.start = clock(begin)
    if (!d.start) return
    if (end !== undefined) {
      d.end = clock(end)
      if (!d.end) return
      delete d.minutes
    }
  }
  if (span !== undefined) {
    if (d.end) return
    d.minutes = length(span)
    if (!d.minutes) return
  }
  return d
}
function dated(d: Draft, when: string, at: number) {
  const date = localDate(when, at, d.zone)
  const today = zoned(at, d.zone).toPlainDate()
  const days = today.until(date).days
  return days >= 0 && days <= 366
    ? { ...d, date: date.toString(), tonight: /^tonight$/i.test(when) }
    : undefined
}
// Incomplete plans cannot authorize a default start, duration or meridiem.
// Resolve a relative date once, when its owner says it.
export function beginAppointment(text: string, at: number, zone: string, target: string): Draft | undefined {
  const rest = calendarSource(text)
  if (!rest || /^confirmed plan\b/i.test(text)) return
  const m = firstDay.exec(rest)
  const partial = m ? undefined : /^(.{1,160}?) (?:at|from) (.+)$/i.exec(rest)
  const title = (m?.[1] ?? partial?.[1])?.trim()
  if (
    !title ||
    !validTitle(title) ||
    date.test(title) ||
    /\b(?:yesterday|tonight|ago|already|also|and then|then|rather than|instead|someone said|she said|he said|they said|the message|according to)\b/i.test(
      title,
    )
  )
    return
  try {
    const d: Draft = { title, expires: at + 10 * minute, zone, target }
    if (!m) return timeChange(d, partial![2])
    const withDate = dated(d, m[2], at)
    if (withDate) return m[3] ? timeChange(withDate, m[3]) : withDate
  } catch {
    return
  }
}
export function completeAppointment(d: Draft, at: number): { question?: string; plan?: Plan } {
  if (!d.date) return { question: "Which day should I put " + d.title + " on the calendar?" }
  const date = localDate(d.date, at, d.zone).toLocaleString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
  })
  const item = d.title + " on " + date
  if (!d.start)
    return { question: "What time should " + item + " start" + (d.minutes ? "?" : ", and for how long?") }
  if (vague(d.end)) {
    const start = vague(d.start) ? d.start + " to " : ""
    return { question: start + d.end + " AM or " + start + d.end + " PM for " + item + "?" }
  }
  if (vague(d.start) && (!d.end || d.start.includes(":") || /12 pm|12 am/.test(d.end)))
    return { question: d.start + " AM or " + d.start + " PM for " + item + "?" }
  if (!d.minutes && !d.end)
    return { question: "How long should I block for " + item + " at " + d.start + "?" }
  const span = d.end ? " to " + d.end : " for " + d.minutes + " minutes"
  const plan = planTime("Schedule " + d.title + " " + d.date + " at " + d.start + span, at, d.zone)
  if (plan && (!d.tonight || zoned(plan.start, d.zone).hour >= 15)) return { plan }
  return {}
}
// A second owner turn can supersede the plan while its first remote read
// or login is pending. This is not authority to edit an existing event.
export function pendingWrite(plan: Plan, target: string, zone: string, expires: number): Draft {
  const stamp = zoned(plan.start, zone)
  return {
    title: plan.title,
    date: stamp.toPlainDate().toString(),
    start:
      String(stamp.hour % 12 || 12) +
      ":" +
      String(stamp.minute).padStart(2, "0") +
      (stamp.hour < 12 ? " am" : " pm"),
    minutes: (plan.end - plan.start) / minute,
    expires,
    zone,
    target,
  }
}
export function pendingAppointment(
  old: Run | undefined,
  source: Turn | undefined,
  t: Turn,
  now: number,
  zone: string,
): Response | undefined {
  const q = old?.payload?.appointmentQuestion as Question | undefined
  const working =
    old?.state === "running" && old.intent === "turn"
      ? (old.payload?.appointmentWorking as Draft | undefined)
      : undefined
  const draft = working ?? q?.draft,
    interrupted = !!working
  if (
    !draft ||
    !old ||
    old.updated > t.at ||
    !source ||
    (!working &&
      (!q ||
        !old.proof ||
        !old.outcome ||
        old.state !== "done" ||
        q.digest !== key(q.draft, old.outcome.text))) ||
    t.device !== source.device ||
    t.room !== source.room ||
    t.audience !== "owner" ||
    t.media.length ||
    t.attachmentCount ||
    draft.zone !== zone ||
    draft.expires <= Math.max(now, t.at) ||
    t.at > now + minute ||
    t.steering ||
    t.queueAfter ||
    t.text.length > 130 ||
    /[\p{Cc}\p{Cf}]/u.test(t.text)
  )
    return
  if (["glasses", "discord-voice"].includes(t.source) && !t.consent) return
  const raw = clean(t.text)
  if (
    interrupted &&
    !/^(?:actually|make it|make that|i meant|move it to|change it to|reschedule it for|cancel|never ?mind|forget it|don['’]t)\b|\*$| instead$/i.test(
      raw,
    )
  )
    return
  const text = raw
    .replace(/^(?:actually|make it|make that|i meant|move it to|change it to|reschedule it for)[, ]+/i, "")
    .replace(/(?: instead|\*+)$/i, "")
  let d = draft
  if (
    /^(?:cancel(?: it| that| the plan)?|never ?mind|forget (?:it|that)|don['’]t (?:add|schedule) (?:it|that))$/i.test(
      text,
    )
  )
    return { draft: d, cancel: true, interrupted }
  try {
    const when = answerDay.exec(text)
    if (when) {
      const next = dated(d, when[1], t.at)
      if (!next) return
      d = next
      if (!when[2]) return { draft: d, interrupted }
    }
    const changed = timeChange(d, when?.[2] ?? text)
    if (changed) return { draft: changed, interrupted }
  } catch {
    return
  }
}
export function questionCurrent(r: Run, now: number) {
  const q = r.payload?.appointmentQuestion as Question | undefined
  return !q || (!!r.outcome && q.draft.expires > now && q.digest === key(q.draft, r.outcome.text))
}
