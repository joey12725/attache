import { requireThat, sha } from "../core/util.ts"
import type { Timings } from "./presentation.ts"
export const fps = 24
export type Animation = { rate: number; faces: string; offsets: number[]; intro: number; signoff: number }

// Mono signed 16-bit PCM. Level gates follow each clip's own speech level.
// The outer gate ignores room tone. Relative local dips articulate syllables
// even in a loud sentence. A blink is independent of the speaking pose.
export function performanceTrack(
  raw: Buffer,
  rate: number,
  pages: Timings[],
  demo: boolean,
  signoff = true,
): Animation {
  requireThat(pages.length && raw.length % 2 === 0 && Number.isInteger(rate) && rate >= 8000 && rate <= 96000)
  const length = pages.at(-1)!.end
  requireThat(
    length > 0 && Number.isFinite(length) && Math.abs(raw.length / 2 / rate - length) < 0.01,
    "partial",
  )
  const total = Math.ceil(length * fps)
  const level = Array.from({ length: total }, (_, i) => {
    const first = Math.floor((i * rate) / fps),
      last = Math.min(raw.length / 2, Math.floor(((i + 1) * rate) / fps))
    let power = 0
    for (let k = first; k < last; k++) power += raw.readInt16LE(2 * k) ** 2
    return Math.sqrt(power / Math.max(1, last - first))
  })
  const ranges = pages.map(({ start, end }) => {
    const sample = level.slice(Math.floor(start * fps), Math.ceil(end * fps)).sort((a, b) => a - b)
    return Math.max(120, sample[Math.floor(sample.length * 0.92)] ?? 0)
  })
  let seed = parseInt(sha(raw).slice(0, 8), 16)
  const rand = () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    return seed / 2 ** 32
  }
  let blink = Math.round(fps * (1.85 + rand())),
    lastChange = -2,
    open = false,
    page = 0
  const intro = Math.min(demo ? 2.36 : 1.23, pages[0].end * 0.32)
  const goodbye =
    signoff && length > intro + 3 ? length - Math.min(0.84, (length - pages.at(-1)!.start) * 0.22) : length
  const offsets: number[] = []
  let faces = ""
  for (let i = 0; i < total; i++) {
    const t = i / fps
    while (page + 1 < pages.length && t >= pages[page + 1].start) page++
    if (i >= blink + 3) blink = i + Math.round(fps * (2.9 + rand() * 3.5))
    const elapsed = t - pages[page].start
    const band = ranges[page],
      rms = 0.23 * (level[i - 1] ?? 0) + 0.54 * level[i] + 0.23 * (level[i + 1] ?? 0)
    const local = Math.max(...level.slice(Math.max(0, i - 4), i + 5))
    const limit = Math.max(95, band * (open ? 0.09 : 0.15), local * (open ? 0.3 : 0.39))
    const next = rms >= limit && level[i] > Math.max(70, band * 0.048)
    if (next !== open && (i - lastChange >= 2 || level[i] < 20)) {
      lastChange = i
      open = next
    }
    const closed = i >= blink && i < blink + 3 && elapsed > 0.2 && t < goodbye
    faces += String((closed ? 2 : 0) + (open ? 1 : 0))
    const age = t < intro ? t : t >= goodbye ? t - goodbye : page ? elapsed : t - intro
    const breath = 3.8 * Math.sin(t * 1.86) + 1.8 * Math.sin(t * 3.9)
    const settle = age < 0.65 ? 25 * Math.exp(-8.6 * age) * Math.cos(13 * age) : 0
    offsets.push(Math.round(breath + settle - Math.min(1, rms / band) * 3))
  }
  return { rate: fps, faces, offsets, intro, signoff: goodbye }
}
