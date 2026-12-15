import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, rmSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fakeLiveProxy } from "./helpers/gpt-live.ts"
import type { BriefItem } from "../spec/contracts.ts"
import { Store } from "../src/core/store.ts"
import { Http } from "../src/adapters/http.ts"
import { ManualClock, token } from "../src/core/util.ts"
import { studioNarrator, studioVoice } from "../src/adapters/studio-voice.ts"
import { approvedTake, recorded, sampleRecording, wav } from "../src/reports/recording.ts"
import { playback, sampleBrief } from "../src/fixture/show.ts"
import { fps, performanceTrack } from "../src/reports/performance.ts"
import { direct, expressions, sprite, highlight } from "../src/reports/stage.ts"
const signal = new AbortController().signal
function rig(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "attache-studio-"))
  const store = new Store(":memory:", new ManualClock(Date.parse("2026-12-14T13:03:00Z")))
  t.after(() => {
    store.close()
    rmSync(root, { recursive: true, force: true })
  })
  return {
    store,
    root,
    date: "2026-12-14",
    zone: "America/Menominee",
    eligible: () => {},
    realtime: { base: "https://realtime.invalid/v1", model: "gpt-live-1", credential: async () => token() },
  }
}
const samples = (seconds: number, rate = 24000) => {
  const pcm = Buffer.alloc(Math.round(rate * seconds) * 2)
  for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(Math.round(9200 * Math.sin(i * 0.05)), i)
  return pcm
}
test("the studio uses hand-authored poses, handles serious stories first, and escapes text before emphasis", () => {
  const items = [
    ["headline", "Coffee"],
    ["today", "clear with a high of 85"],
    ["today", "Leave by noon."],
    ["events", "The jazz trio is playing"],
    ["events", "Storm warning before the show."],
    ["reach-out", "The family is at the hospital"],
    ["made", "All done"],
    ["jobs", "19 fresh"],
  ].map(([section, card]) => ({ section, card }) as BriefItem)
  const roles = direct(items)
  assert.deepEqual(
    roles.map((r) => r.pose),
    [
      "coffee_mug",
      "sunny_shades",
      "tapping_watch",
      "headphones_vibe",
      "warning_sign",
      "reassuring",
      "gift_box",
      "tiny_server",
    ],
  )
  for (const { pose } of roles) {
    const images = expressions.map((e) => sprite(pose, e, "tv"))
    assert.ok(images.every((img) => img.toString("ascii", 8, 12) === "WEBP"))
    assert.equal(new Set(images.map((i) => i.toString("base64"))).size, 4)
  }
  assert.match(highlight("Leave by noon. <script>oops</script>"), /<mark>noon<\/mark>.*&lt;script&gt;/)
})
test("the animation follows sound and silence at 24 fps, blinks independently and is reproducible", () => {
  const quiet = Buffer.alloc(24000 * 2)
  const pcm = Buffer.concat([quiet, samples(2), quiet, samples(2), quiet])
  const times = [
    { start: 0, end: 4 },
    { start: 4, end: 7 },
  ]
  const a = performanceTrack(pcm, 24000, times, true)
  assert.deepEqual(a, performanceTrack(pcm, 24000, times, true))
  assert.equal(a.faces.length, 7 * fps)
  assert.ok(!/[13]/.test(a.faces.slice(0, fps)))
  assert.ok(!/[13]/.test(a.faces.slice(fps * 3, fps * 4)))
  assert.ok(/[13]/.test(a.faces.slice(fps, fps * 3)))
  assert.match(a.faces, /[23]{3}/)
  assert.ok(a.intro < times[0].end / 2)
  assert.equal(performanceTrack(pcm, 24000, times, true, false).signoff, 7)
  assert.throws(() => performanceTrack(pcm, 24000, times.slice(0, 1), true))
})
test("only a recording matching the full approved script can be reused", async (t) => {
  const { root } = rig(t)
  let calls = 0
  const session = {
    identity: "sample",
    record: async () => {
      calls++
      return { pcm: samples(1), rate: 24000, times: [{ start: 0, end: 1 }] }
    },
  }
  const first = await recorded(["Hello!"], root, session, signal)
  assert.deepEqual(readFileSync(join(root, "morning.wav")), wav(first))
  await recorded(["Hello!"], root, session, signal)
  await recorded(["Hello there!"], root, session, signal)
  assert.equal(calls, 2)
  // Recordings are optional and none ship; when a sample edition is installed it must refuse other words.
  const sample = sampleRecording()
  if (sample) await assert.rejects(sample.record(["Wrong date"], signal), /does not match/)
  assert.throws(() => approvedTake({ ...first, rate: 16000 }, 1), /partial/)
})
test("studio reuses matched proxy audio across partial rerenders and rejects changed words", async (t) => {
  const sys = rig(t)
  const proxy = await fakeLiveProxy(t, (call) => {
    assert.equal(call.session.audio?.output?.voice, "glimmer")
    // The voice keeps misreading this one: three calls, then a rejection.
    return [{ transcript: call.script === "Leave at noon." ? "Leave at two." : call.script }]
  })
  const voice = studioNarrator({
    ...sys,
    realtime: { ...sys.realtime, ...proxy.realtime },
    choice: studioVoice.parse({ via: "cli-proxy", voice: "glimmer" }),
  })
  const original = await voice.record(["Good morning.", "A clear day."], signal)
  assert.deepEqual(original.times, [
    { start: 0, end: 5 },
    { start: 5, end: 10 },
  ])
  assert.equal(proxy.calls[0].session.model, "gpt-live-1")
  await voice.record(["Good morning.", "Bring an umbrella."], signal)
  assert.deepEqual(
    proxy.calls.map((c) => c.script),
    ["Good morning.", "A clear day.", "Bring an umbrella."],
  )
  await assert.rejects(voice.record(["Leave at noon."], signal), /did not read the script/)
  assert.equal(proxy.calls.length, 6)
  assert.equal(sys.store.rows("studio-take").length, 3)
})
test("a licensed voice needs an explicit ceiling and exact alignment, and a lost paid request is never repeated", async (t) => {
  const sys = rig(t)
  const choice = studioVoice.parse({
    via: "elevenlabs",
    voice: "host",
    licensed: true,
    maxDailyCharacters: 25,
  })
  assert.throws(() => studioVoice.parse({ ...choice.chain[0], licensed: false }))
  let requests = 0
  const licensed = new Http("https://speech.invalid", undefined, async (url, opts) => {
    if (url.pathname === "/v1/models")
      return Response.json([{ model_id: "eleven_v4", can_do_text_to_speech: true }])
    requests++
    assert.equal(url.pathname, "/v1/text-to-speech/host/with-timestamps")
    assert.equal(url.searchParams.get("output_format"), "pcm_24000")
    const { text, model_id } = JSON.parse(String(opts.body))
    assert.equal(model_id, "eleven_v4")
    if (text === "Lost") throw Error("socket closed")
    const characters = [...(text === "Wrong" ? "Word!" : text)]
    return Response.json({
      audio_base64: samples(1).toString("base64"),
      alignment: {
        characters,
        character_start_times_seconds: characters.map((_, i) => i / 10),
        character_end_times_seconds: characters.map((_, i) => (i + 1) / 10),
      },
    })
  })
  const session = studioNarrator({ ...sys, choice, licensed })
  await session.record(["Good day."], signal)
  await session.record(["Good day."], signal)
  await assert.rejects(session.record(["Wrong"], signal), /alignment/)
  await assert.rejects(session.record(["Wrong"], signal), /rejected after billing/)
  await assert.rejects(session.record(["Lost"], signal), /socket closed/)
  await assert.rejects(session.record(["Lost"], signal), /unconfirmed/)
  await assert.rejects(session.record(["Longer story"], signal), /budget/)
  assert.equal(requests, 3)
})
// The offline player needs a recorded sample edition, which is optional and not shipped.
const recordings = existsSync(new URL("../config/assistant/recordings/player.json", import.meta.url))
test(
  "the offline player refuses a revised script and any other date, even when the audio file itself is intact",
  { skip: !recordings },
  () => {
    const brief = sampleBrief()
    const { track, times } = playback(brief)!
    assert.equal(track.offsets.length, Math.ceil(track.rate * times.at(-1)!.end))
    assert.throws(() => playback({ ...brief, date: "2026-12-15" }), /changed/)
    brief.items[2].spoken = "The call was cancelled."
    assert.throws(() => playback(brief), /changed/)
  },
)
