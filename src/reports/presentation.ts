import type { Brief } from "../../spec/contracts.ts"
import { requireThat } from "../core/util.ts"
import { untagged } from "./expression.ts"

export type Timings = { start: number; end: number }
const clusters = new Intl.Segmenter("en", { granularity: "grapheme" })
const width = (cluster: string) =>
  /[\p{Extended_Pictographic}\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(
    cluster,
  )
    ? 2.45
    : /[MW@%&]/.test(cluster)
      ? 1.75
      : /[A-Z]/.test(cluster)
        ? 1.3
        : 1
export const units = (value: string) =>
  Array.from(clusters.segment(value), (x) => width(x.segment)).reduce((n, c) => n + c, 0)

// Keep the source text recoverable byte for byte, including whitespace. Prefer
// sentence breaks near the center over an orphan or an arbitrary character.
export function parts(value: string, limit = 242) {
  const pieces = Array.from(clusters.segment(value), (g) => g.segment)
  const prefix = [0]
  for (const piece of pieces) prefix.push(prefix.at(-1)! + width(piece))
  const pages: string[] = []
  let first = 0
  while (prefix.at(-1)! - prefix[first] > limit) {
    const remaining = prefix.at(-1)! - prefix[first]
    const desired = remaining / Math.ceil(remaining / limit)
    let best = first + 1,
      loss = Infinity
    for (let end = first + 1; end < pieces.length; end++) {
      const used = prefix[end] - prefix[first]
      if (used > limit) break
      if (used < desired * 0.6) continue
      const space = /\s/u.test(pieces[end - 1])
      const punctuation = /[.?!。！？]/u.test(pieces[end - (space ? 2 : 1)])
      const soft = /[,·—，]/u.test(pieces[end - (space ? 2 : 1)])
      const penalty =
        punctuation && (space || /[。！？]/u.test(pieces[end - 1]))
          ? 0
          : space && soft
            ? 0.1
            : space
              ? 0.21
              : 0.83
      const cost = Math.abs(used - desired) / limit + penalty
      if (cost < loss) {
        loss = cost
        best = end
      }
    }
    pages.push(pieces.slice(first, best).join(""))
    first = best
  }
  pages.push(pieces.slice(first).join(""))
  return pages
}
export function screens(brief: Brief) {
  return brief.items.flatMap((item, index) => {
    const pages = parts(item.card)
    return pages.map((text, page) => ({
      index,
      page,
      total: pages.length,
      text: text.trim(),
      id: "card-" + item.n + (page ? "-" + (page + 1) : ""),
    }))
  })
}
export type Screen = ReturnType<typeof screens>[number]
// Literal brackets would read as voice direction. Speak them as parentheses.
const spoken = (text: string) =>
  text
    .replaceAll("[", "(")
    .replaceAll("]", ")")
    .replaceAll(" · ", ", ")
    .replaceAll("°", " degrees ")
    .replace(/(high of |low of )(\d+)(?=\.)/gi, "$1$2 degrees")
// voiced, when given, is one written show segment per story (plain words,
// cues removed). It already carries the opening, so none is added.
export function narration(brief: Brief, demo: boolean, voiced?: readonly string[]) {
  const frames = screens(brief)
  const clips: string[] = [],
    owners: number[] = []
  requireThat(!voiced || voiced.length === brief.items.length, "bad-input")
  const mapped = frames.map((frame) => {
    const item = brief.items[frame.index]
    if (voiced) {
      if (!frame.page) {
        untagged(voiced[frame.index])
        clips.push(voiced[frame.index])
        owners.push(frame.index)
      }
      return clips.length - 1
    }
    // A separate approved voice rendering remains intact. If the two
    // renderings match we can measure the exact boundary for every page.
    if (!frame.page || item.spoken === item.card) {
      clips.push(spoken(item.spoken === item.card ? frame.text : item.spoken))
      owners.push(frame.index)
    }
    return clips.length - 1
  })
  requireThat(clips.length && clips.every((c) => c.trim()), "bad-input")
  const opening = voiced ? "" : demo ? "Good morning. This is a sample edition. " : "Good morning. "
  clips[0] = opening + clips[0]
  const timings = (times: Timings[]) => {
    requireThat(
      times.length === clips.length &&
        times.every(
          (t, i) => Number.isFinite(t.end) && t.start === (times[i - 1]?.end ?? 0) && t.end > t.start,
        ),
      "partial",
    )
    const pageTimes = mapped.map((which, i) => {
      const { start, end } = times[which],
        current = frames[i]
      if ((!current.page && mapped[i + 1] !== which) || (current.page && mapped[i - 1] !== which))
        return { start, end }
      const first = i - current.page
      const weights = frames.slice(first, first + current.total).map((f) => units(f.text))
      const sum = (v: number[]) => v.reduce((a, b) => a + b, 0)
      const at = (n: number) =>
        n === 0
          ? start
          : n === current.total
            ? end
            : start + ((end - start) * sum(weights.slice(0, n))) / sum(weights)
      return { start: at(current.page), end: at(current.page + 1) }
    })
    const timeline = frames.flatMap((f, i) =>
      f.page ? [] : [{ start: pageTimes[i].start, end: pageTimes[i + f.total - 1].end }],
    )
    return { timeline, pageTimes }
  }
  // owners[i] is the story behind clip i. The greeting is opening.length
  // characters at the start of the first clip.
  return { frames, clips, timings, owners, greeting: opening.length }
}

const stamp = (s: number) => new Date(Math.round(1000 * s)).toISOString().slice(11, 23)
const escapeText = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
// marks[i], when present, holds the measured start time of every UTF-16 unit
// of clips[i]. Without it, lines share the clip time by length.
export function captions(clips: string[], times: Timings[], marks?: (number[] | null | undefined)[]) {
  requireThat(clips.length === times.length && (!marks || marks.length === clips.length), "bad-input")
  const lines = clips.flatMap((text, i) => {
    untagged(text)
    const { start, end } = times[i]
    const measured = marks?.[i]
    requireThat(!measured || measured.length === text.length, "bad-input")
    // Collapse whitespace while remembering where each unit came from.
    let flat = ""
    const from: number[] = []
    for (let k = 0; k < text.length; k++) {
      if (/\s/.test(text[k]) && (!flat || /\s/.test(text[k + 1] ?? " "))) continue
      flat += /\s/.test(text[k]) ? " " : text[k]
      from.push(k)
    }
    const captions = parts(flat, 78)
    const total = captions.join("").length
    let count = 0
    // A line boundary is the measured onset of its first visible character.
    const at = (n: number, skip = 0) => {
      const exact = measured?.[from[n + skip]]
      return exact !== undefined && exact >= start && exact <= end
        ? exact
        : start + ((end - start) * n) / total
    }
    return captions.map((line, n) => {
      const lead = line.length - line.trimStart().length
      const begin = n === 0 ? start : at(count, lead)
      count += line.length
      const next = captions[n + 1] ?? ""
      const to = n === captions.length - 1 ? end : at(count, next.length - next.trimStart().length)
      return stamp(begin) + " --> " + stamp(to) + "\n" + escapeText(line.trim()) + "\n"
    })
  })
  return "WEBVTT\n\n" + lines.join("\n") + "\n"
}
