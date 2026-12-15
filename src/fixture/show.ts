import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"
import type { Brief } from "../../spec/contracts.ts"
import { atomic } from "../core/files.ts"
import { loadSettings } from "../core/settings.ts"
import { Store } from "../core/store.ts"
import { key, ManualClock, requireThat, sha } from "../core/util.ts"
import { Attention } from "../reports/attention.ts"
import { Compiler } from "../reports/compiler.ts"
import { Contacts } from "../reports/contacts.ts"
import { publicBrief } from "../reports/output.ts"
import { narration } from "../reports/presentation.ts"
import { showHTML } from "../reports/show.ts"
import { localSource, sourcePage } from "./sources.ts"
import { exampleInputs } from "./morning.ts"

export const sampleDate = "2026-12-14T12:00:00Z"
export function sampleSources(brief: Brief) {
  const sampleLinks: Record<string, string> = {},
    offlineSamples: Record<string, string> = {}
  for (const item of brief.items)
    for (const url of item.links) {
      const name = localSource(url)
      requireThat(name, "bad-input")
      const path = "sample-" + name + ".html"
      sampleLinks[url] = path
      offlineSamples[path] = sourcePage(name, item.card)
    }
  return { sampleLinks, offlineSamples }
}

// The quick player holds the same encoded sound and performance cues as
// the sample video. Never give the fixed recording to a live report.
// Recordings are optional: without them the player degrades to captions.
const asset = (name: string) => new URL("../../config/assistant/recordings/" + name, import.meta.url)
const player = z.object({
  recording: z.string(),
  audio: z.string(),
  track: z.object({
    rate: z.number().positive(),
    faces: z.string().regex(/^[0-3]+$/),
    offsets: z.array(z.int().min(-100).max(100)),
    intro: z.number().nonnegative(),
    signoff: z.number().positive(),
  }),
})
export function playback(brief: Brief) {
  if (!existsSync(asset("player.json")) || !existsSync(asset("edition.json"))) return undefined
  const { clips, timings } = narration(brief, true)
  const stamp = JSON.parse(readFileSync(asset("edition.json"), "utf8"))
  const {
    recording,
    audio: hash,
    track,
  } = player.parse(JSON.parse(readFileSync(asset("player.json"), "utf8")))
  requireThat(
    brief.through === new Date(sampleDate).toISOString() &&
      brief.date === sampleDate.slice(0, 10) &&
      key(stamp) === recording &&
      sha(JSON.stringify(clips)) === stamp.script,
    "conflict",
    "This sample’s script has changed.",
  )
  const audio = readFileSync(asset("player.m4a"))
  const { pageTimes: times } = timings(stamp.times)
  requireThat(
    sha(audio) === hash &&
      track.faces.length === Math.ceil(track.rate * times.at(-1)!.end) &&
      track.faces.length === track.offsets.length,
    "partial",
  )
  return { track, audio, times }
}

// A sample never changes the current edition, remembered contacts or any
// follow-up selection. Use a separate in-memory clock and evidence store.
export function sampleBrief() {
  const clock = new ManualClock(Date.parse(sampleDate)),
    store = new Store(":memory:", clock)
  try {
    const s = loadSettings()
    const compiler = new Compiler(
      new Attention(store, s.profile.timeZone, s.attention.maxOrdinaryDecisions),
      new Contacts(store, s.morning.contactCooldownDays),
    )
    return publicBrief(compiler.compile(exampleInputs(clock.now(), s.profile.timeZone)))
  } finally {
    store.close()
  }
}

export async function portableEdition(brief: Brief, owner: string, output: string, recorded = false) {
  const opts = { demo: true, compact: true, links: brief.items.map(() => ""), owner, ...sampleSources(brief) }
  const file = join(output, "morning-mobile.html")
  atomic(file, await showHTML(brief, recorded ? { ...opts, ...playback(brief) } : opts))
  return file
}
