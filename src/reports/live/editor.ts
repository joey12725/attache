import { z } from "zod"
import { redact } from "../../core/util.ts"
import { assistantName } from "../../core/names.ts"
import { subscriptionJson } from "../../providers/codex.ts"

// Editorial passes over live inputs on the owner's Codex subscription. They select
// and phrase; they never add facts. Every output row names the input row it
// came from, and the assembler drops any row whose reference does not exist.
// The family is named here; the signed-in client resolves the release.

export type Ask = <T>(
  policy: string,
  input: unknown,
  shape: Record<string, unknown>,
  schema: z.ZodType<T>,
  signal: AbortSignal,
  tokens?: number,
) => Promise<{ data: T; model?: string }>
export const codexAsk =
  (family = "sol", effort: "low" | "medium" | "high" = "medium"): Ask =>
  async (policy, input, shape, schema, signal, tokens = 4000) => {
    const { data, model } = await subscriptionJson(
      policy,
      scrub(input),
      shape,
      { model: family, effort },
      signal,
      tokens,
    )
    return { data: schema.parse(data), model }
  }
// Model inputs never carry anything that looks like a credential. Each string
// is redacted on its own, so a redaction can never break the structure.
export function scrub<T>(value: T): T {
  const walk = (v: unknown): unknown =>
    typeof v === "string"
      ? redact(v).replace(/\[(?:credential|authorization|private [a-z]+) removed\]/g, "[removed]")
      : Array.isArray(v)
        ? v.map(walk)
        : v && typeof v === "object"
          ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]))
          : v
  return walk(value) as T
}
const str = { type: "string" }
const int = { type: "integer" }
const bool = { type: "boolean" }
const obj = (properties: Record<string, unknown>) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
})
const arr = (items: unknown) => ({ type: "array", items })

// ---- News -------------------------------------------------------------------

export const newsPick = z.object({
  entry: z.int(),
  link: z.int(),
  title: z.string().max(160),
  card: z.string().max(400),
  desk: z.enum(["national", "world", "stack", "local", "hobby"]),
  impact: z.string().max(300),
  daily_ground: z.boolean(),
  contributors: z.int(),
})
export const newsReply = z.object({ stories: z.array(newsPick).max(8) })
const newsShape = obj({
  stories: arr(
    obj({
      entry: int,
      link: int,
      title: str,
      card: str,
      desk: { type: "string", enum: ["national", "world", "stack", "local", "hobby"] },
      impact: str,
      daily_ground: bool,
      contributors: int,
    }),
  ),
})
export function newsPolicy(owner: string, city: string, interests: string[]) {
  return `You are ${assistantName()}'s news editor for ${owner}'s morning report. The input is the newsletters that arrived in the last day, as plain text. Inline markers like [L7] point at entry.links[n=7].

Pick 3 to 6 stories, the protected news slot of their report:
- 1 or 2 consequential world or national stories.
- 1 or 2 stories about the tools, products or plans named in their interests. For each, "impact" says in one plain sentence what it changes for them. Leave impact "" for other desks.
- A ${city} local story or a hobby story (${interests.join(", ")}) only when one is actually in the input.
- If The Daily Ground covers a major story with 100 or more contributing sources, include it with daily_ground true and contributors set to that count. Otherwise daily_ground false and contributors 0.

For each story: entry is the entry's index in the input array (0-based); link is the n of the [Ln] marker for that story's own article (never a sponsor, signup or newsletter home page); title is a short factual headline; card is at most 40 words, plain text, no URLs, no emoji, no markdown, the fact first and why it matters second. Use only facts stated in the input. Keep hedges hedged. Skip ads, sponsored content, job posts, event promos and newsletter self-promotion. Do not pick two stories about the same event.`
}

// ---- Events -----------------------------------------------------------------

export const eventPick = z.object({
  title: z.string().max(160),
  start: z.string(),
  end: z.string(),
  venue: z.string().max(120),
  city: z.string().max(60),
  price: z.string().max(60),
  fit: z.string().max(200),
  url: z.string().max(600),
  artist: z.boolean(),
  time_known: z.boolean(),
  source: z.int(),
})
export const eventsReply = z.object({ events: z.array(eventPick).max(12) })
const eventsShape = obj({
  events: arr(
    obj({
      title: str,
      start: str,
      end: str,
      venue: str,
      city: str,
      price: str,
      fit: str,
      url: str,
      artist: bool,
      time_known: bool,
      source: int,
    }),
  ),
})
export function eventsPolicy(owner: string, from: string, to: string, zone: string) {
  return `You extract real upcoming events for ${owner}'s morning report from web search results. Keep only events that the results show with a specific date between ${from} and ${to} inclusive, a named venue, and a source URL from that result's own sources list.

For each: start and end are ISO 8601 with the UTC offset for ${zone} (use end = "" when unknown). time_known is false when the results give only a date; then use 12:00 local as start and never mention the time in fit. price is the listed price, "Free", or "Price not listed". fit is one short sentence on why it suits them, based only on the interests and artists given. url must be copied exactly from the sources list of the result named by "source" (its 0-based index). artist is true only when the performer is one of the listed artists. Skip events already on their calendar (input.calendar), recurring weekly bar specials, and anything you cannot date. At most 8 events, best fit first. Invent nothing.`
}

// ---- The day ----------------------------------------------------------------

export const dayReply = z.object({
  headline: z.object({ text: z.string().max(400), refs: z.array(z.string()).max(6) }),
  loose: z
    .array(
      z.object({
        ref: z.string(),
        who: z.string().max(80),
        card: z.string().max(400),
        due: z.string(),
        kind: z.enum(["ask", "promise", "reminder", "deadline"]),
      }),
    )
    .max(8),
  odds: z.array(z.object({ ref: z.string(), card: z.string().max(300) })).max(4),
  made: z.array(z.object({ ref: z.string(), card: z.string().max(300) })).max(12),
  draft: z.string().max(280),
  reach_reason: z.string().max(200),
  proactive: z
    .array(z.object({ title: z.string().max(160), why: z.string().max(500), category: z.string().max(40) }))
    .max(8),
})
export type Day = z.infer<typeof dayReply>
const dayShape = obj({
  headline: obj({ text: str, refs: arr(str) }),
  loose: arr(
    obj({
      ref: str,
      who: str,
      card: str,
      due: str,
      kind: { type: "string", enum: ["ask", "promise", "reminder", "deadline"] },
    }),
  ),
  odds: arr(obj({ ref: str, card: str })),
  made: arr(obj({ ref: str, card: str })),
  draft: str,
  reach_reason: str,
  proactive: arr(obj({ title: str, why: str, category: str })),
})
export function dayPolicy(owner: string, date: string, weekday: string) {
  return `You are ${assistantName()}, ${owner}'s executive assistant, preparing their morning report for ${weekday} ${date}. The input is everything gathered overnight, read-only: their calendar for that day and the next six, recent inbox mail, recent direct and small-group chats (owner=true is ${owner}), Wave recordings with transcripts, open Plane tasks, work ${assistantName()} finished since yesterday, new money transactions, and one reach-out suggestion. Every input row has a ref. Never invent facts, people, times or amounts.

Return:
1. headline: the one concrete change that shapes THEIR day, at most two sentences, plain text: a plan, deadline, conflict, change of plans, or someone waiting on them. Not news about other people's lives, not a recording they only transcribed for someone else. Prefer what is new or time-sensitive since yesterday. refs lists the input refs it rests on. If nothing qualifies, return text "" and refs [].
2. loose: up to five loose ends they would otherwise drop. Look hard: a direct question to them they never answered, someone who changed plans they should react to, something they said they would do or send ("I'll", "let me", "remind me"), a dated deadline within a week. Read each whole thread in time order: skip it if they already answered or it is resolved, and judge "tomorrow"/"tonight" by the message's own timestamp. Name who, what and when in the card (at most 35 words, plain text). due is the date or time it matters, or "". Skip automated notifications, marketing, newsletters, receipts without a deadline and logistics for events that already happened. Order by urgency. Never repeat the headline's item here. Return none rather than pad.
3. odds: up to three small useful items, each tied to a money or mail ref: a novel or unusual money movement (not routine bills or transfers between their own accounts), a small inbox deadline, a birthday within seven days, a useful notice. Each card at most 25 words. Leave it empty rather than pad.
4. made: one card per input "finished" row (work ${assistantName()} completed since yesterday), in the input order, result first: what they now have or what the answer turned out to be, at most 22 words, plain text, using only that row's name and summary (the result comes first in the summary). Keep caveats ("not yet confirmed", "tentative"). Never comment on the input itself (that a summary is short or cut off); if the result is not stated, say what is ready, for example "Answer ready: why the charger light turns green".
5. draft: for reach_out, one natural first message from ${owner} to that person, in their voice: casual, lowercase is fine, specific to what the evidence shows, at most 200 characters. It is THEIR message to them, never a copy or paraphrase of their last message, and never "just checking in". Empty string if there is no suggestion.
6. reach_reason: why that person, in at most 18 plain words a friend would say, without repeating their name (for example "you two haven't talked since October and they wrote last"). Empty if no suggestion.
7. proactive: 3 to 6 pieces of work ${assistantName()} could finish tonight without contacting anyone or spending money, that would clearly help them with something in the input (a page, comparison, plan or answer they can open). title is the deliverable; why says which input row prompted it and why now; category is one of "Stated intention", "Opportunity", "Group plans", "Project unblocker", "Buying research", "Life admin", "Trip & event prep", "Answered question", "Buildable idea".

All cards are plain text: no URLs, emoji, markdown or ticket IDs.`
}

export async function editNews(ask: Ask, input: unknown, policy: string, signal: AbortSignal) {
  return ask(policy, input, newsShape, newsReply, signal, 3000)
}
export async function editEvents(ask: Ask, input: unknown, policy: string, signal: AbortSignal) {
  return ask(policy, input, eventsShape, eventsReply, signal, 3000)
}
export async function editDay(ask: Ask, input: unknown, policy: string, signal: AbortSignal) {
  return ask(policy, input, dayShape, dayReply, signal, 5000)
}
