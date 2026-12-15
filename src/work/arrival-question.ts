import { Temporal } from "@js-temporal/polyfill"
import { clockValue, durationMs, durationText, timing } from "../core/spoken-time.ts"
import { dateAt, hour, minute, offsetDate } from "../core/util.ts"

// These are inputs to an estimate. Only a separate explicit request can arm
// a departure reminder, whose deadline is always derived from the calendar.
export type Leaving = { type: "now" | "repeat" } | { type: "in" | "later" | "at"; value: string }
type Estimate = { event?: string; leaving: Leaving; continuation?: true }

export function arrivalQuestion(text: string): Estimate | undefined {
  if (text.length > 180 || /[\n\r]/.test(text)) return
  const q = text
    .toLowerCase()
    .trim()
    .replace(/[.?!]+$/, "")
    .replace(/\s+/g, " ")
  const margin =
    /^(?:how much (?:of a )?(?:time|buffer|cushion|wiggle room|slack) (?:does|would|will) that (?:give|leave) (?:me|us)|how (?:early|late) (?:would|will) (?:i|we) be|would (?:i|we) (?:still )?(?:make it|be late|be on time)(?: then)?)$/
  if (margin.test(q)) return { leaving: { type: "repeat" }, continuation: true }
  const short = /^(?:what|how) about (?:at )?(.{1,36}?)(?: instead)?$/.exec(q)
  if (short && timing("alarm at " + short[1])?.clock)
    return { leaving: { type: "at", value: short[1] }, continuation: true }
  const question =
    /^(?:(?:will|would|can|could) (?:i|we) (?:still )?(?:make (?:it(?: (?:to|for) (.+?))?|(.+?))|be (?:on time|late)(?: (?:for|to) (.+?))?)|(?:what time|when) (?:would|will) (?:i|we) (?:arrive|get there)|how (?:late|early) (?:would|will) (?:i|we) be|what) if (?:i|we) (leave|head out|go|wait) (.{1,65})$/.exec(
      q,
    )
  if (!question) return
  const event = question[1] ?? question[2] ?? question[3]
  const value = question[5].replace(/ instead$/, "")
  if (value === "now" || value === "right now") return { event, leaving: { type: "now" } }
  if (value.startsWith("at ")) return { event, leaving: { type: "at", value: value.slice(3) } }
  const later = /^(?:another |an extra )| later$/.test(value)
  return {
    event,
    leaving: {
      type: later ? "later" : "in",
      value: value.replace(/^(?:in |for |another |an extra )/, "").replace(/ (?:later|from now)$/, ""),
    },
  }
}

export function estimateStart(
  query: Leaving,
  at: number,
  zone: string,
  prior?: number | "now",
): number | undefined {
  if (query.type === "now") return at
  if (query.type === "repeat") return prior === "now" ? at : prior
  try {
    if (query.type === "at") {
      const parsed = timing("alarm at " + query.value)
      const clock = parsed?.clock?.value
      const date = parsed?.date?.value
      if (!clock || parsed?.note || (date && !["today", "tomorrow"].includes(date))) return
      if (!/(?:[ap]\.?m\.?|noon|midnight)$|^(?:00|1[3-9]|2[0-3]):\d\d$/i.test(clock)) return
      const local = dateAt(at, zone)
      const day = date === "tomorrow" ? offsetDate(local, 1) : local
      return Temporal.PlainDateTime.from(day + "T" + clockValue(clock)).toZonedDateTime(zone, {
        disambiguation: "reject",
      }).epochMilliseconds
    }
    if (query.type !== "later" && query.type !== "in") return
    const delay = durationMs(durationText(query.value) ? query.value : query.value + " minutes")
    if (delay > 24 * hour || delay % minute !== 0) return
    const base = query.type === "later" && typeof prior === "number" ? prior : at
    return base + delay
  } catch {
    return
  }
}

export function arrivalMargin(reach: number, target: number) {
  const difference = target - reach
  const minutes = Math.round(Math.abs(difference) / minute)
  if (!minutes) return "Right around the start, with no buffer."
  const amount = minutes + (minutes === 1 ? " minute" : " minutes")
  if (difference < 0) return "About " + amount + " late."
  return "About " + amount + " early." + (minutes < 5 ? " That’s tight." : "")
}
