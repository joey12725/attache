import { test } from "node:test"
import assert from "node:assert/strict"
import type { Brief, BriefItem } from "../spec/contracts.ts"
import { parts, units, narration, captions } from "../src/reports/presentation.ts"
import { showHTML } from "../src/reports/show.ts"

const brief = (...text: string[]): Brief => ({
  id: "example",
  date: "2026-12-14",
  fromCutoff: "2026-12-13T06:00:00Z",
  through: "2026-12-14T06:00:00Z",
  zone: "America/Menominee",
  sections: { today: "present" },
  revision: 1,
  items: text.map((card, i): BriefItem => ({
    card,
    spoken: card,
    n: i + 1,
    key: String(i),
    factHash: "fixture",
    section: "today",
    links: [],
    evidence: [],
    sensitivity: "owner",
  })),
})

test("long cards paginate by readable breaks without splitting words where a word boundary is available", () => {
  const samples = [
    "This morning the early train will use the north platform. ".repeat(10).trim(),
    "A family 👩‍👩‍👧‍👧 on the way to the cafe\u0301. ".repeat(23).trim(),
    "本日の展示は午後四時まで開催しています。".repeat(18),
    "W".repeat(801),
  ]
  for (const sample of samples) {
    const pages = parts(sample)
    assert.ok(pages.length > 1)
    assert.equal(pages.join(""), sample)
    assert.ok(
      pages.every((s) => units(s) <= 242.01 && s.trim() && !s.startsWith("\u0301") && !s.endsWith("\u200D")),
    )
    if (sample.includes(" ")) assert.ok(pages.slice(0, -1).every((p) => p.endsWith(" ")))
  }
})
test("each extra frame keeps the same number, item route and original note and maps exactly to measured audio", async () => {
  const data = brief("First", "Every sentence says something useful. ".repeat(14).trim(), "Last")
  const { frames, clips, timings } = narration(data, false)
  const times = clips.map((_, i) => ({ start: i * 5, end: (i + 1) * 5 }))
  const { timeline, pageTimes } = timings(times)
  assert.equal(timeline.length, 3)
  assert.equal(timeline[1].start, 5)
  assert.equal(timeline[1].end, timeline[2].start)
  assert.equal(timeline[2].end, clips.length * 5)
  assert.deepEqual(pageTimes, times)
  const links = data.items.map((i) => "https://demo.invalid/show/" + i.n)
  const html = await showHTML(data, { links, times: pageTimes })
  assert.equal(html.match(/<article /g)?.length, frames.length)
  assert.equal(html.match(/data-item="2"/g)?.length, frames.length - 2)
  assert.equal(html.match(/href="https:\/\/demo.invalid\/show\/2"/g)?.length, frames.length - 2)
  assert.equal(html.match(/id="note-2"/g)?.length, 1)
  assert.ok(html.includes("card-2-2"))
  assert.ok(html.includes(data.items[1].card))
  await assert.rejects(showHTML(data, { links, times: timeline }))
  assert.throws(() => timings([{ start: 0, end: 1 }]))
})
test("distinct approved wording is narrated intact and aligned to its own card across all pages", () => {
  const data = brief(
    "First",
    "The first detailed story. ".repeat(18),
    "Short",
    "The next detailed story. ".repeat(18),
  )
  data.items[1].spoken = "Brief first rendering."
  data.items[3].spoken = "Brief second rendering."
  const { frames, clips, timings } = narration(data, false)
  assert.deepEqual(clips, [
    "Good morning. First",
    "Brief first rendering.",
    "Short",
    "Brief second rendering.",
  ])
  const times = clips.map((_, i) => ({ start: i * 12, end: (i + 1) * 12 }))
  const { timeline, pageTimes } = timings(times)
  assert.deepEqual(timeline, times)
  assert.ok(pageTimes.length > timeline.length)
  for (const [i, t] of pageTimes.entries()) {
    const owner = timeline[frames[i].index]
    assert.ok(t.start >= owner.start && t.end <= owner.end && t.end > t.start)
    assert.equal(t.start, pageTimes[i - 1]?.end ?? 0)
  }
})
test("captions are contiguous, short, and cannot inject formatting or timing instructions", () => {
  const text = "The long name means <track> & a small arrow -->.\n\n".repeat(6)
  const vtt = captions(
    [text, "Next"],
    [
      { start: 0, end: 20 },
      { start: 20, end: 24.4 },
    ],
  )
  const cues = vtt.trim().split("\n\n").slice(1)
  assert.ok(cues.length > 3)
  let previous = "00:00:00.000"
  for (const cue of cues) {
    const [timing, line, extra] = cue.split("\n")
    const [from, until] = timing.split(" --> ")
    assert.equal(from, previous)
    assert.ok(until > from && line.length < 106)
    assert.equal(extra, undefined)
    assert.doesNotMatch(line, /<|-->/)
    previous = until
  }
  assert.equal(previous, "00:00:24.400")
})
