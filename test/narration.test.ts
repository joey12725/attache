import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer } from "node:http"
import { mkdtempSync, rmSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AddressInfo } from "node:net"
import { fakeLiveProxy } from "./helpers/gpt-live.ts"
import { Store } from "../src/core/store.ts"
import { Http } from "../src/adapters/http.ts"
import { ManualClock } from "../src/core/util.ts"
import {
  chooseVoiceModel,
  rememberVoiceModel,
  studioNarrator,
  studioVoice,
} from "../src/adapters/studio-voice.ts"
import { alignToClip, perform, stripTags, submission, tagged } from "../src/reports/expression.ts"
import { captions, narration } from "../src/reports/presentation.ts"
import { recorded } from "../src/reports/recording.ts"
import { direct } from "../src/reports/stage.ts"
import { sampleBrief } from "../src/fixture/show.ts"
import { checkShow, showCaptions, showScript, writeShow, type ShowWriter } from "../src/reports/script.ts"
import { coverage, factsOf } from "../src/reports/spoken.ts"
import { Fault } from "../src/core/util.ts"
import type { Brief, BriefItem } from "../spec/contracts.ts"

const signal = new AbortController().signal
const samples = (seconds: number, rate = 24000) => {
  const pcm = Buffer.alloc(Math.round(rate * seconds) * 2)
  for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(Math.round(9200 * Math.sin(i * 0.05)), i)
  return pcm
}
// Model inventory as an account might list it. These identifiers are test
// inputs, never defaults.
const inventory = [
  { model_id: "eleven_multilingual_v2", can_do_text_to_speech: true },
  { model_id: "eleven_flash_v2_5", can_do_text_to_speech: true },
  { model_id: "eleven_v3", can_do_text_to_speech: true },
  { model_id: "eleven_v4", can_do_text_to_speech: true, maximum_text_length_per_request: 5000 },
  { model_id: "eleven_v4_turbo", can_do_text_to_speech: true },
  { model_id: "eleven_v5_preview", can_do_text_to_speech: true },
  { model_id: "eleven_v6", can_do_text_to_speech: true, requires_alpha_access: true },
  { model_id: "eleven_english_sts_v2", can_do_text_to_speech: false },
]

function rig(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "attache-narration-"))
  const store = new Store(":memory:", new ManualClock(Date.parse("2026-12-14T13:03:00Z")))
  t.after(() => {
    store.close()
    rmSync(root, { recursive: true, force: true })
  })
  return { store, root, date: "2026-12-14", zone: "America/Menominee" }
}

type Reply = "ok" | "omit" | "lost" | "garbled" | "no-context" | number
// A loopback stand-in for the ElevenLabs API. `replies` scripts each speech
// request in order; once exhausted every request succeeds.
async function fakeEleven(t: TestContext, models = inventory) {
  const state = {
    speech: [] as { text: string; model: string; voice: string; body: Record<string, unknown> }[],
    lists: 0,
    replies: [] as Reply[],
  }
  const server = createServer(async (req, res) => {
    assert.equal(req.headers["xi-api-key"], "test-key")
    if (req.method === "GET" && req.url === "/v1/models") {
      state.lists++
      res.setHeader("content-type", "application/json")
      return res.end(JSON.stringify(models))
    }
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    const voice = /^\/v1\/text-to-speech\/([^/]+)\/with-timestamps\?output_format=pcm_24000$/.exec(req.url!)
    assert.ok(voice)
    state.speech.push({ text: body.text, model: body.model_id, voice: voice[1], body })
    const reply = state.replies.shift() ?? "ok"
    if (reply === "lost") return req.socket.destroy()
    // A model that refuses continuity hints answers 400 when they are sent.
    if (reply === "no-context" && (body.previous_text || body.next_text)) {
      res.statusCode = 400
      return res.end("{}")
    }
    if (typeof reply === "number") {
      res.statusCode = reply
      return res.end("{}")
    }
    // "omit" reports alignment without the cue words, as some models may.
    const visible =
      reply === "omit"
        ? body.text.replace(/\[[a-z ]+\] /g, "")
        : reply === "garbled"
          ? "x" + body.text
          : body.text
    const characters = [...visible]
    res.setHeader("content-type", "application/json")
    res.setHeader("character-cost", String(Math.ceil([...body.text].length / 2)))
    res.end(
      JSON.stringify({
        audio_base64: samples(1).toString("base64"),
        alignment: {
          characters,
          character_start_times_seconds: characters.map((_, i) => i / 200),
          character_end_times_seconds: characters.map((_, i) => (i + 1) / 200),
        },
      }),
    )
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  const http = new Http("http://127.0.0.1:" + (server.address() as AddressInfo).port, async () => ({
    "xi-api-key": "test-key",
  }))
  return { state, http }
}
// A loopback GPT-Live proxy that reads whatever script it is given.
async function fakeProxy(t: TestContext) {
  const proxy = await fakeLiveProxy(t)
  return {
    get heard() {
      // Only the words: delivery notes travel separately, never as script.
      for (const c of proxy.calls) assert.ok(!/[[\]]/.test(c.script))
      return proxy.calls.map((c) => c.script)
    },
    calls: proxy.calls,
    realtime: proxy.realtime,
  }
}
const chain = (max = 5000, extra: object = {}) =>
  studioVoice.parse({
    chain: [
      { via: "elevenlabs", voice: "host", licensed: true, maxDailyCharacters: max, ...extra },
      { via: "cli-proxy", voice: "glimmer" },
    ],
  })

test("cues follow the show's tone: urgent and sensitive first, playful rationed, never before numbers", () => {
  const items = [
    ["headline", "The bakery called."],
    ["today", "Storm warning until 9 pm. Move the car inside before you leave."],
    ["events", "Thu at 6 pm, Free. The trio is playing an acoustic set."],
    ["reach-out", "The family is at the hospital. A short note would mean a lot."],
    ["events", "The comedy night is back. Tickets are on sale."],
    ["jobs", "19 fresh."],
    ["events", "Fri, Dec 18 at 6 pm, $8. The concert starts early."],
    ["odds", "A small thing."],
  ].map(([section, card], n) => ({ n: n + 1, section, card, spoken: card }) as BriefItem)
  const direction = direct(items)
  const clips = items.map((i) => i.card)
  clips[0] = "Good morning. " + clips[0]
  const { script } = perform(
    clips,
    items.map((item, i) => ({ pose: direction[i].pose, section: item.section })),
    "Good morning. ".length,
  )
  assert.deepEqual(script, [
    "[warm] Good morning. The bakery called.",
    "[serious] Storm warning until 9 pm. [short pause] Move the car inside before you leave.",
    // Right after an urgent story the playful cue is withheld.
    "Thu at 6 pm, Free. The trio is playing an acoustic set.",
    "[softly] The family is at the hospital. A short note would mean a lot.",
    "The comedy night is back. Tickets are on sale.",
    "19 fresh.",
    // The cue skips the date and price and lands on the first plain sentence.
    "Fri, Dec 18 at 6 pm, $8. [excited] The concert starts early.",
    "A small thing.",
  ])
  script.forEach((s, i) => assert.equal(stripTags(s), clips[i]))
  // Light cues stay sparing on the real sample.
  const brief = sampleBrief()
  const show = narration(brief, true)
  const roles = direct(brief.items)
  const sample = perform(
    show.clips,
    show.owners.map((i) => ({ pose: roles[i].pose, section: brief.items[i].section })),
    show.greeting,
  )
  assert.ok(sample.cues.length <= Math.ceil(show.clips.length / 3))
  assert.ok(sample.cues.every((c) => !/^[\d$]/.test(show.clips[c.clip].slice(c.at))))
})

test("alignment maps back to the approved words whether the voice reports cues or not", () => {
  // Literal brackets in a story are spoken as parentheses, never sent as a cue.
  const story = {
    n: 1,
    section: "odds",
    card: "Bring the [old] jars. Leave at 9.",
    spoken: "Bring the [old] jars. Leave at 9.",
  }
  const brief = { ...sampleBrief(), items: [story as BriefItem] }
  const clip = narration(brief, false).clips[0].slice("Good morning. ".length)
  assert.equal(clip, "Bring the (old) jars. Leave at 9.")
  const script = "[warm] Bring the (old) jars. [short pause] Leave at 9."
  assert.throws(() => submission(clip, "[warm] Bring the jars.", true), /conflict/)
  const sent = submission(clip, script, true)
  assert.equal(sent.text, script)
  const times = (chars: string[]) => chars.map((_, i) => i / 10)
  const verbatim = alignToClip(clip, sent, [...sent.text], times([...sent.text]))
  assert.equal(verbatim.length, clip.length)
  assert.equal(verbatim[0], 0.7) // "B" follows the seven characters of "[warm] "
  const omitted = sent.text.replace(/\[(?:warm|short pause)\] /g, "")
  const quiet = alignToClip(clip, sent, [...omitted], times([...omitted]))
  assert.equal(quiet[0], 0)
  const spaced = sent.text.replace(/\[(?:warm|short pause)\]/g, "")
  assert.equal(alignToClip(clip, sent, [...spaced], times([...spaced]))[0], 0.1)
  assert.throws(
    () => alignToClip(clip, sent, [..."Bring the jars."], times([..."Bring the jars."])),
    /alignment/,
  )
  // A voice without cue support receives the plain clip unchanged.
  assert.equal(submission(clip, script, false).text, clip)
  // Measured timing drives caption boundaries; cues never reach captions.
  const vtt = captions([clip], [{ start: 0, end: 4 }], [verbatim.map((t) => t + 0.5)])
  assert.ok(!vtt.includes("[warm]") && vtt.includes("Bring the (old) jars."))
  assert.throws(() => captions([script], [{ start: 0, end: 4 }]), /cues/)
})

test("the voice model is discovered at run time, prefers the newest expressive release and never downgrades", (t) => {
  const { store } = rig(t)
  assert.equal(chooseVoiceModel(inventory, "expressive").model, "eleven_v4")
  assert.ok(chooseVoiceModel(inventory, "expressive").expressive)
  const general = inventory.filter((m) => !/^eleven_v\d/.test(m.model_id))
  assert.equal(chooseVoiceModel(general, "expressive").model, "eleven_flash_v2_5")
  assert.equal(chooseVoiceModel(general, "expressive").expressive, false)
  assert.throws(() => chooseVoiceModel([{ model_id: "eleven_english_sts_v2" }], "general"), /text-to-speech/)
  rememberVoiceModel(store, "expressive", chooseVoiceModel(inventory, "expressive"))
  const older = inventory.filter((m) => m.model_id !== "eleven_v4")
  // A realtime variant of the same version does not replace the studio release.
  assert.equal(chooseVoiceModel(older, "expressive").model, "eleven_v4_turbo")
  assert.throws(
    () => rememberVoiceModel(store, "expressive", chooseVoiceModel(older, "expressive")),
    /downgrade/,
  )
  assert.throws(
    () => rememberVoiceModel(store, "expressive", chooseVoiceModel(general, "expressive")),
    /downgrade/,
  )
  rememberVoiceModel(
    store,
    "expressive",
    chooseVoiceModel([...inventory, { model_id: "eleven_v4_1", can_do_text_to_speech: true }], "expressive"),
  )
  assert.equal(store.get<{ model: string }>("voice-release", "expressive")!.model, "eleven_v4_1")
  // Only an owner profile pins a model, and only by an ElevenLabs model id.
  assert.throws(() =>
    studioVoice.parse({
      via: "elevenlabs",
      voice: "host",
      model: "x",
      licensed: true,
      maxDailyCharacters: 9,
    }),
  )
})

test("the licensed voice performs the cues, captions stay plain and the receipt names provider and model", async (t) => {
  const sys = rig(t)
  const eleven = await fakeEleven(t)
  const proxy = await fakeProxy(t)
  const voice = studioNarrator({
    ...sys,
    choice: chain(),
    licensed: eleven.http,
    realtime: proxy.realtime,
    eligible: () => {},
  })
  const clips = ["Good morning. The bakery called.", "The family is at the hospital."]
  const script = ["[warm] Good morning. The bakery called.", "[softly] The family is at the hospital."]
  eleven.state.replies = ["ok", "omit"]
  const take = await recorded(clips, sys.root, voice, signal, script)
  assert.deepEqual(
    eleven.state.speech.map((s) => s.text),
    script,
  )
  assert.ok(eleven.state.speech.every((s) => s.model === "eleven_v4" && s.voice === "host"))
  assert.deepEqual(proxy.heard, [])
  const receipt = JSON.parse(readFileSync(join(sys.root, "recording.json"), "utf8"))
  assert.deepEqual(receipt.narrator, {
    provider: "elevenlabs",
    voice: "host",
    model: "eleven_v4",
    tags: true,
    fallback: [],
  })
  assert.equal(take.marks![0]!.length, clips[0].length)
  assert.ok(take.marks!.every((m, i) => m!.every((x) => x >= take.times[i].start && x <= take.times[i].end)))
  const vtt = captions(clips, take.times, take.marks)
  assert.ok(!tagged(vtt) && !/\[(?:warm|softly)\]/.test(JSON.stringify(receipt)))
  // Cues count toward the paid character total.
  const units = sys.store.rows<{ units: number }>("studio-take").reduce((n, r) => n + r.data.units, 0)
  assert.equal(units, script.join("").length)
  // A rerender reuses the receipt without another request.
  await recorded(clips, sys.root, voice, signal, script)
  assert.equal(eleven.state.speech.length, 2)
})

for (const [label, reply, reason] of [
  ["rejected credentials", 401, "auth"],
  ["persistent rate limiting", 429, "quota"],
  ["a server error", 503, "unavailable"],
] as const) {
  test("the whole edition falls back to the proxy after " + label, async (t) => {
    const sys = rig(t)
    const eleven = await fakeEleven(t)
    const proxy = await fakeProxy(t)
    const voice = studioNarrator({
      ...sys,
      choice: chain(),
      licensed: eleven.http,
      realtime: proxy.realtime,
      eligible: () => {},
      pause: async () => {},
    })
    // The first story succeeds, the second fails, including its one retry.
    eleven.state.replies = ["ok", reply, reply]
    const clips = ["Good morning.", "Clear and cool.", "Leave by noon."]
    const script = ["[warm] Good morning.", "Clear and cool.", "Leave by noon."]
    const take = await voice.record(clips, signal, script)
    assert.equal(eleven.state.speech.length, reply === 401 ? 2 : 3)
    // No mixed show: every clip, including the one ElevenLabs finished, is proxy audio.
    assert.deepEqual(proxy.heard, clips)
    assert.deepEqual(take.receipt, {
      provider: "cli-proxy",
      voice: "glimmer",
      tags: false,
      directed: true,
      fallback: [{ via: "elevenlabs", reason }],
    })
    // The proxy got the first story's tag as a delivery note, not as words.
    assert.match(proxy.calls[0].session.initial_items![0].content[0].text, /From "Good morning\.": warm/)
    // The edition stays with the fallback even once ElevenLabs recovers.
    await voice.record(clips, signal, script)
    assert.equal(eleven.state.speech.length, reply === 401 ? 2 : 3)
    assert.equal(proxy.heard.length, 3)
  })
}

test("one transient rejection is retried; the budget, unconfigured key and model loss all fall back", async (t) => {
  const sys = rig(t)
  const eleven = await fakeEleven(t)
  const proxy = await fakeProxy(t)
  const base = { ...sys, realtime: proxy.realtime, eligible: () => {}, pause: async () => {} }
  eleven.state.replies = [429]
  const retried = await studioNarrator({ ...base, choice: chain(), licensed: eleven.http }).record(
    ["Once."],
    signal,
  )
  assert.equal(retried.receipt!.provider, "elevenlabs")
  assert.equal(eleven.state.speech.length, 2)
  // The whole edition must fit the remaining budget before any paid request.
  const tight = await studioNarrator({ ...base, choice: chain(20), licensed: eleven.http }).record(
    ["A slightly longer story."],
    signal,
  )
  assert.deepEqual(tight.receipt!.fallback, [{ via: "elevenlabs", reason: "quota" }])
  assert.equal(eleven.state.speech.length, 2)
  const unkeyed = await studioNarrator({ ...base, choice: chain() }).record(["No key."], signal)
  assert.deepEqual(unkeyed.receipt!.fallback, [{ via: "elevenlabs", reason: "missing-capability" }])
  // A shortened model list cannot silently select an older voice.
  const shrunk = await fakeEleven(
    t,
    inventory.filter((m) => m.model_id !== "eleven_v4"),
  )
  const lost = await studioNarrator({ ...base, choice: chain(), licensed: shrunk.http }).record(
    ["Older."],
    signal,
  )
  assert.deepEqual(lost.receipt!.fallback, [{ via: "elevenlabs", reason: "model-changed" }])
  assert.equal(shrunk.state.speech.length, 0)
})

test("a paid request whose response was lost is never sent again", async (t) => {
  const sys = rig(t)
  const eleven = await fakeEleven(t)
  const proxy = await fakeProxy(t)
  const only = studioVoice.parse({
    via: "elevenlabs",
    voice: "host",
    licensed: true,
    maxDailyCharacters: 500,
  })
  const solo = studioNarrator({ ...sys, choice: only, licensed: eleven.http, eligible: () => {} })
  eleven.state.replies = ["lost"]
  await assert.rejects(solo.record(["Lost story."], signal))
  await assert.rejects(solo.record(["Lost story."], signal), /unconfirmed/)
  assert.equal(eleven.state.speech.length, 1)
  // With a fallback the same edition moves to the proxy instead.
  const both = studioNarrator({
    ...sys,
    choice: chain(500),
    licensed: eleven.http,
    realtime: proxy.realtime,
    eligible: () => {},
  })
  const take = await both.record(["Lost story."], signal)
  assert.equal(take.receipt!.provider, "cli-proxy")
  assert.equal(eleven.state.speech.length, 1)
  assert.deepEqual(proxy.heard, ["Lost story."])
})

// ---- Model-written show scripts ---------------------------------------------

const showDate = "2026-12-14"
function showBrief(stories: [BriefItem["section"], string][]): Brief {
  return {
    id: "show",
    date: showDate,
    zone: "America/Menominee",
    fromCutoff: "2026-12-13T11:00:00Z",
    through: "2026-12-14T11:00:00Z",
    revision: 1,
    sections: {},
    items: stories.map(([section, card], i) => ({
      n: i + 1,
      key: String(i),
      section,
      card,
      spoken: card,
      links: [],
      evidence: [],
      factHash: String(i),
      sensitivity: "owner",
    })),
  }
}
const small = showBrief([
  ["headline", "The print shop moved pickup to noon. Bring the $12 voucher."],
  ["events", "Thu, Dec 17 at 6 pm · Eastside Listening Room · Free. The room only seats forty."],
  ["reach-out", "Zoe might come if her shift ends early."],
])
const good = [
  "[warm] Morning, Owner. The print shop moved pickup to noon. [dry] Bring the twelve dollar voucher.",
  "[excited] Thursday, December seventeenth, at six p m, Eastside Listening Room has a free set. [laughs] The room only seats forty.",
  "[gentle] Zoe might come if her shift ends early. [sighs]",
]
const reply = (segments: string[], brief = small) => ({
  segments: segments.map((say, i) => ({ n: brief.items[i].n, say })),
})
// A stand-in for the Codex writer. Each call takes the next scripted answer.
function fakeWriter(answers: (unknown | Error)[]) {
  const calls: { policy: string; input: Record<string, unknown> }[] = []
  const writer: ShowWriter = {
    family: "sol",
    write: async (policy, input) => {
      calls.push({ policy, input: input as Record<string, unknown> })
      const next = answers.shift()
      if (next instanceof Error) throw next
      return { data: next, model: "writer-release" }
    },
  }
  return { writer, calls }
}
const request = (writer: ShowWriter, brief = small) => ({
  writer,
  demo: false,
  owner: "Owner",
  poses: direct(brief.items).map((d) => d.pose),
  signal,
})

test("the validator accepts a faithful tagged script and spells out its facts", () => {
  assert.deepEqual(checkShow(small, reply(good), false).problems, [])
  // Spoken forms match written ones: $240 is "two forty" or "two hundred forty".
  const facts = factsOf("The printhead was ordered for $240 and the call ends at 11:35.", showDate)
  assert.deepEqual(
    coverage("It cost two hundred forty dollars, and the call ends at eleven thirty-five.", facts).missing,
    [],
  )
  assert.deepEqual(coverage("It cost two forty, and the call ends at eleven thirty five.", facts).missing, [])
  assert.equal(coverage("It cost two hundred dollars, and the call ends at eleven.", facts).missing.length, 2)
})

test("the validator catches added and missing facts, bad tags and unspeakable text", () => {
  const problems = (segments: string[]) => checkShow(small, reply(segments), false).problems.join("\n")
  const swap = (i: number, text: string) => good.map((s, k) => (k === i ? text : s))
  // A changed number is both missing and invented.
  const fifty = problems(swap(1, good[1].replace("forty", "fifty")))
  assert.match(fifty, /keep the number "forty"/)
  assert.match(fifty, /fifty is not in the brief/)
  assert.match(problems(swap(2, "[gentle] Zoe and Gary might come if her shift ends early.")), /name Gary/)
  // A hedge cannot harden into a promise.
  assert.match(problems(swap(2, "[gentle] Zoe is coming once her shift ends early.")), /caveat "might"/)
  assert.match(
    problems(swap(1, "[excited] Thursday at six p m, Eastside Listening Room. The room only seats forty.")),
    /date "Thu, Dec 17"/,
  )
  // A fact said under the wrong card does not count.
  assert.match(
    problems([
      good[0].replace(" Bring the twelve dollar voucher.", ""),
      good[1] + " Bring the twelve dollar voucher.",
      good[2],
    ]),
    /Story 1 .*number "\$12"/,
  )
  assert.match(
    problems(
      swap(
        0,
        "[warm] [dry] Morning, Owner. The print shop moved pickup to noon. Bring the twelve dollar voucher.",
      ),
    ),
    /two tags in a row/,
  )
  assert.match(
    problems(
      swap(
        0,
        "[warm] Morning. The print shop moved pickup to noon. Bring the twelve [laughs] ninety voucher.",
      ),
    ),
    /inside a number/,
  )
  assert.match(
    problems(
      swap(0, "[door slams] Morning. The print shop moved pickup to noon. Bring the twelve dollar voucher."),
    ),
    /not a voice direction/,
  )
  assert.match(
    problems(
      swap(0, "[Warm!] Morning. The print shop moved pickup to noon. Bring the twelve dollar voucher."),
    ),
    /is not a tag/,
  )
  assert.match(
    problems(swap(0, "[warm] Morning. The print shop moved pickup to noon. Bring the $12 voucher.")),
    /spell out "\$12"/,
  )
  assert.match(
    problems(
      swap(
        0,
        "[warm] Morning. The shop at example.com moved pickup to noon. Bring the twelve dollar voucher.",
      ),
    ),
    /link/,
  )
  assert.match(problems(good.slice(0, 2)), /exactly 3 segments/)
  // A full episode needs a real range of tags, sounds included.
  const six = showBrief(
    Array.from(
      { length: 6 },
      (_, i) =>
        ["odds", "Item " + ["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot"][i] + " is ready."] as [
          BriefItem["section"],
          string,
        ],
    ),
  )
  const flat = six.items.map((item) => "[warm] " + item.card)
  const range = checkShow(six, reply(flat, six), false).problems.join("\n")
  assert.match(range, /eight different tags/)
  assert.match(range, /non-verbal/)
})

test("the writer repairs its own script, and falls back to the fixed cues when it cannot", async (t) => {
  const bad = good.map((s) => s.replace("forty", "fifty"))
  const fixed = fakeWriter([reply(bad), reply(good)])
  const written = await writeShow(small, request(fixed.writer))
  assert.deepEqual(written.segments, good)
  assert.deepEqual(written.receipt, { via: "model", family: "sol", model: "writer-release", attempts: 2 })
  // The repair request carries the rejected draft and the exact problems.
  const repair = fixed.calls[1].input
  assert.deepEqual(repair.previous, reply(bad))
  assert.ok((repair.problems as string[]).some((p) => /forty/.test(p)))
  assert.match(fixed.calls[0].policy, /audio tags/)
  // Two repairs at most, then the deterministic fallback, with the reason.
  const stubborn = fakeWriter([reply(bad), reply(bad), reply(bad), reply(good)])
  const gaveUp = await writeShow(small, request(stubborn.writer))
  assert.equal(stubborn.calls.length, 3)
  assert.equal(gaveUp.segments, undefined)
  assert.equal(gaveUp.receipt.via, "deterministic")
  assert.ok(
    gaveUp.receipt.via === "deterministic" &&
      gaveUp.receipt.reason === "invalid" &&
      gaveUp.receipt.problems.length,
  )
  const down = await writeShow(small, request(fakeWriter([new Fault("unavailable")]).writer))
  assert.deepEqual(
    { via: down.receipt.via, reason: down.receipt.via === "deterministic" && down.receipt.reason },
    { via: "deterministic", reason: "unavailable" },
  )
  // A saved script is reused for the same brief: a rerender never asks the
  // writer again, so it never creates new paid narration.
  const { root } = rig(t)
  const first = await showScript(small, root, request(fakeWriter([reply(good)]).writer))
  const again = await showScript(small, root, request(fakeWriter([new Fault("unavailable")]).writer))
  assert.deepEqual(again, first)
})

test("native tags reach ElevenLabs; captions, transcripts and the proxy get plain words with card digits", async (t) => {
  const sys = rig(t)
  const eleven = await fakeEleven(t)
  const proxy = await fakeProxy(t)
  const owner = studioVoice.parse(
    JSON.parse(readFileSync(new URL("../config/assistant/narration.json", import.meta.url), "utf8")),
  )
  const voice = studioNarrator({
    ...sys,
    choice: owner,
    licensed: eleven.http,
    realtime: proxy.realtime,
    eligible: () => {},
  })
  const { segments } = await writeShow(small, request(fakeWriter([reply(good)]).writer))
  const { clips, owners } = narration(small, false, segments!.map(stripTags))
  assert.deepEqual(clips, good.map(stripTags))
  assert.ok(clips.every((c) => !tagged(c)))
  const take = await recorded(clips, sys.root, voice, signal, segments)
  // The model's own tags travel unchanged in the paid request.
  assert.deepEqual(
    eleven.state.speech.map((s) => s.text),
    good,
  )
  // The owner's choices come from the profile; the model list is never read.
  assert.equal(eleven.state.lists, 0)
  const [lead] = owner.chain
  assert.ok(lead.via === "elevenlabs" && lead.model)
  for (const s of eleven.state.speech) {
    assert.equal(s.model, lead.model)
    assert.equal(s.voice, lead.voice)
    assert.deepEqual(s.body.voice_settings, { stability: 0.4, similarity_boost: 0.8 })
    assert.equal(s.body.apply_text_normalization, "auto")
  }
  assert.equal(eleven.state.speech[1].body.previous_text, good[0])
  assert.equal(eleven.state.speech[1].body.next_text, good[2])
  assert.equal(eleven.state.speech[0].body.previous_text, undefined)
  assert.deepEqual(take.receipt, {
    provider: "elevenlabs",
    voice: lead.voice,
    model: lead.model,
    tags: true,
    fallback: [],
  })
  // The service's reported cost is kept beside the submitted characters.
  const rows = sys.store.rows<{ units: number; billed: number }>("studio-take")
  assert.equal(
    rows.reduce((n, r) => n + r.data.units, 0),
    good.join("").length,
  )
  assert.ok(rows.every((r) => r.data.billed === Math.ceil(r.data.units / 2)))
  const vtt = showCaptions(small, clips, owners, take.times, take.marks)
  assert.ok(!tagged(vtt))
  assert.match(vtt, /Bring the \$12 voucher\./)
  assert.match(vtt, /December 17, at 6 pm, Eastside/)
  assert.match(vtt, /seats forty/)
  assert.deepEqual(proxy.heard, [])
})

test("the edition moves whole to the proxy, which hears only plain words", async (t) => {
  const sys = rig(t)
  const eleven = await fakeEleven(t)
  const proxy = await fakeProxy(t)
  const owner = studioVoice.parse(
    JSON.parse(readFileSync(new URL("../config/assistant/narration.json", import.meta.url), "utf8")),
  )
  const voice = studioNarrator({
    ...sys,
    choice: owner,
    licensed: eleven.http,
    realtime: proxy.realtime,
    eligible: () => {},
    pause: async () => {},
  })
  const clips = good.map(stripTags)
  eleven.state.replies = ["ok", 503, 503]
  const take = await voice.record(clips, signal, good)
  assert.deepEqual(proxy.heard, clips)
  assert.deepEqual(take.receipt!.fallback, [{ via: "elevenlabs", reason: "unavailable" }])
  assert.equal(take.receipt!.provider, "cli-proxy")
})

test("context refused once is retried without it; altered words are a billed rejection", async (t) => {
  const sys = rig(t)
  const eleven = await fakeEleven(t)
  const pinned = studioVoice.parse({
    via: "elevenlabs",
    voice: "host",
    model: "eleven_test",
    licensed: true,
    maxDailyCharacters: 500,
  })
  const voice = studioNarrator({ ...sys, choice: pinned, licensed: eleven.http, eligible: () => {} })
  eleven.state.replies = ["no-context", "ok", "ok"]
  const take = await voice.record(["First.", "Second."], signal, ["[warm] First.", "[dry] Second."])
  assert.equal(eleven.state.speech.length, 3)
  assert.ok(eleven.state.speech[0].body.next_text && !eleven.state.speech[1].body.next_text)
  assert.equal(take.receipt!.model, "eleven_test")
  assert.ok(take.marks!.every(Boolean))
  // Only the accepted requests count against the budget.
  const units = sys.store.rows<{ units: number }>("studio-take").reduce((n, r) => n + r.data.units, 0)
  assert.equal(units, "[warm] First.[dry] Second.".length)
  // Alignment that does not match the submitted words is never accepted or resent.
  eleven.state.replies = ["garbled"]
  await assert.rejects(voice.record(["Third."], signal, ["[warm] Third."]), /alignment/)
  await assert.rejects(voice.record(["Third."], signal, ["[warm] Third."]), /rejected after billing/)
  assert.equal(eleven.state.speech.length, 4)
})

test("a pinned model still checks the whole edition against the budget and never resends a lost request", async (t) => {
  const sys = rig(t)
  const eleven = await fakeEleven(t)
  const proxy = await fakeProxy(t)
  const pinned = (max: number) =>
    studioVoice.parse({
      chain: [
        { via: "elevenlabs", voice: "host", model: "eleven_test", licensed: true, maxDailyCharacters: max },
        { via: "cli-proxy", voice: "glimmer" },
      ],
    })
  const base = {
    ...sys,
    licensed: eleven.http,
    realtime: proxy.realtime,
    eligible: () => {},
    pause: async () => {},
  }
  const tight = await studioNarrator({ ...base, choice: pinned(10) }).record(clipsOf(good), signal, good)
  assert.deepEqual(tight.receipt!.fallback, [{ via: "elevenlabs", reason: "quota" }])
  assert.equal(eleven.state.speech.length, 0)
  const solo = studioNarrator({
    ...base,
    choice: studioVoice.parse({
      via: "elevenlabs",
      voice: "host",
      model: "eleven_test",
      licensed: true,
      maxDailyCharacters: 900,
    }),
  })
  eleven.state.replies = ["lost"]
  await assert.rejects(solo.record(["Lost story."], signal, ["[warm] Lost story."]))
  await assert.rejects(solo.record(["Lost story."], signal, ["[warm] Lost story."]), /unconfirmed/)
  assert.equal(eleven.state.speech.length, 1)
})
const clipsOf = (segments: string[]) => segments.map(stripTags)
