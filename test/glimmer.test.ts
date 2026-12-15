import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Store } from "../src/core/store.ts"
import { ManualClock } from "../src/core/util.ts"
import { delivery, instructions, narratorRole, readTag } from "../src/reports/delivery.ts"
import { stripTags } from "../src/reports/expression.ts"
import { heardWords, liveNarration, Misread } from "../src/adapters/gpt-live.ts"
import { studioNarrator, studioVoice } from "../src/adapters/studio-voice.ts"
import { fakeLiveProxy } from "./helpers/gpt-live.ts"

const signal = new AbortController().signal
const segment =
  "[focused] The project call now ends at eleven twenty. Leave by eleven thirty five for the print shop. [dry] The new pickup time leaves you about twenty minutes to spare. I’ll take it. [chuckles]"

test("delivery turns tags into direction and keeps the approved words", () => {
  const d = delivery(segment)
  assert.equal(d.text, stripTags(segment))
  assert.deepEqual(d.tags, ["focused", "dry", "chuckles"])
  assert.deepEqual(
    d.notes.map((n) => n.kind),
    ["tone", "tone", "sound"],
  )
  assert.match(d.notes[0].note, /^From "The project call now ends …": focused/)
  assert.match(
    d.notes[2].note,
    /^Right after "… to spare. I’ll take it\.", a soft, brief chuckle, then stop\.$/,
  )
  // Every quotation in the notes is the clip's own words: no new facts.
  for (const n of d.notes)
    for (const [, q] of n.note.matchAll(/"([^"]+)"/g))
      assert.ok(d.text.includes(q.replace(/^… |…$| …$/g, "").trim()), q)
  const mid = delivery(
    "[warm] Quinn needs a head count. [laughs] A lot of power for an empty chair... honestly. That is NOT nothing.",
  )
  assert.deepEqual(
    mid.notes.map((n) => n.kind),
    ["tone", "sound", "beat", "stress"],
  )
  assert.match(
    mid.notes[1].note,
    /^Between "… needs a head count\." and "A lot of power …", a short, genuine laugh\.$/,
  )
  assert.match(mid.notes[3].note, /"not"/)
  // A coined tag is still a tone; a coined sound is still a sound.
  assert.deepEqual(readTag("quietly amused"), { kind: "tone", say: "quietly amused" })
  assert.equal(readTag("soft laugh").kind, "sound")
  assert.equal(readTag("long pause").kind, "pause")
  assert.throws(() => delivery("Leave at [noon"), /cue/)
})

test("instructions carry the role, and notes only when there is direction", () => {
  const plain = instructions(undefined)
  assert.ok(plain.startsWith(narratorRole()) && !/notes/i.test(plain))
  const directed = instructions(delivery(segment))
  assert.match(directed, /Never say the notes/)
  assert.match(directed, /1\. From "The project call/)
  assert.match(directed, /3\. Right after/)
})

test("transcript sound marks are sounds, other brackets stay words", () => {
  assert.deepEqual(heardWords("The seat stays empty. [chuckle] A lot of power. (laughs)"), {
    words: "The seat stays empty. A lot of power.",
    sounds: ["chuckle", "laughs"],
  })
  assert.equal(heardWords("Leave at [noon] now").words, "Leave at [noon] now")
})

test("a GPT-Live call sends direction as a developer item and returns the matching reading", async (t) => {
  const proxy = await fakeLiveProxy(t, (call) => [
    { transcript: call.script.replace("I’ll take it.", "[chuckle] I’ll take it."), seconds: 1 },
  ])
  const d = delivery(segment)
  const take = await liveNarration(
    { ...proxy.realtime, voice: "glimmer" },
    d.text,
    instructions(d),
    AbortSignal.timeout(20_000),
  )
  const call = proxy.calls[0]
  assert.equal(call.authorization, "Bearer proxy-key")
  assert.equal(call.session.audio?.output?.voice, "glimmer")
  assert.equal(call.session.model, undefined)
  assert.equal(call.session.initial_items?.[0].role, "developer")
  assert.equal(call.session.initial_items?.[0].content[0].text, instructions(d))
  assert.equal(call.script, d.text)
  assert.match(call.message, /including the last one/)
  assert.deepEqual(take.sounds, ["chuckle"])
  // 24 kHz mono, about one second of tone after trimming the silence.
  const seconds = take.pcm.length / 2 / 24000
  assert.ok(seconds > 0.9 && seconds < 1.5, String(seconds))
})

test("an acknowledgement or an altered reading is never accepted", async (t) => {
  const proxy = await fakeLiveProxy(t, (call, n) =>
    n === 1
      ? [{ transcript: "Sure, go ahead." }]
      : [{ transcript: call.script.replace("thirty five", "twenty five") }],
  )
  for (let i = 0; i < 2; i++)
    await assert.rejects(
      liveNarration(
        { ...proxy.realtime, voice: "glimmer" },
        stripTags(segment),
        instructions(undefined),
        AbortSignal.timeout(20_000),
      ),
      (e) => e instanceof Misread && e.turns.length === 1,
    )
  const bad = await fakeLiveProxy(t)
  await assert.rejects(
    liveNarration(
      { ...bad.realtime, voice: "glimmer", credential: async () => "wrong" },
      "Hello.",
      narratorRole(),
      AbortSignal.timeout(20_000),
    ),
    /refused/,
  )
})

test("the studio voices each segment with its direction, retries a misread and caches the take", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "attache-glimmer-"))
  const store = new Store(":memory:", new ManualClock(Date.parse("2026-12-14T13:03:00Z")))
  t.after(() => {
    store.close()
    rmSync(root, { recursive: true, force: true })
  })
  let misread = true
  const proxy = await fakeLiveProxy(t, (call) => {
    if (misread && call.script.startsWith("Second")) {
      misread = false
      return [{ transcript: "Mm-hmm. " + call.script }]
    }
    return [{ transcript: call.script }]
  })
  const sys = {
    root,
    store,
    date: "2026-12-14",
    zone: "America/Menominee",
    eligible: () => {},
    realtime: proxy.realtime,
  }
  const script = ["[warm] First story.", "[dry] Second story. [sighs]"]
  const clips = script.map(stripTags)
  const voice = studioNarrator({ ...sys, choice: studioVoice.parse({ via: "cli-proxy", voice: "glimmer" }) })
  const take = await voice.record(clips, signal, script)
  assert.deepEqual(take.receipt, {
    provider: "cli-proxy",
    voice: "glimmer",
    tags: false,
    directed: true,
    fallback: [],
  })
  assert.equal(proxy.calls.length, 3)
  assert.match(proxy.calls[0].session.initial_items![0].content[0].text, /From "First story\.": warm/)
  assert.match(proxy.calls[2].session.initial_items![0].content[0].text, /a small audible sigh, then stop/)
  // The same edition is served from the private cache.
  await voice.record(clips, signal, script)
  assert.equal(proxy.calls.length, 3)
  // Without direction the role alone goes out, and it is a different take.
  const plain = studioNarrator({
    ...sys,
    choice: studioVoice.parse({ via: "cli-proxy", voice: "glimmer", direct: false }),
  })
  const undirected = await plain.record(clips, signal, script)
  assert.equal(undirected.receipt!.directed, false)
  assert.equal(proxy.calls.length, 5)
  assert.equal(proxy.calls[4].session.initial_items![0].content[0].text, instructions(undefined))
})
