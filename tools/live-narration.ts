// Shared setup for live narration from the command line. The assistant's voice
// chain comes from config/assistant/narration.json. Supply the ElevenLabs key as a
// 0600 file in ELEVENLABS_API_KEY_FILE. The realtime proxy joins the chain
// only when ATTACHE_REALTIME_URL and ATTACHE_REALTIME_KEY_FILE are both set.
import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { Brief, BriefItem } from "../spec/contracts.ts"
import { Store } from "../src/core/store.ts"
import { ManualClock, key, requireThat } from "../src/core/util.ts"
import { Http, fileSecrets } from "../src/adapters/http.ts"
import { studioNarrator, studioVoice } from "../src/adapters/studio-voice.ts"

export function liveNarrator(target: string, brief: Brief, at: number) {
  const config = studioVoice.parse(
    JSON.parse(
      readFileSync(
        process.env.ATTACHE_NARRATION ?? new URL("../config/assistant/narration.json", import.meta.url),
        "utf8",
      ),
    ),
  )
  const realtimeBase = process.env.ATTACHE_REALTIME_URL,
    realtimeKey = process.env.ATTACHE_REALTIME_KEY_FILE,
    elevenKey = process.env.ELEVENLABS_API_KEY_FILE
  const chain = config.chain.filter((l) => l.via !== "cli-proxy" || (realtimeBase && realtimeKey))
  requireThat(chain.length, "missing-capability", "Configure ELEVENLABS_API_KEY_FILE or the realtime proxy.")
  const secrets = fileSecrets({
    ...(elevenKey ? { elevenlabs: elevenKey } : {}),
    ...(realtimeKey ? { realtime: realtimeKey } : {}),
  })
  // Receipts persist beside the take, so a lost paid response is never resent.
  const store = new Store(join(target, "narration.db"), new ManualClock(at))
  const voice = studioNarrator({
    root: target,
    zone: brief.zone,
    date: brief.date,
    store,
    choice: { chain },
    licensed: elevenKey
      ? new Http(process.env.ELEVENLABS_API_URL ?? "https://api.elevenlabs.io", async (s) => ({
          "xi-api-key": await secrets("elevenlabs", s),
        }))
      : undefined,
    realtime:
      realtimeBase && realtimeKey
        ? { base: realtimeBase, credential: (s) => secrets("realtime", s) }
        : undefined,
    eligible: () => {},
  })
  return { voice, store, chain }
}

// Characters submitted to the paid voice on this store's day, and the cost
// the service reported for them.
export function billed(store: Store, date: string) {
  const rows = store.rows<{ units: number; billed?: number; hash?: string }>("studio-take", { group: date })
  const done = rows.filter((r) => r.data.hash)
  return {
    requests: done.length,
    submitted: done.reduce((n, r) => n + r.data.units, 0),
    reported: done.reduce((n, r) => n + (r.data.billed ?? 0), 0),
  }
}

// A written Markdown morning report as a brief, for comparing shows. Each
// paragraph is one story. Links leave the words and become the story's links.
export function markdownBrief(markdown: string, date: string, zone: string): Brief {
  const items: BriefItem[] = []
  let heading = "",
    first = true
  for (const block of markdown.split(/\n\s*\n/)) {
    const text = block.trim()
    if (!text || /^# /.test(text)) continue
    if (/^## /.test(text)) {
      heading = text.replace(/^##\s*/, "")
      continue
    }
    const links = [...text.matchAll(/\]\((https?:[^)\s]+)\)/g)].map((m) => m[1])
    const card = text
      .replace(/\[[^\]]*\]\([^)]*\)/g, "")
      .replace(/[\p{Extended_Pictographic}\u{FE0F}]/gu, "")
      .replace(/(?:\s*·\s*)+$/u, "")
      .replace(/\s+/g, " ")
      .trim()
    if (!card) continue
    const section: BriefItem["section"] = first
      ? "headline"
      : /°|weather|forecast/i.test(card)
        ? "today"
        : /finished|made|ready/i.test(heading)
          ? "made"
          : "loose-ends"
    first = false
    items.push({
      n: items.length + 1,
      key: key("story", date, items.length),
      section,
      factHash: key(card),
      evidence: [],
      spoken: card,
      card,
      links: links.slice(-1),
      sensitivity: "owner",
    })
  }
  requireThat(items.length, "bad-input", "The report has no paragraphs.")
  return {
    id: key("report", date, markdown),
    date,
    zone,
    fromCutoff: date + "T00:00:00Z",
    through: date + "T12:00:00Z",
    revision: 1,
    items,
    sections: Object.fromEntries(items.map((i) => [i.section, "present"])),
  }
}
