import { dateAt, minute } from "../core/util.ts"

export type Program = { doors?: number; likedSet?: { name: string; at: number } }
type EventInfo = Program & {
  title: string
  start: number
  end?: number
  venue: string
  city: string
  price: string
  fit: string
  link: string
}
const forms = {
  start:
    /^(?:when|what time) (?:does (?:it|that|that one|the (?:festival|show|event)) (?:officially )?(?:start|begin)|is (?:that|it|that one|the (?:official )?start(?: time)?))$/,
  end: /^(?:when|what time) (?:does (?:it|that|that one|the show|the event) (?:end|finish|wrap up)|is it over)$/,
  duration:
    /^how long (?:is (?:it|that|that one|the show|the event|the festival)|does (?:it|that|the show|the event) last)$/,
  set: /^(?:(?:when|what time) (?:do they (?:play|go on|come on|start)|does (?:the band|the artist|my favorite|the act i like) (?:start|play|go on|come on)|is (?:their set|the set|the set i (?:want|like)))|who (?:am i|are we) (?:there to see|going to see))$/,
  doors: /^(?:when|what time) (?:do (?:the )?doors open|can (?:i|we) get in)$/,
  arrival:
    /^(?:when|what time) (?:should|would|do) (?:i|we|you) (?:actually )?(?:want to )?(?:get there|go|arrive|show up)(?: (?:for|to) (?:it|that|that one|the (?:festival|show|event)))?$/,
  price:
    /^(?:how much(?: is (?:it|that|that one)| does (?:it|that|that one) cost| are tickets)?|what(?:'s| is) the (?:cost|price)|is (?:it|that|that one) free)$/,
  place:
    /^where(?:'s| is) (?:that|it|that one|the (?:festival|show|event|venue))(?:(?: at| held| taking place))?$/,
  reason:
    /^(?:why (?:that|it|that one|did you (?:pick|choose) (?:it|that|that one))|what makes (?:it|that|that one) a good fit)$/,
  link: /^(?:show (?:me )?(?:the )?(?:listing|link)|(?:can i get|what(?:'s| is)) the link|open the listing)(?: for (?:it|that|that one))?$/,
  details:
    /^(?:(?:tell me more|more (?:information|details))(?: (?:about|on) (?:that|it|that one))?|what about (?:it|that|that one)|show me (?:that one|it))$/,
}
export type EventQuestion = keyof typeof forms
export function eventQuestion(text: string) {
  let q = text
    .toLowerCase()
    .trim()
    .replaceAll("’", "'")
    .replace(/^(?:and |ok,? |okay,? |please )/, "")
    .replace(/[.!?]+$/, "")
    .replace(/\s+/g, " ")
  const ordinal =
    /\b(?:the )?(?:(?:option|number|event) )?(first|second|third|one|two|three|[123])(?: (?:one|option|event|show))?\b/g
  // "that one" is a reference, not a number.
  q = q.replace(/\b(?:that|this) one\b/g, "it")
  const hits = [...q.matchAll(ordinal)]
  if (hits.length > 1) return
  const n = hits[0]?.[1],
    index = !n ? undefined : /^(?:1|one|first)$/.test(n) ? 0 : /^(?:2|two|second)$/.test(n) ? 1 : 2
  if (n) q = q.replace(ordinal, "it")
  if (q === "it" && n) return { index }
  const kind = (Object.keys(forms) as EventQuestion[]).find((k) => forms[k].test(q))
  if (kind) return { kind, index }
}
export function eventDetail(item: EventInfo, kind: EventQuestion, zone: string, buffer = 15) {
  const time = (t: number, full = false) => {
    const clock = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    }).format(t)
    if (!full && dateAt(t, zone) === dateAt(item.start, zone)) return clock
    const day = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      weekday: "short",
      month: "short",
      day: "numeric",
    }).format(t)
    return day + " at " + clock
  }
  const start = item.title + " starts " + time(item.start, true) + "."
  switch (kind) {
    case "start":
      return { text: start }
    case "end":
      return {
        text: item.end
          ? item.title + " ends " + time(item.end, true) + "."
          : "I can’t verify the end time for " + item.title + ".",
      }
    case "duration": {
      if (!item.end) return { text: "I can’t verify the length of " + item.title + "." }
      const mins = Math.ceil((item.end - item.start) / minute)
      const length = [mins >= 60 ? Math.floor(mins / 60) + " hr" : "", mins % 60 ? (mins % 60) + " min" : ""]
        .filter(Boolean)
        .join(" ")
      return { text: item.title + " runs " + length + ", ending " + time(item.end) + "." }
    }
    case "set":
      return {
        text: item.likedSet
          ? item.likedSet.name + " plays " + time(item.likedSet.at, true) + "."
          : start + " I can’t verify a separate set time.",
      }
    case "place":
      return { text: item.title + " is at " + item.venue + " in " + item.city + "." }
    case "price":
      return { text: item.title + " · " + item.price }
    case "link":
      return { text: item.title + " · " + item.link }
    case "reason":
      return { text: item.title + " · " + item.fit }
    case "doors":
      return {
        text: item.doors
          ? "Doors open " + time(item.doors, true) + "."
          : start + " The listing doesn’t give a door time.",
      }
    case "arrival": {
      const highlight = item.likedSet
      const target = highlight?.at ?? item.start
      const arrive = Math.max(item.doors ?? item.start, target - buffer * minute)
      const act = highlight ? " " + highlight.name + " plays at " + time(highlight.at) + "." : ""
      if (!highlight && !item.doors) return { text: start + " I can’t verify earlier entry." }
      return { text: start + act + " I’d aim for " + time(arrive) + ".", arrive }
    }
    case "details":
      return {
        text: [
          item.title + " · " + item.price,
          time(item.start, true) + " · " + item.venue + ", " + item.city,
          item.fit,
          item.link,
        ].join("\n"),
      }
  }
}
