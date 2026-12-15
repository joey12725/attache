import { durationText, durationMs } from "./spoken-time.ts"
import { minute } from "./util.ts"

type Advance = { start: string; span: string; subject: string; minutes: number; note?: string; list?: string }
const title = (s: string) =>
  s
    .trim()
    .replace(/[.?!]+$/, "")
    .replace(/\s+/g, " ")
const clean = (s: string) => title(s).replace(/^(?:(?:can|could|would) you )?(?:please )?/i, "")
function interval(text: string) {
  const value = text.replace(/^the day$/i, "one day")
  if (!durationText(value)) return
  try {
    return durationMs(value) / minute
  } catch {
    return 0
  }
}

// Only an explicit check obtains the list. A request to remind the owner
// to check it is a plain reminder, even when the same list is named.
export function advanceRequest(text: string): Advance | undefined {
  if (text.length > 300 || /[\r\n]/.test(text)) return
  const s = clean(text)
  const parts = s.split(/ before /i)
  if (parts.length !== 2 || parts[1].length < 2 || parts[1].length > 180) return
  const [left, subject] = parts
  const check =
    /^((?:check|review|tell me what(?:'s|’s| is) left on|check what(?:'s|’s| is) left on) (?:my |the |our )?([a-z][a-z0-9 -]{0,34}?) list)(?: (.+))?$/i.exec(
      left,
    )
  if (check) {
    const span = check[3] ?? "",
      minutes = span ? interval(span) : 1440
    if (minutes === undefined) return
    return { start: check[1], list: check[2].toLowerCase(), span, minutes, subject }
  }
  const remind = /^(remind me|notify me|ping me) (.+)$/i.exec(left)
  if (!remind) return
  const note = /^to (.+)$/i.exec(remind[2])?.[1]
  if (!note) {
    const minutes = interval(remind[2])
    if (minutes !== undefined) return { start: remind[1], span: remind[2], subject, minutes }
    return
  }
  const words = note.split(" ")
  for (let i = Math.max(1, words.length - 12); i < words.length; i++) {
    const span = words.slice(i).join(" "),
      minutes = interval(span)
    if (minutes === undefined) continue
    return {
      start: left.slice(0, -span.length).trim(),
      note: words.slice(0, i).join(" "),
      span,
      minutes,
      subject,
    }
  }
}
export function validAdvance(minutes: number) {
  return Number.isSafeInteger(minutes) && minutes >= 1 && minutes <= 1440
}
export function amendAdvance(prior: string, detail: string) {
  const q = advanceRequest(prior)
  if (!q) return
  const span = title(detail)
    .replace(/^(?:make (?:it|that)|change it to|in|for) /i, "")
    .replace(/ (?:before(?:hand)?|instead)$/i, "")
  if (interval(span) === undefined) return
  return q.start + " " + span + " before " + q.subject
}
