import { spokenInteger } from "../core/spoken-time.ts"
import { zoned } from "../core/util.ts"
import type { OutingWindow } from "./outing-watch.ts"

const days = "monday tuesday wednesday thursday friday saturday sunday".split(" ")
const day = "(?:(?:this |next )?(?:" + days.join("|") + "))"
const period =
  "(today|tomorrow|tonight|this weekend|next weekend|next week|in the next (?:7|seven) days|" +
  day +
  ")(?: (morning|afternoon|evening|night))?"
const date = new RegExp("^(?:on |for )?" + period + "$")
const dateEnd = new RegExp(" " + period + "$")
const source = (text: string) =>
  text
    .normalize("NFKC")
    .replaceAll("’", "'")
    .toLowerCase()
    .trim()
    .replace(/[.?！!]+$/, "")
    .replace(/\s+/g, " ")
    .replace(/^please /, "")
const search =
  /^(?:what(?:'s| is) (?:going on|happening|on)|what (?:could|can|should) (?:i|we) do|(?:find|show)(?: me)? something(?: free| fun)? to do|(?:anything(?: free| fun| interesting)?|any (?:fun |free |interesting )?stuff)(?: (?:on|going on|happening|to do))?|(?:any|find(?: me)?|show(?: me)?) (?:free |local |fun |interesting )?(?:events|shows(?: by artists i like)?|things to do)(?: (?:going on|happening))?)(?: (?:nearby|in town))?$/
function range(when: string, part: string | undefined, at: number, zone: string) {
  const local = zoned(at, zone).toPlainDate()
  const weekday = days.indexOf(when.split(" ").at(-1)!) + 1
  const week = when === "next week"
  const weekend = when.endsWith("weekend")
  const next = 8 - local.dayOfWeek
  const offset = weekday
    ? when.startsWith("next ")
      ? next + weekday - 1
      : (weekday - local.dayOfWeek + 7) % 7
    : when === "tomorrow"
      ? 1
      : week
        ? next
        : weekend
          ? when.startsWith("next ")
            ? next + 5
            : Math.max(0, 6 - local.dayOfWeek)
          : 0
  const first = local.add({ days: offset })
  const span = weekend && first.dayOfWeek === 6 ? 2 : week || when.startsWith("in the next") ? 7 : 1
  if (part && (span > 1 || weekend || when === "tonight")) return
  const from = part === "morning" ? 6 : part === "afternoon" ? 12 : part || when === "tonight" ? 17 : 0
  const to = part === "morning" ? 12 : part === "afternoon" ? 17 : 0
  const ms = (days: number, hour: number) =>
    first.add({ days }).toPlainDateTime({ hour }).toZonedDateTime(zone).epochMilliseconds
  return { start: Math.max(at, ms(0, from)), end: ms(to ? 0 : span, to) }
}

// Use the advertised price of one admission. Price ranges, discounts,
// starting prices, extra fees and other currencies need a better source.
const cents = (whole: string, fraction = "") => Number(whole) * 100 + Number(fraction.padEnd(2, "0"))
const listed = /^(?:\$\s?|usd\s+)(\d{1,5})(?:\.(\d{1,2}))?(?: usd)?$/i
export function priceFits(window: OutingWindow, price: string) {
  if (!window.free && window.maxCents === undefined) return true
  const value = price.trim()
  if (/^(?:free(?: (?:entry|admission))?|no cover|(?:usd )?\$?0(?:\.00?)?(?: usd)?)$/i.test(value))
    return true
  const cost = listed.exec(value)
  return !!cost && cents(cost[1], cost[2]) <= (window.free ? 0 : window.maxCents!)
}
function budget(s: string) {
  const m =
    /(?:^| )(under|less than|below|up to|at most|no more than) (?:\$\s?)?(\d{1,4}(?:\.\d\d?)?|[a-z]+(?:[ -][a-z]+)??)(?: dollars?| bucks?)?$/.exec(
      s,
    )
  if (!m) return
  const [whole, decimal] = m[2].split(".")
  const number = spokenInteger(whole)
  if (number === undefined) return
  const cap = cents(String(number), decimal) - Number(["under", "less than", "below"].includes(m[1]))
  if (cap < 0) return
  return { prefix: s.slice(0, m.index), maxCents: cap }
}
export function outingRequest(text: string, at: number, zone: string): OutingWindow | undefined {
  if (text.length > 220 || /[\r\n]/.test(text)) return
  const q = source(text)
  const after = budget(q)
  const rest = after?.prefix ?? q
  const matched = dateEnd.exec(rest)
  if (!matched) return
  const lead = rest.slice(0, matched.index)
  const prefix = search.test(lead) ? lead : lead.replace(/ (?:on|for)$/, "")
  const cost = after ?? budget(prefix)
  const topic = after ? prefix : (cost?.prefix ?? prefix)
  if (!search.test(topic) || (topic === "anything" && !cost)) return
  const free = /\bfree\b/.test(topic)
  if (free && cost) return
  const span = range(matched[1], matched[2], at, zone)
  if (!span) return
  return { ...span, free, artist: /\bshows\b/.test(topic), ...(cost ? { maxCents: cost.maxCents } : {}) }
}

export function narrowOuting(text: string, at: number, zone: string, previous: OutingWindow) {
  if (text.length > 120 || /[\r\n]/.test(text)) return
  const q = source(text).replace(/ instead$/, "")
  const value = q.replace(/^(?:what about |how about |anything |only |just |show me |keep it )/, "")
  const next = date.exec(value)
  if (next && next[0] !== q) {
    const span = range(next[1], next[2], at, zone)
    if (span) return { ...previous, ...span }
    return
  }
  const { maxCents: _, ...rest } = previous
  if (/^(?:the )?free(?: ones| events| stuff)?(?: only)?$/.test(value)) return { ...rest, free: true }
  if (/^(?:any price|all prices|include paid(?: ones| events)?|no price limit)$/.test(value))
    return { ...rest, free: false }
  if (/^(?:the )?shows(?: by artists i like)?(?: only)?$/.test(value)) return { ...previous, artist: true }
  if (value === "all events") return { ...previous, artist: false }
  const cost = budget(value)
  if (cost?.prefix === "") return { ...rest, free: false, maxCents: cost.maxCents }
}
