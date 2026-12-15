// Delivery direction for a voice that is steered by words, not tags.
//
// ElevenLabs performs bracketed audio tags. The proxy's GPT-Live voices
// (glimmer and friends) read brackets as words or drop them, but follow
// spoken-style direction in their session instructions. This turns the
// model-written tagged script into per-segment notes a voice actor could
// follow: tone and energy from each tag, laughs and sighs as actions placed
// against the script's own words, pauses, and the words the writer chose to
// stress. The spoken text is the approved clip, unchanged. The notes quote
// only words already in that clip, so they can never introduce a fact.
import { requireThat } from "../core/util.ts"
import { stripTags, tagsIn } from "./expression.ts"
import { assistantName, ownerName } from "../core/names.ts"

type Kind = "tone" | "sound" | "pause"
type Reading = { kind: Kind; say: string }

// How each common tag sounds, written as direction. Anything the writer coins
// that is not listed still becomes a plain tone note.
const lexicon: Record<string, Reading> = {
  warm: { kind: "tone", say: "warm and friendly, a smile in the voice, relaxed pace" },
  bright: { kind: "tone", say: "bright and upbeat, lift the energy and pitch a little" },
  cheerful: { kind: "tone", say: "cheerful and lively, a little quicker, smiling" },
  excited: { kind: "tone", say: "excited, faster and higher energy, real enthusiasm" },
  pleased: { kind: "tone", say: "quietly pleased, satisfied, a small smile" },
  playful: { kind: "tone", say: "playful and light, a grin in the voice" },
  mischievously: { kind: "tone", say: "mischievous, conspiratorial, a sly grin" },
  dry: { kind: "tone", say: "dry and understated, deadpan, slightly slower, let the irony sit" },
  deadpan: { kind: "tone", say: "flat deadpan, no smile, even pitch" },
  sarcastic: { kind: "tone", say: "lightly sarcastic, wry, never mean" },
  wry: { kind: "tone", say: "wry and knowing, a half smile" },
  "matter of fact": { kind: "tone", say: "plain and matter-of-fact, even and brisk, no performance" },
  focused: { kind: "tone", say: "focused and businesslike, steady and clear, a little lower" },
  serious: { kind: "tone", say: "serious and steady, lower and slower, no smile, no jokes" },
  thoughtful: { kind: "tone", say: "thoughtful, unhurried, a touch slower, like thinking it through" },
  curious: { kind: "tone", say: "curious, a light upward lift, interested" },
  gentle: { kind: "tone", say: "gentle and quiet, softer and slower, careful" },
  softly: { kind: "tone", say: "soft and quiet, slower, close to the microphone" },
  reassuring: { kind: "tone", say: "calm and reassuring, slow and even" },
  whispers: { kind: "tone", say: "drop to a near whisper, still clear" },
  encouraging: { kind: "tone", say: "encouraging and supportive, warm lift" },
  relieved: { kind: "tone", say: "relieved, an easy exhale in the voice" },
  amused: { kind: "tone", say: "amused, a smile you can hear" },
  laughs: { kind: "sound", say: "a short, genuine laugh" },
  laughing: { kind: "sound", say: "a short, genuine laugh" },
  chuckles: { kind: "sound", say: "a soft, brief chuckle" },
  giggles: { kind: "sound", say: "a quick light giggle" },
  sighs: { kind: "sound", say: "a small audible sigh" },
  exhales: { kind: "sound", say: "a short audible exhale" },
  "clears throat": { kind: "sound", say: "a quick throat clear" },
  "short pause": { kind: "pause", say: "a short beat of silence, about half a second" },
  pause: { kind: "pause", say: "a beat of silence, about half a second" },
  "long pause": { kind: "pause", say: "a full pause, about a second of silence" },
}
const sound =
  /\b(?:laugh|laughs|laughing|chuckles?|giggles?|sighs?|exhales?|inhales?|clears throat|gasps?|snorts?|scoffs?|groans?|hums?|yawns?)\b/
export function readTag(tag: string): Reading {
  const t = tag.trim().toLowerCase()
  if (lexicon[t]) return lexicon[t]
  if (/\bpause\b/.test(t)) return { kind: "pause", say: "a short beat of silence" }
  if (sound.test(t)) return { kind: "sound", say: "an audible " + t + ", brief and natural" }
  return { kind: "tone", say: t }
}

const words = (text: string) => text.split(/\s+/).filter(Boolean)
// A short, exact quotation of the clip to anchor a note.
const opening = (text: string, n = 5) => {
  const w = words(text)
  return w.slice(0, n).join(" ") + (w.length > n ? " …" : "")
}
const closing = (text: string, n = 5) => {
  const w = words(text)
  return (w.length > n ? "… " : "") + w.slice(-n).join(" ")
}

export type DeliveryNote = { at: number; kind: Kind | "stress" | "beat"; note: string }
export type Delivery = { text: string; notes: DeliveryNote[]; tags: string[] }

// The spoken text and its direction for one tagged segment.
export function delivery(script: string): Delivery {
  const text = stripTags(script)
  requireThat(!/[[\]]/.test(text), "bad-input", "Unwritten cue in the script.")
  const notes: DeliveryNote[] = []
  // Walk the script, keeping each tag's position in the plain text.
  const cue = /\[([^[\]\n]{1,60})\] ?|(?:^| )\[([^[\]\n]{1,60})\]$/g
  let plain = 0,
    last = 0
  for (const m of script.matchAll(cue)) {
    plain += m.index - last
    last = m.index + m[0].length
    const tag = (m[1] ?? m[2]).trim()
    const r = readTag(tag)
    const after = text.slice(plain).trim(),
      before = text.slice(0, plain).trim()
    let note: string
    if (r.kind === "tone")
      note = after
        ? 'From "' + opening(after) + '": ' + r.say + "."
        : 'At the end, "' + closing(before) + '": ' + r.say + "."
    else if (!after) note = 'Right after "' + closing(before) + '", ' + r.say + ", then stop."
    else if (!before) note = 'Before the first words, "' + opening(after) + '", ' + r.say + "."
    else note = 'Between "' + closing(before, 4) + '" and "' + opening(after, 4) + '", ' + r.say + "."
    notes.push({ at: plain, kind: r.kind, note })
  }
  // Punctuation the writer used as direction.
  // A word in capitals is the one to lean on. Spelled letters ("U C L A")
  // are single capitals and never match.
  for (const m of text.matchAll(/\b[A-Z]{2,}\b/g))
    notes.push({ at: m.index, kind: "stress", note: 'Lean on the word "' + m[0].toLowerCase() + '".' })
  for (const m of text.matchAll(/(?:…|\.\.\.)(?=\s+\S)/g))
    notes.push({
      at: m.index,
      kind: "beat",
      note: 'Let the ellipsis after "' + closing(text.slice(0, m.index), 4) + '" be a real, unhurried beat.',
    })
  notes.sort((a, b) => a.at - b.at)
  return { text, notes, tags: tagsIn(script) }
}

// Session instructions for one segment. The narrator reads exactly the
// approved words. The notes shape how, and are never spoken.
export const narratorRole = () =>
  `You are ${assistantName()}, recording one segment of a morning show as narration for ${ownerName()}. ` +
  "The user message contains the script. Speak the script aloud exactly as written, word for word, from its first word to its last, in American English. " +
  "Start with the script's first word. Do not acknowledge, answer, greet, introduce, comment, ask or add anything before or after it: no 'sure', no 'okay', no 'mm-hmm'. Then stop."
export function instructions(d: Delivery | undefined) {
  if (!d || !d.notes.length)
    return narratorRole() + " Read it in a warm, dry, lively voice, as a person, not an announcer."
  return [
    narratorRole(),
    "",
    "Perform it like a voice actor following a director's notes. Never say the notes or anything in them aloud; quoted words are only there to show you where each note applies.",
    "Make the changes audible: shift tone, energy, pitch and pace at each marked point; take real pauses; actually make the laughs and sighs as sounds, not words.",
    "",
    "Director's notes, in script order:",
    ...d.notes.map((n, i) => i + 1 + ". " + n.note),
  ].join("\n")
}
