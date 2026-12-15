// The morning show script is written for the ear by a model, with ElevenLabs
// audio tags placed natively as a voice director would. Every segment belongs
// to one story because that story's card is on screen while the host speaks. A
// validator holds the words to the brief's facts. When the writer fails, the
// fixed pose-to-tag mapping in expression.ts voices the approved card text.
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"
import type { Brief, BriefItem } from "../../spec/contracts.ts"
import { atomic } from "../core/files.ts"
import { failure, key, requireThat, sensitive } from "../core/util.ts"
import { assistantName, ownerName } from "../core/names.ts"
import { subscriptionJson, desktopCatalog } from "../providers/codex.ts"
import { sections } from "./compiler.ts"
import { stripTags, tagsIn } from "./expression.ts"
import { captions, type Timings } from "./presentation.ts"
import { additions, coverage, factsOf, months, numberParts } from "./spoken.ts"
import type { Pose } from "./stage.ts"

export type ShowWriter = {
  // The model family requested. The release resolves at run time.
  family: string
  write: (policy: string, input: unknown, signal: AbortSignal) => Promise<{ data: unknown; model?: string }>
}
export type WriterReceipt =
  | { via: "model"; family: string; model?: string; attempts: number }
  | {
      via: "deterministic"
      reason: string
      family?: string
      model?: string
      attempts: number
      problems: string[]
      // The writer's last rejected draft, kept for review. Never voiced.
      draft?: unknown
    }
export type ShowScript = { receipt: WriterReceipt; segments?: string[] }

export const showShape = {
  type: "object",
  properties: {
    segments: {
      type: "array",
      items: { type: "object", properties: { n: { type: "integer" }, say: { type: "string" } } },
    },
  },
}
const reply = z.object({
  segments: z.array(z.object({ n: z.int(), say: z.string().max(4000) })).max(120),
})

// The writer runs on the owner's Codex subscription. It names the family and
// lets the signed-in client resolve the current release.
export function subscriptionWriter(catalog = desktopCatalog, family = "sol"): ShowWriter {
  return {
    family,
    write: async (policy, input, signal) => {
      const { data, model } = await subscriptionJson(
        policy,
        input,
        showShape,
        { model: family, effort: "medium" },
        signal,
        6000,
        undefined,
        catalog,
      )
      return { data, model }
    },
  }
}

// ---- The brief for the writer ------------------------------------------------

const nonverbal =
  /\b(?:laughs?|laughing|chuckles?|giggles?|sighs?|exhales?|inhales?|clears throat|gasps?|snorts?|scoffs?|groans?|hums?|yawns?|breathes? (?:in|out)|tsks?)\b/
// Tags describe a voice. Sounds, music, actions and visuals are not tags.
const banned =
  /\b(?:music|song|sings?|singing|applause|claps?|sound|sfx|effects?|door|footsteps?|ringing|rings|phone|camera|cut|visual|pose|screen|background|explosion|gunshot|thunder|crowd|cheering|beeps?|ding|knock(?:s|ing)?|scene|zoom|walks?|points?|holds?|waves?|nods?|smiles?|winks?)\b/
const numberWord =
  /^(?:\d+|zero|oh|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|point)$/i

// The character reference used when a deployment supplies none. A persona's
// profile can carry its own description; the caller passes it as `character`.
export const defaultCharacter =
  "A calm, concise executive assistant: warm but dry, leads with the takeaway, plain words, no pet names, no hype."

function policy(target: number, limit: number, demo: boolean, owner: string) {
  const host = assistantName()
  return `You are writing today's episode of ${host}'s morning show. ${host} is ${owner}'s executive assistant. At wake-up ${host} presents ${owner}'s morning brief out loud on the TV as an illustrated host. Each story already has its own numbered card on screen with the exact facts, and a QR code to its link. The card changes when ${host} starts the segment for that story. You write only what ${host} says and how it is said.

Return JSON {"segments": [{"n": <story number>, "say": "<${host}'s words for that story>"}]}: exactly one segment per story, in the given order, each with its story's number. The first segment also carries the cold open. The last segment also carries the sign-off.

## The words (a script for the ear)

- This is ${host} talking to ${owner}, one on one, first thing in the morning. The character reference describes who ${host} is and how ${host} sounds: lead with the takeaway, start mid-thought, dry and warm, one good beat instead of ten forced ones, no pet names, no hype, no "so basically", no recap of what is about to be said, no offers of more help.
- The brief is the host's document register, flatter than how the host talks. The show is the host out loud. It should sound like a person with opinions about this particular morning, not a document being read. Keep every joke and aside the brief already makes. Where a beat is sitting right there (a deadline cutting it close, a bureaucratic absurdity, a number showing off), let the host react to it, about once every two or three stories. Reactions are attitude, never new facts.
- Vary sentence length. A flat run of same-length declarative sentences is the main thing to avoid.
- Keep every fact, number, name, date, deadline and caveat of a story in that story's own segment: its card is on screen while it is said. Never move a fact to another segment. Invent nothing: no new numbers, names, places, dates, prices or advice. If the brief is hedged, stay hedged.
- Throw away the document structure. Section changes become natural spoken turns ("okay, deadlines first"). Never read a heading, bullet, emoji, link, URL, ticket ID, file path or hostname aloud. A link is on the card: "the link's on the card" or "it's ready", never the address.
- Write for the mouth: contractions, short sentences, one idea per sentence.
- Normalise everything a voice model could trip on. Spell out every number, price, time, date, temperature and unit as a person would say it: "$12.95" is "twelve ninety-five", "7:30 PM" is "seven thirty p m" or "seven thirty tonight", "11:35" is "eleven thirty-five", "63°" is "sixty-three degrees", "Dec 18" is "December eighteenth", "Thu" is "Thursday", "05:58" is "five fifty-eight". Say acronyms as letters with spaces: "U C L A", "D I Y". No digits at all. No symbols: no $ % ° & / + = # @ * _ ~, no parentheses, no em or en dashes. Use commas, ellipses and full stops instead.
- Length: about ${target} words in total, roughly 150 a minute. Never more than ${limit}. At most 190 words in one segment. A short brief gets a short show. Do not pad.
- Open with a short cold open in the first segment: greet ${owner}, say the day, and go straight into the first story.${demo ? " This is a fictional sample edition: say plainly in the opening that it is a sample edition." : ""} Close the last segment with a brief sign-off in the host's voice, one or two lines, no summary.

## The delivery (ElevenLabs audio tags)

The voice model performs square-bracket audio tags, so use them the way a voice director marks up a script.
- Tags describe how the voice sounds or a sound the voice makes. Good: [warm], [dry], [deadpan], [excited], [curious], [mischievously], [sarcastic], [thoughtful], [serious], [gentle], [whispers], [laughs], [chuckles], [giggles], [sighs], [exhales], [clears throat], [short pause], [long pause]. Never tags for actions, visuals, music or sound effects.
- A tag is one to three lowercase words in square brackets, placed immediately before the words it colours, followed by a space. A sound like [laughs] can also close a segment. A tag carries until the next tag, so reset with a new one when the mood turns.
- Aim for a tag every two to three sentences, and at every change of register. Not every sentence. Never two tags in a row. Never a tag inside a number, time, price or date.
- Across the episode use a real range: at least eight different tags, including two or three non-verbal ones (a laugh, a sigh, an exhale) placed where the host would actually make that sound.
- Punctuation is direction too: an ellipsis for a beat or a trailing thought, a comma for a breath, CAPS on the one word to lean on (at most one per story), a question mark to lift. No SSML.
- Each story shows ${host} in a pose chosen for it. Let the delivery match: warning_sign is urgent, so [serious] and no jokes; reassuring is a sensitive or private story, so [gentle] and quiet; umbrella and cozy_blanket are grey weather; gift_box, concert_tickets, headphones_vibe and popcorn_remote are fun.
- Reactions should be real ones the host would have: a laugh at their own joke, a sigh at billing bureaucracy, a dropped voice for something private. A wake-up show must stay intelligible across the room, so whisper only a few words at most.`
}

const wordCount = (text: string) => text.split(/\s+/).filter(Boolean).length
const tidy = (text: string) => text.replace(/\s+/g, " ").trim()
export function showTarget(brief: Brief) {
  const words = brief.items.reduce((n, item) => n + wordCount(item.spoken), 0)
  return { words, target: Math.round(words * 1.1 + 50), limit: Math.round(words * 1.5 + 90) }
}

// ---- Validation --------------------------------------------------------------

// Every problem at once, so one repair pass can fix them all.
export function checkShow(brief: Brief, raw: unknown, demo: boolean, owner = ownerName()) {
  const problems: string[] = []
  const parsed = reply.safeParse(raw)
  if (!parsed.success) return { problems: ["The reply is not {segments: [{n, say}]}."] }
  const segments = parsed.data.segments.map((s) => ({ n: s.n, say: tidy(s.say) }))
  const items = brief.items
  if (segments.length !== items.length)
    problems.push(
      "Write exactly " + items.length + " segments, one per story. You wrote " + segments.length + ".",
    )
  const label = (item: BriefItem) => "Story " + item.n + " (" + sections[item.section] + ")"
  let sentences = 0,
    quiet = 0,
    longest = 0,
    quietAt = ""
  const used: string[] = []
  segments.forEach((segment, i) => {
    const item = items[i]
    if (!item) return
    const where = label(item)
    if (segment.n !== item.n) problems.push(where + ": the segment number must be " + item.n + ".")
    if (!segment.say) return problems.push(where + ": the segment is empty.")
    const say = segment.say
    // Tag syntax.
    const unmatched = say.replace(/\[[^[\]]*\]/g, "")
    if (/[[\]]/.test(unmatched)) problems.push(where + ": unbalanced square brackets.")
    for (const m of say.matchAll(/\[([^[\]]*)\]/g)) {
      const tag = m[1]
      const before = say.slice(0, m.index),
        after = say.slice(m.index + m[0].length)
      used.push(tag)
      if (!/^[a-z][a-z' -]{0,30}[a-z]$/.test(tag) || tag.split(/\s+/).length > 3)
        problems.push(where + ": [" + tag + "] is not a tag. Use one to three lowercase words.")
      else if (banned.test(tag)) problems.push(where + ": [" + tag + "] is not a voice direction.")
      if (before && !/\s$/.test(before)) problems.push(where + ": put a space before [" + tag + "].")
      if (after && !/^ /.test(after)) problems.push(where + ": put a space after [" + tag + "].")
      if (/^\s*\[/.test(after)) problems.push(where + ": two tags in a row at [" + tag + "]. Keep one.")
      if (!after.replace(/\[[^\]]*\]/g, "").trim() && !nonverbal.test(tag) && i === segments.length - 1)
        problems.push(where + ": [" + tag + "] has no words after it.")
      const prev =
          before
            .trim()
            .split(/[\s-]+/)
            .at(-1) ?? "",
        next = after.trim().split(/[\s-]+/)[0] ?? ""
      if (numberWord.test(prev.replace(/[^\w]/g, "")) && numberWord.test(next.replace(/[^\w]/g, "")))
        problems.push(where + ": [" + tag + "] sits inside a number.")
    }
    const plain = stripTags(say)
    if (/[[\]]/.test(plain)) problems.push(where + ": a tag must stand alone with spaces around it.")
    // Lexicon: speech has no digits, symbols, links or identifiers.
    for (const m of plain.matchAll(/\S*\d\S*/g)) problems.push(where + ': spell out "' + m[0] + '".')
    const symbols = [...new Set(plain.match(/[$%°&/+=#@()<>{}*_~|\\`^—–]/g) ?? [])]
    if (symbols.length) problems.push(where + ": remove the symbols " + symbols.join(" ") + ".")
    if (/(?:https?:|www\.|\.(?:com|io|org|net|dev|app|now|ai)\b|\b[A-Z]{2,}-[A-Za-z0-9]+\b)/i.test(plain))
      problems.push(where + ": never read a link, address or ticket ID aloud.")
    if (/\p{Extended_Pictographic}/u.test(plain)) problems.push(where + ": no emoji.")
    if (sensitive(plain)) problems.push(where + ": remove the credential-like text.")
    const words = wordCount(plain)
    if (words > 190) problems.push(where + ": " + words + " words. Keep each segment under 190.")
    // Facts: everything the card says that the owner would act on.
    const { missing } = coverage(plain, factsOf(item.spoken, brief.date))
    for (const f of missing) {
      const what =
        f.kind === "caveat"
          ? 'the caveat "' + f.label + '" (keep it hedged)'
          : f.kind === "name"
            ? 'the name "' + f.label + '"'
            : f.kind === "date"
              ? 'the date "' + f.label + '"'
              : 'the number "' + f.label + '"'
      problems.push(where + ": keep " + what + " in this segment.")
    }
    // Density: a tag every two or three sentences, never a long bare run.
    for (const sentence of say.split(/(?<=[.!?…])\s+(?=\S)/)) {
      if (!stripTags(sentence).trim()) continue
      sentences++
      if (/\[[^\]]+\]/.test(sentence)) quiet = 0
      else if (++quiet > longest) {
        longest = quiet
        quietAt = where
      }
    }
  })
  const plain = segments.map((s) => stripTags(s.say)).join(" ")
  const briefText = items.map((i) => i.spoken + " " + i.card).join(" ")
  for (const p of additions(plain, briefText, brief.date, [owner, assistantName()]))
    problems.push("Remove an invented fact: " + p + ".")
  if (demo && !/\bsample\b/i.test(stripTags(segments[0]?.say ?? "")))
    problems.push("The first segment must say this is a sample edition.")
  const { limit } = showTarget(brief)
  const total = wordCount(plain)
  if (total > limit) problems.push("The show is " + total + " words. Cut it to at most " + limit + ".")
  if (longest > 5)
    problems.push(
      quietAt + ": " + longest + " sentences in a row have no tag. Add one every two or three sentences.",
    )
  if (used.length > sentences)
    problems.push("There are more tags than sentences. Not every sentence needs one.")
  // A full episode shows a real range.
  if (items.length >= 6) {
    const distinct = new Set(used)
    if (distinct.size < 8)
      problems.push("Use at least eight different tags across the episode. You used " + distinct.size + ".")
    const sounds = new Set(used.filter((t) => nonverbal.test(t)))
    if (sounds.size < 2)
      problems.push(
        "Include at least two different non-verbal tags, such as [laughs] and [sighs], where the host would make that sound.",
      )
  }
  return { problems: [...new Set(problems)], segments: segments.map((s) => s.say) }
}

// ---- Writing with repairs ----------------------------------------------------

export type ShowRequest = {
  writer: ShowWriter
  demo: boolean
  owner: string
  poses: Pose[]
  character?: string
  signal: AbortSignal
  repairs?: number
}
export async function writeShow(brief: Brief, r: ShowRequest): Promise<ShowScript> {
  const { target, limit } = showTarget(brief)
  const day = new Date(brief.date + "T12:00:00Z")
  const input = {
    edition: {
      date: brief.date,
      weekday: day.toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" }),
      spokenDate: day.toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" }),
      owner: r.owner,
      sample: r.demo,
    },
    stories: brief.items.map((item, i) => ({
      n: item.n,
      section: sections[item.section],
      pose: r.poses[i],
      hasLink: item.links.length > 0,
      text: item.spoken,
    })),
    character: r.character ?? defaultCharacter,
  }
  const brief_ = policy(target, limit, r.demo, r.owner)
  let attempts = 0,
    model: string | undefined,
    problems: string[] = [],
    previous: unknown
  for (let round = 0; round <= (r.repairs ?? 2); round++) {
    attempts++
    let data: unknown
    try {
      const repair = round
        ? {
            ...input,
            previous,
            problems,
            task: "Your last script has these problems. Fix exactly these problems and return the full corrected script. Keep everything else.",
          }
        : input
      const result = await r.writer.write(brief_, repair, r.signal)
      data = result.data
      model = result.model ?? model
    } catch (e) {
      r.signal.throwIfAborted()
      return {
        receipt: {
          via: "deterministic",
          reason: failure(e, "unavailable"),
          family: r.writer.family,
          model,
          attempts,
          problems,
        },
      }
    }
    const checked = checkShow(brief, data, r.demo, r.owner)
    if (!checked.problems.length && checked.segments)
      return {
        receipt: { via: "model", family: r.writer.family, model, attempts },
        segments: checked.segments,
      }
    problems = checked.problems.slice(0, 40)
    previous = data
  }
  return {
    receipt: {
      via: "deterministic",
      reason: "invalid",
      family: r.writer.family,
      model,
      attempts,
      problems,
      draft: previous,
    },
  }
}

// Reuse a saved script for the same brief. A new script would be new paid
// narration, so a rerender must never ask the writer again.
export async function showScript(brief: Brief, output: string, r: ShowRequest) {
  const file = join(output, "script.json")
  const digest = key(
    "show-script",
    brief.items.map((i) => [i.n, i.section, i.spoken]),
    r.demo,
    r.owner,
  )
  if (existsSync(file)) {
    try {
      const saved = JSON.parse(readFileSync(file, "utf8")) as ShowScript & { brief: string }
      if (
        saved.brief === digest &&
        (!saved.segments ||
          !checkShow(
            brief,
            { segments: saved.segments.map((say, i) => ({ n: brief.items[i].n, say })) },
            r.demo,
            r.owner,
          ).problems.length)
      )
        return { receipt: saved.receipt, ...(saved.segments ? { segments: saved.segments } : {}) }
    } catch {
      /* A truncated write is not a script. */
    }
  }
  const script = await writeShow(brief, r)
  atomic(file, JSON.stringify({ brief: digest, ...script }, null, 2) + "\n")
  return script
}

// ---- Captions ----------------------------------------------------------------

// Captions show the words the host says, with the brief's own digits where the
// card used them ("$12", "11:35", "December 18"). origin[k] is the index in
// the spoken clip whose timing caption unit k takes.
export function captionText(spoken: string, item: BriefItem, date: string) {
  const facts = factsOf(item.spoken + " " + item.card, date)
  const { matched } = coverage(spoken, facts)
  const spans: { start: number; end: number; text: string }[] = []
  for (const { fact, start, end } of matched) {
    if (!fact.written) continue
    let stop = end,
      text = fact.written
    const unit = /^\s+(dollars?|bucks|cents|percent|degrees|[ap]\.? ?m\.?(?=[\s,.!?;]|$))/i.exec(
      spoken.slice(stop),
    )
    if (unit) {
      const said = unit[1].toLowerCase()
      const money = /^(?:dollars?|bucks|cents)$/.test(said) && fact.unit === "money"
      const same =
        (fact.unit === "time" && /^[ap]/.test(said) && fact.suffix) ||
        (fact.unit === "percent" && said === "percent") ||
        (fact.unit === "degrees" && said === "degrees" && fact.suffix)
      if (money || same) {
        stop += unit[0].length
        if (same) text += fact.suffix!
      }
    }
    if (/^\s+cents\b/i.test(spoken.slice(stop))) stop += /^\s+cents/i.exec(spoken.slice(stop))![0].length
    spans.push({ start, end: stop, text })
  }
  // A day after a month name reads as digits too.
  for (const p of numberParts(spoken)) {
    const before = spoken.slice(0, p.start).trimEnd().split(/\s+/).at(-1)?.toLowerCase() ?? ""
    if (months.includes(before) && p.value >= 1 && p.value <= 31)
      spans.push({ start: p.start, end: p.end, text: String(p.value) })
  }
  spans.sort((a, b) => a.start - b.start || b.end - a.end)
  let text = "",
    at = 0
  const origin: number[] = []
  for (const s of spans) {
    if (s.start < at) continue
    for (; at < s.start; at++) {
      text += spoken[at]
      origin.push(at)
    }
    text += s.text
    for (let k = 0; k < s.text.length; k++) origin.push(s.start)
    at = s.end
  }
  for (; at < spoken.length; at++) {
    text += spoken[at]
    origin.push(at)
  }
  return { text, origin }
}
// WebVTT for a written show. Measured onsets of the spoken words carry over
// to the caption text through each unit's origin.
export function showCaptions(
  brief: Brief,
  clips: string[],
  owners: number[],
  times: Timings[],
  marks?: (number[] | null | undefined)[],
) {
  requireThat(clips.length === owners.length, "bad-input")
  const lines = clips.map((clip, i) => captionText(clip, brief.items[owners[i]], brief.date))
  const measured = lines.map(({ origin }, i) => {
    const m = marks?.[i]
    return m ? origin.map((o) => m[o]) : null
  })
  return captions(
    lines.map((l) => l.text),
    times,
    measured,
  )
}
export const tagCount = (segments: string[]) => {
  const all = segments.flatMap(tagsIn)
  return { total: all.length, distinct: [...new Set(all)] }
}
