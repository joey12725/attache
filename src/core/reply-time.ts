import { amendTiming } from "./spoken-time.ts"
import { parseWake } from "./time-request.ts"
import { day, key, requireThat } from "./util.ts"

const note = "check for a reply"
const prefix = /^remind me(?: (.*?))? if (.+)$/i
const condition =
  /^(?:(.+?) (?:hasn['’]t|haven['’]t|has not|have not) (?:replied|responded|(?:texted|written|messaged)(?: me)? back|gotten back to me)|(.+?) (?:doesn['’]t|don['’]t|does not|do not) (?:reply|respond|(?:text|write|message)(?: me)? back|get back to me)|i (?:haven['’]t heard|don['’]t hear) (?:back )?from (.+?))(?: yet)?$/i
export function replyRequest(input: string) {
  if (input.length > 500 || /[\n\r]/.test(input)) return
  const text = input
    .trim()
    .replace(/[.!?]+$/, "")
    .replace(/^(?:(?:can|could|would) you )?(?:please )?/i, "")
  const m = prefix.exec(text)
  if (!m) return
  const trailing = !m[1] && /^(.+?) (by|in) (.+)$/i.exec(m[2])
  const detail = trailing ? trailing[1] : m[2]
  const parsed = condition.exec(detail)
  if (!parsed) return
  const who = (parsed[1] ?? parsed[2] ?? parsed[3]).trim()
  const date = trailing && trailing[3]
  const when = m[1] || (date && (trailing[2].toLowerCase() === "in" ? "in " + date : date))
  const schedule = when && who.length <= 80 ? "Remind me " + when + " to " + note : ""
  const anyText = !!parsed[3]
  return { who, detail, schedule, anyText, subject: key(who.toLowerCase(), anyText) }
}
export function replyTime(input: string, now: number, zone: string) {
  const r = replyRequest(input)
  const parsed = r?.schedule && parseWake(r.schedule, now, zone)
  requireThat(
    r &&
      parsed &&
      parsed.kind === "reminder" &&
      parsed.text === note &&
      parsed.at > now &&
      parsed.at <= now + 7 * day,
    "bad-input",
  )
  return { ...r, at: parsed.at }
}
export function amendReplyTime(prior: NonNullable<ReturnType<typeof replyRequest>>, change: string) {
  const amended = amendTiming(prior.schedule, change)
  return amended?.endsWith(" to " + note)
    ? amended.slice(0, -(" to " + note).length) + " if " + prior.detail
    : undefined
}
