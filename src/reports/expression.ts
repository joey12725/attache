import type { BriefItem } from "../../spec/contracts.ts"
import { requireThat } from "../core/util.ts"
import type { Pose } from "./stage.ts"

// Bracketed performance cues for a voice that reads them as direction rather
// than words. The show writer chooses its own tags (see script.ts). This
// small vocabulary serves only the deterministic fallback used when the
// writer fails. Whispering is excluded there: the alarm must stay intelligible.
export const vocabulary = [
  "warm",
  "cheerful",
  "excited",
  "laughs",
  "sighs",
  "softly",
  "serious",
  "short pause",
] as const
export type Tag = (typeof vocabulary)[number]
type Mood = "urgent" | "sensitive" | "playful" | "warm" | "gloomy"

// Any bracket pair is a cue, never words: approved clips have their literal
// brackets turned into parentheses before they reach a voice. A cue is
// written as "[tag] " before the words it colours, or as " [tag]" closing a
// clip. Removing exactly those spans restores the plain words character for
// character.
const cue = "\\[[^\\[\\]\\n]{1,60}\\]"
const written = new RegExp(cue + " |(?:^| )" + cue + "$", "g")
const anywhere = /[[\]]/
export const stripTags = (text: string) => text.replace(written, "")
export const tagged = (text: string) => anywhere.test(text)
export const tagsIn = (text: string) => [...text.matchAll(new RegExp(cue, "g"))].map((m) => m[0].slice(1, -1))
export function untagged(text: string) {
  requireThat(!tagged(text), "bad-input", "Performance cues cannot reach captions or screens.")
  return text
}

// Stage poses already encode the story's tone. Urgent and sensitive stories
// outrank everything else, exactly as in the pose choice.
const tones: Partial<Record<Pose, [Tag, Mood]>> = {
  warning_sign: ["serious", "urgent"],
  reassuring: ["softly", "sensitive"],
  big_laugh: ["laughs", "playful"],
  gift_box: ["excited", "playful"],
  concert_tickets: ["excited", "playful"],
  headphones_vibe: ["cheerful", "playful"],
  popcorn_remote: ["cheerful", "playful"],
  heart_hands: ["warm", "warm"],
  umbrella: ["sighs", "gloomy"],
  cozy_blanket: ["sighs", "gloomy"],
}
export type Direction = { pose: Pose; section: BriefItem["section"] }
export type Cue = { clip: number; at: number; tag: Tag; mood: Mood | "opening" }

const abbreviation = /(?:^|\s)(?:[A-Z][a-z]?|Mr|Mrs|Ms|Dr|St|Ave|No|vs|etc|[ap]\.m|e\.g|i\.e)\.$/
// Candidate positions are sentence starts only. A cue never lands inside a
// phrase, a number, a time or an address.
export function sentenceStarts(text: string, from = 0) {
  const starts: number[] = []
  if (/^[A-Z“"‘']/.test(text.slice(from))) starts.push(from)
  for (const m of text.slice(from).matchAll(/[.!?][”"’)]?\s+(?=[A-Z“"‘])/g)) {
    const end = from + m.index + 1
    if (abbreviation.test(text.slice(Math.max(from, end - 6), end))) continue
    starts.push(from + m.index + m[0].length)
  }
  return starts
}
const numeric = (sentence: string) => /[\d$€£]/.test(sentence.split(/\s+/).slice(0, 4).join(" "))
const sentenceAt = (text: string, at: number) => text.slice(at).split(/(?<=[.!?])\s/)[0]

// Choose sparing cues from the show's existing direction. Urgent and sensitive
// stories always receive their delivery. Lighter moods are rationed, never
// repeat back to back and never follow a serious story directly.
export function perform(clips: string[], owners: Direction[], greeting = 0) {
  requireThat(clips.length === owners.length && clips.length > 0, "bad-input")
  for (const clip of clips) untagged(clip)
  const allowance = Math.max(1, Math.ceil(clips.length / 4))
  const cues: Cue[] = []
  let light = 0,
    last: Tag | undefined,
    serious = false
  if (greeting > 0 && /^[A-Z]/.test(clips[0])) cues.push({ clip: 0, at: 0, tag: "warm", mood: "opening" })
  clips.forEach((text, clip) => {
    const tone = tones[owners[clip].pose]
    const from = clip === 0 ? greeting : 0
    const wasSerious = serious
    serious = tone?.[1] === "urgent" || tone?.[1] === "sensitive"
    if (!tone) return
    const [tag, mood] = tone
    if (!serious && (wasSerious || light >= allowance || tag === last)) return
    const starts = sentenceStarts(text, from)
    // Serious delivery covers the whole story from its first sentence.
    const at = serious ? starts[0] : starts.find((s) => !numeric(sentenceAt(text, s)))
    if (at === undefined || cues.some((c) => c.clip === clip && c.at === at)) return
    cues.push({ clip, at, tag, mood })
    last = tag
    if (!serious) light++
    if (mood === "urgent") {
      const next = starts.find((s) => s > at && !numeric(sentenceAt(text, s)))
      if (next !== undefined) cues.push({ clip, at: next, tag: "short pause", mood })
    }
  })
  const script = clips.map((text, clip) => {
    let out = text
    for (const cue of cues.filter((c) => c.clip === clip).sort((a, b) => b.at - a.at))
      out = out.slice(0, cue.at) + "[" + cue.tag + "] " + out.slice(cue.at)
    requireThat(stripTags(out) === text, "conflict")
    return out
  })
  return { script, cues }
}

// The text actually submitted for one clip, with an origin for every UTF-16
// unit: the index in the approved clip, or -1 inside a cue. Literal square
// brackets in the approved words are sent as parentheses so a story can never
// smuggle a cue in. The approved clip remains the reference.
export function submission(clip: string, script: string | undefined, expressive: boolean) {
  const source = expressive && script !== undefined ? script : clip
  requireThat(stripTags(source) === clip, "conflict")
  const origin: number[] = []
  let text = "",
    plain = 0
  const spans = expressive ? [...source.matchAll(written)].map((m) => [m.index, m.index + m[0].length]) : []
  for (let i = 0; i < source.length; i++) {
    const inside = spans.some(([a, b]) => i >= a && i < b)
    const ch = source[i]
    text += inside ? ch : expressive ? ch.replace("[", "(").replace("]", ")") : ch
    origin.push(inside ? -1 : plain++)
  }
  requireThat(plain === clip.length, "conflict")
  return { text, origin }
}
const same = (a: string, b: string) => a === b || (a === "(" && b === "[") || (a === ")" && b === "]")

// Map provider character timing back to the approved clip. The service may
// report the submitted text including cues, or the text with cues omitted.
// Either way every approved character must be accounted for exactly once.
export function alignToClip(
  clip: string,
  sent: { text: string; origin: number[] },
  characters: string[],
  starts: number[],
) {
  requireThat(characters.length === starts.length, "partial")
  const joined = characters.join("")
  // Variants: cues reported verbatim, cues omitted, or cue words omitted
  // with their trailing space still reported. A reported cue unit maps to -1.
  const omit = (keepSpace: boolean) => {
    let text = ""
    const origin: number[] = []
    for (let i = 0; i < sent.text.length; i++) {
      const cueSpace = sent.origin[i] < 0 && keepSpace && sent.text[i] === " " && sent.text[i - 1] === "]"
      if (sent.origin[i] < 0 && !cueSpace) continue
      text += sent.text[i]
      origin.push(sent.origin[i])
    }
    return { text, origin }
  }
  const match = [sent, omit(false), omit(true)].find((v) => v.text === joined)
  requireThat(match, "partial", "The voice alignment does not match the approved words.")
  const origin = match.origin
  const times = new Array<number>(clip.length).fill(NaN)
  let offset = 0
  characters.forEach((element, n) => {
    const units = origin.slice(offset, offset + element.length)
    offset += element.length
    if (units.every((u) => u < 0)) return
    requireThat(
      units.every((u) => u >= 0),
      "partial",
    )
    for (let k = 0; k < units.length; k++) {
      requireThat(same(element[k], clip[units[k]]), "partial")
      times[units[k]] = starts[n]
    }
  })
  requireThat(
    times.every((t, i) => Number.isFinite(t) && t >= (times[i - 1] ?? 0)),
    "partial",
  )
  return times
}
