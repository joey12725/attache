import { test, type TestContext } from "node:test"
import { once } from "node:events"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AddressInfo } from "node:net"
import type { IncomingMessage } from "node:http"
import { setTimeout as pause } from "node:timers/promises"
import { WebSocketServer, type WebSocket } from "ws"
import { fixture } from "../src/fixture/app.ts"
import { exampleSite } from "../src/fixture/site.ts"
import { parseSite } from "../src/ops/site.ts"
import { Http } from "../src/adapters/http.ts"
import { Fault, sha, token } from "../src/core/util.ts"
import { Downsample } from "../src/surfaces/pcm.ts"
import type { AudioOutput, Utterance } from "../src/surfaces/voice.ts"
import {
  GeminiLiveVoice,
  activityDetection,
  geminiLivePath,
  relayFunction,
} from "../src/surfaces/gemini-live.ts"
import {
  LiveCatalog,
  liveInventory,
  resolveLive,
  type LiveListing,
  type ReleaseMemory,
} from "../src/providers/gemini-catalog.ts"

const bidi = ["bidiGenerateContent"]
const listing = (...names: string[]): LiveListing[] =>
  names.map((name) => ({ name: "models/" + name, methods: bidi }))
// The account's list as observed on 2026-12-14, plus ordinary text models.
const observed = [
  ...listing(
    "gemini-3.5-transcribe-live",
    "gemini-2.5-flash-native-audio-latest",
    "gemini-2.5-flash-native-audio-preview-09-2025",
    "gemini-2.5-flash-native-audio-preview-12-2025",
    "gemini-3.1-flash-live-preview",
    "gemini-3.8-live",
    "gemini-3.8-live-extended-thinking",
    "gemini-4-live",
    "gemini-robotics-er-2-streaming-preview",
    "gemini-3.5-live-translate-preview",
    "gemini-4-live-translate",
    "gemini-transcribe-live-1",
  ),
  { name: "models/gemini-9-pro", methods: ["generateContent"] },
]
const memory = (): ReleaseMemory & { rows: Map<string, string> } => {
  const rows = new Map<string, string>()
  return { rows, get: (f) => rows.get(f), set: (f, m) => void rows.set(f, m) }
}
const wait = async (predicate: () => boolean, ms = 2000) => {
  for (let n = 0; n < ms / 10 && !predicate(); n++) await pause(10)
  assert.ok(predicate())
}

test("the resolver picks the newest stable general Live release and never a specialised variant", () => {
  assert.equal(resolveLive(observed).model, "gemini-4-live")
  assert.equal(
    resolveLive([...observed, ...listing("gemini-4.1-live-translate", "gemini-5-live-preview")]).model,
    "gemini-4-live",
  )
  // A newer stable tier of the family wins. At one version the exact name wins.
  assert.equal(resolveLive([...observed, ...listing("gemini-4.2-flash-live")]).model, "gemini-4.2-flash-live")
  assert.equal(resolveLive([...observed, ...listing("gemini-4-flash-live")]).model, "gemini-4-live")
  assert.throws(() => resolveLive(listing("gemini-6-flash-live", "gemini-6-pro-live")), /unambiguous/)
  // Previews and dated snapshots only when nothing stable exists.
  const previews = listing(
    "gemini-3.1-flash-live-preview",
    "gemini-2.5-flash-native-audio-preview-12-2025",
    "gemini-4-live-translate",
  )
  assert.equal(resolveLive(previews).model, "gemini-3.1-flash-live-preview")
  const audio = listing(
    "gemini-2.5-flash-native-audio-preview-09-2025",
    "gemini-2.5-flash-native-audio-preview-12-2025",
    "gemini-2.5-flash-native-audio-latest",
  )
  assert.equal(resolveLive(audio).model, "gemini-2.5-flash-native-audio-latest")
  assert.equal(resolveLive(audio.slice(0, 2)).model, "gemini-2.5-flash-native-audio-preview-12-2025")
  assert.throws(() => resolveLive(listing("gemini-4-live-translate", "gemini-3.5-transcribe-live")))
  assert.throws(() => resolveLive([{ name: "models/gemini-4-live", methods: ["generateContent"] }]))
  assert.throws(() => resolveLive(observed, "live-4"), /unversioned/)
  assert.throws(() => resolveLive(observed, "gemini-4-live"), /unversioned/)
})

test("the remembered release prevents a downgrade after a restart and an upgrade is recorded", async () => {
  const remembered = memory()
  let rows = observed
  let now = 0
  const catalog = new LiveCatalog(
    async () => rows,
    remembered,
    () => now,
  )
  const signal = AbortSignal.timeout(2000)
  assert.equal((await catalog.resolve("live", signal)).model, "gemini-4-live")
  assert.equal(remembered.rows.get("live"), "gemini-4-live")
  // A fresh process with the same memory, and a catalog that went backwards.
  rows = observed.filter((r) => r.name !== "models/gemini-4-live")
  const restarted = new LiveCatalog(
    async () => rows,
    remembered,
    () => now,
  )
  await assert.rejects(
    restarted.resolve("live", signal),
    (e) => e instanceof Fault && e.code === "model-changed",
  )
  assert.equal(remembered.rows.get("live"), "gemini-4-live")
  rows = [...observed, ...listing("gemini-5-live")]
  now += 61_000
  assert.equal((await restarted.resolve("live", signal)).model, "gemini-5-live")
  assert.equal(remembered.rows.get("live"), "gemini-5-live")
})

test("the inventory follows every page and sends the key only as a header", async () => {
  const key = token()
  const seen: string[] = []
  const fetcher = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    seen.push(url.search)
    assert.equal((init?.headers as Record<string, string>)["x-goog-api-key"], key)
    assert.ok(!url.href.includes(key))
    const second = url.searchParams.get("pageToken") === "p2"
    return Response.json({
      models: second
        ? [{ name: "models/gemini-4-live", supportedGenerationMethods: bidi }]
        : [{ name: "models/gemini-9-pro" }],
      ...(second ? {} : { nextPageToken: "p2" }),
    })
  }
  const api = new Http(
    "https://generativelanguage.googleapis.com/v1beta",
    async () => ({ "x-goog-api-key": key }),
    fetcher,
  )
  const rows = await liveInventory(api, AbortSignal.timeout(2000))
  assert.deepEqual(
    rows.map((r) => r.name),
    ["models/gemini-9-pro", "models/gemini-4-live"],
  )
  assert.equal(seen.length, 2)
  assert.equal(resolveLive(rows).model, "gemini-4-live")
})

test("24 kHz microphone audio becomes 16 kHz without losing samples across chunk boundaries", () => {
  const input = Buffer.alloc(2 * 24000)
  for (let i = 0; i < 24000; i++) input.writeInt16LE(Math.round(8000 * Math.sin(i / 7)), i * 2)
  const whole = new Downsample().accept(input)
  assert.equal(whole.length, 2 * 16000)
  const pieces = new Downsample()
  const parts: Buffer[] = []
  for (let i = 0; i < input.length; i += 962) parts.push(pieces.accept(input.subarray(i, i + 962)))
  assert.deepEqual(Buffer.concat(parts), whole)
})

type Frame = Record<string, any>
async function harness(
  t: TestContext,
  options: { grace?: number; output?: Partial<AudioOutput>; rows?: LiveListing[] } = {},
) {
  const service = new WebSocketServer({ host: "127.0.0.1", port: 0 })
  await once(service, "listening")
  const secret = token()
  const sockets: WebSocket[] = []
  const requests: IncomingMessage[] = []
  const log: Frame[] = []
  const writes: Buffer[] = [],
    heard: string[] = [],
    drains: string[] = []
  let cancels = 0
  const handles: (string | undefined)[] = []
  service.on("connection", (socket, req) => {
    requests.push(req)
    sockets.push(socket)
    socket.on("message", (data) => {
      const msg = JSON.parse(String(data))
      log.push(msg)
      if (msg.setup) {
        handles.push(msg.setup.sessionResumption?.handle)
        socket.send(JSON.stringify({ setupComplete: {} }))
      }
    })
  })
  const remembered = memory()
  const catalog = new LiveCatalog(async () => options.rows ?? observed, remembered)
  const live = new GeminiLiveVoice({
    base: "http://127.0.0.1:" + (service.address() as AddressInfo).port,
    device: "test",
    credential: async () => secret,
    model: async (s) => (await catalog.resolve("live", s)).model,
    voice: "Kore",
    replyGrace: options.grace ?? 400,
    transcript: (id, text) => heard.push(id + " " + text),
    output: {
      write: async (bytes) => {
        writes.push(bytes)
        return { audibleAt: 31, contentAt: 37 }
      },
      drain: async (id) => {
        drains.push(id)
        return 50
      },
      cancel: () => {
        cancels++
      },
      ...options.output,
    },
  })
  t.after(() => {
    live.close()
    for (const c of service.clients) c.terminate()
    service.close()
  })
  await live.ready(AbortSignal.timeout(2500))
  const send = (msg: unknown) => sockets.at(-1)!.send(JSON.stringify(msg))
  const waitFor = async (pick: (m: Frame) => unknown, n = 1, ms = 2000) => {
    await wait(() => log.filter(pick).length >= n, ms)
    return log.filter(pick)[n - 1]
  }
  const pcm = (value = 900) => Buffer.alloc(480, 0).fill(Buffer.from([value & 255, value >> 8]))
  const audio = (bytes = pcm()) =>
    send({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: bytes.toString("base64") } }],
        },
      },
    })
  const say = (text: string) => send({ serverContent: { outputTranscription: { text } } })
  const done = () => send({ serverContent: { turnComplete: true } })
  const ask = (id: string, words: string) => {
    send({ serverContent: { inputTranscription: { text: words } } })
    send({ toolCall: { functionCalls: [{ id, name: relayFunction, args: { request: words } }] } })
  }
  const responses = (pick?: (r: Frame) => boolean) =>
    log
      .filter((m) => m.toolResponse)
      .flatMap((m) => m.toolResponse.functionResponses)
      .filter(pick ?? (() => true))
  return {
    live,
    log,
    heard,
    writes,
    drains,
    cancels: () => cancels,
    send,
    waitFor,
    audio,
    say,
    done,
    ask,
    responses,
    requests,
    sockets,
    handles,
    secret,
    remembered,
    service,
  }
}

test("setup carries the resolved release, audio, voice, persona, one relay function, transcription and barge-in", async (t) => {
  const h = await harness(t)
  const setup = h.log[0].setup
  assert.equal(setup.model, "models/gemini-4-live")
  assert.deepEqual(setup.generationConfig, {
    responseModalities: ["AUDIO"],
    speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } } },
  })
  assert.match(setup.systemInstruction.parts[0].text, /^You are Attaché(?!\p{L})/u)
  assert.deepEqual(
    setup.tools[0].functionDeclarations.map((f: Frame) => [f.name, f.behavior]),
    [[relayFunction, "BLOCKING"]],
  )
  assert.deepEqual(setup.inputAudioTranscription, {})
  assert.deepEqual(setup.outputAudioTranscription, {})
  // End of speech is detected sooner than Google's default (measured live; see DEFAULT_ACTIVITY).
  assert.deepEqual(setup.realtimeInputConfig, {
    automaticActivityDetection: {
      disabled: false,
      endOfSpeechSensitivity: "END_SENSITIVITY_HIGH",
      silenceDurationMs: 500,
    },
    activityHandling: "START_OF_ACTIVITY_INTERRUPTS",
  })
  assert.deepEqual(setup.sessionResumption, {})
  const req = h.requests[0]
  assert.equal(req.url, geminiLivePath)
  assert.equal(req.headers["x-goog-api-key"], h.secret)
  assert.ok(!JSON.stringify(h.log).includes(h.secret))
  h.live.audio(Buffer.alloc(960, 1))
  const input = await h.waitFor((m) => m.realtimeInput?.audio)
  assert.equal(input.realtimeInput.audio.mimeType, "audio/pcm;rate=16000")
  assert.equal(Buffer.from(input.realtimeInput.audio.data, "base64").length, 640)
})

test("end-of-speech detection settings map to Gemini's automaticActivityDetection fields and are bounded", () => {
  assert.deepEqual(activityDetection(), { disabled: false })
  assert.deepEqual(
    activityDetection({
      silenceMs: 300,
      endSensitivity: "low",
      startSensitivity: "high",
      prefixPaddingMs: 20,
    }),
    {
      disabled: false,
      startOfSpeechSensitivity: "START_SENSITIVITY_HIGH",
      endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
      prefixPaddingMs: 20,
      silenceDurationMs: 300,
    },
  )
  const base = {
    base: "https://gemini.invalid",
    device: "d",
    credential: async () => "k",
    model: async () => "m",
    output: {} as AudioOutput,
    transcript: () => {},
  }
  assert.throws(() => new GeminiLiveVoice({ ...base, activity: { silenceMs: -1 } }))
  assert.throws(() => new GeminiLiveVoice({ ...base, activity: { silenceMs: 60_000 } }))
  assert.equal(new GeminiLiveVoice({ ...base, activity: { silenceMs: 800 } }).activity.silenceMs, 800)
})
test("a relay call round-trips: transcript out, reply as the tool result, receipt after matched speech and drain", async (t) => {
  const h = await harness(t, { grace: 5000 })
  h.ask("c1", "Attaché, what time is it?")
  await wait(() => h.heard.length === 1)
  assert.deepEqual(h.heard, ["g-c1 Attaché, what time is it?"])
  // Model audio before a requested reply never reaches the speaker.
  h.audio()
  await wait(() => h.live.dropped > 0)
  const text = "It's 7:05."
  const reply = h.live.play("a", text, AbortSignal.timeout(2000))
  const r = await h.waitFor((m) => m.toolResponse)
  assert.deepEqual(r.toolResponse.functionResponses, [
    { id: "c1", name: relayFunction, response: { say: text } },
  ])
  h.audio(Buffer.alloc(480))
  h.audio()
  h.say("It's seven oh five.")
  h.done()
  const receipt = await reply
  assert.deepEqual(receipt, {
    id: "a",
    device: "test",
    firstAudio: 31,
    firstContent: 37,
    done: 50,
    digest: sha(text),
  })
  assert.equal(h.writes.length, 1)
  assert.deepEqual(h.drains, ["a"])
  assert.ok(h.live.dropped >= 480)
  assert.deepEqual(await h.live.play("a", text, AbortSignal.timeout(100)), receipt)
  assert.equal(h.responses().length, 1)
})

test("a reply that is not spoken as supplied gets no receipt", async (t) => {
  const h = await harness(t, { grace: 5000 })
  h.ask("c1", "Attaché, how far is it?")
  await wait(() => h.heard.length === 1)
  const reply = assert.rejects(
    h.live.play("a", "4 miles.", AbortSignal.timeout(2000)),
    (e) => e instanceof Fault && e.code === "partial",
  )
  await h.waitFor((m) => m.toolResponse)
  h.audio()
  h.say("About five miles.")
  h.done()
  await reply
  assert.equal(await h.live.inspect("a"), "unknown")
})

test("barge-in cancels queued audio and the old reply; the next reply plays independently", async (t) => {
  let release!: () => void
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  const h = await harness(t, {
    grace: 5000,
    output: {
      write: async (_pcm, id) => {
        if (id === "a") await blocked
        return { audibleAt: 11, contentAt: 14 }
      },
    },
  })
  h.ask("c1", "Attaché, tell me about the weekend.")
  await wait(() => h.heard.length === 1)
  const old = assert.rejects(
    h.live.play("a", "Saturday is clear.", AbortSignal.timeout(3000)),
    (e) => e instanceof Fault && e.code === "cancelled",
  )
  await h.waitFor((m) => m.toolResponse)
  h.audio()
  h.audio()
  h.send({ serverContent: { inputTranscription: { text: "Stop." } } })
  h.send({ serverContent: { interrupted: true } })
  await old
  assert.equal(h.cancels(), 1)
  release()
  // Late audio from the cut-off generation is dropped.
  h.audio()
  await wait(() => h.live.dropped > 0)
  h.ask("c2", "Attaché, stop.")
  await wait(() => h.heard.length === 2)
  const next = h.live.play("b", "Okay.", AbortSignal.timeout(2000))
  await h.waitFor((m) => m.toolResponse, 2)
  h.audio()
  h.say("Okay.")
  h.done()
  assert.equal((await next).id, "b")
  assert.deepEqual(h.heard, ["g-c1 Attaché, tell me about the weekend.", "g-c2 Stop.Attaché, stop."])
})

test("each typed turn leaves as its own transcript, since typed input has no input transcription", async (t) => {
  const h = await harness(t, { grace: 5000 })
  const call = (id: string, words: string) =>
    h.send({ toolCall: { functionCalls: [{ id, name: relayFunction, args: { request: words } }] } })
  h.live.text("Attaché, what time is it?")
  await h.waitFor((m) => m.realtimeInput?.text)
  call("c1", "Attaché, what time is it?")
  await wait(() => h.heard.length === 1)
  const first = h.live.play("a", "It's 7:05.", AbortSignal.timeout(2000))
  await h.waitFor((m) => m.toolResponse)
  h.audio()
  h.say("It's 7:05.")
  h.done()
  await first
  h.live.text("Attaché, tell me about my weekend.")
  await h.waitFor((m) => m.realtimeInput?.text, 2)
  call("c2", "Attaché, tell me about my weekend.")
  await wait(() => h.heard.length === 2)
  assert.deepEqual(h.heard, ["g-c1 Attaché, what time is it?", "g-c2 Attaché, tell me about my weekend."])
  // The typed turn is not emitted again at the end of the model turn.
  h.done()
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(h.heard.length, 2)
})

test("an utterance nobody answers releases the model silently", async (t) => {
  const h = await harness(t, { grace: 100 })
  h.ask("tv", "And now the weather for the coast.")
  const r = await h.waitFor((m) => m.toolResponse)
  assert.deepEqual(r.toolResponse.functionResponses, [
    { id: "tv", name: relayFunction, response: { say: "" } },
  ])
})

test("a resumed session uses its handle and a replayed call does not run again", async (t) => {
  const h = await harness(t, { grace: 5000 })
  h.ask("c1", "Attaché, turn on the lamp.")
  await wait(() => h.heard.length === 1)
  h.send({ sessionResumptionUpdate: { newHandle: "h-1", resumable: true } })
  h.send({ goAway: { timeLeft: "5s" } })
  await wait(() => h.handles.length === 2)
  assert.deepEqual(h.handles, [undefined, "h-1"])
  assert.equal(h.log.filter((m) => m.setup)[1].setup.model, "models/gemini-4-live")
  // The new connection replays the open call. It is answerable, not re-dispatched.
  h.send({ serverContent: { inputTranscription: { text: "Attaché, turn on the lamp." } } })
  h.send({ toolCall: { functionCalls: [{ id: "c1", name: relayFunction, args: {} }] } })
  await pause(50)
  assert.equal(h.heard.length, 1)
  const reply = h.live.play("a", "Lamp on.", AbortSignal.timeout(2000))
  const r = await h.waitFor((m) => m.toolResponse)
  assert.equal(r.toolResponse.functionResponses[0].id, "c1")
  h.audio()
  h.say("Lamp on.")
  h.done()
  await reply
  // An unexpected drop also resumes, once, with the latest handle.
  h.send({ sessionResumptionUpdate: { newHandle: "h-2", resumable: true } })
  await pause(20)
  h.sockets.at(-1)!.terminate()
  await wait(() => h.handles.length === 3)
  assert.equal(h.handles[2], "h-2")
  h.send({ toolCall: { functionCalls: [{ id: "c1", name: relayFunction, args: {} }] } })
  await pause(50)
  assert.equal(h.heard.length, 1)
})

// The Calls path decides answers, handoffs, goodbye and attribution. These
// tests run it with the Gemini transport in place of GPT-Live.
async function call(t: TestContext, grace = 5000) {
  const h = await harness(t, { grace })
  const dir = mkdtempSync(join(tmpdir(), "attache-gemini-"))
  const lab = fixture(dir, { persist: false })
  t.after(() => {
    lab.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const calls = lab.install.calls
  await calls.prewarm({ id: "test", surface: "speaker", shared: false, consent: true }, "call", {
    ready: async () => {},
    play: h.live.play.bind(h.live),
    inspect: h.live.inspect.bind(h.live),
    interrupt: h.live.interrupt.bind(h.live),
    close: h.live.close.bind(h.live),
  })
  const utter = (id: string, text: string, extra: Partial<Utterance> = {}) =>
    calls.input(lab.app, "test", {
      id,
      text,
      actor: "owner",
      confidence: 1,
      direct: true,
      end: Date.now(),
      detected: Date.now(),
      ...extra,
    })
  return { ...h, lab, calls, utter }
}

test("through Calls, a fast-lane answer is spoken as the tool result and receipted once", async (t) => {
  const c = await call(t)
  c.ask("c1", "2 + 3")
  await wait(() => c.heard.length === 1)
  const pending = c.utter("c1", "2 + 3")
  const r = await c.waitFor((m) => m.toolResponse)
  assert.deepEqual(r.toolResponse.functionResponses[0].response, { say: "5" })
  c.audio()
  c.say("Five.")
  c.done()
  const request = await pending
  assert.equal(request?.state, "done")
  await wait(() => c.lab.store.rows("speech").length === 1)
  // A repeated utterance is the same request and is not processed again.
  await c.utter("c1", "2 + 3")
  assert.equal(c.responses().length, 1)
})

test("through Calls, a long request gets a short spoken handoff and the full answer privately", async (t) => {
  const c = await call(t)
  const process = c.lab.app.process.bind(c.lab.app)
  c.lab.app.process = async (id: string) => {
    await pause(4600)
    return process(id)
  }
  c.ask("c1", "2 + 3")
  await wait(() => c.heard.length === 1)
  const started = Date.now()
  const pending = c.utter("c1", "2 + 3")
  const r = await c.waitFor((m) => m.toolResponse, 1, 6000)
  const notice = r.toolResponse.functionResponses[0].response.say
  assert.ok(Date.now() - started < 5000)
  assert.ok(notice.split(/\s+/).length < 40)
  assert.match(notice, /still checking/)
  c.audio()
  c.say(notice)
  c.done()
  const request = await pending
  assert.equal(request?.payload?.privateDelivery, true)
  await wait(() => c.lab.app.inbox.get(request!.id)?.state === "done", 3000)
  const sent = c.lab.world.transport.messages(request!.id)
  assert.ok(sent.some((m) => m.text === "5" && m.origin.surface !== "speaker"))
  assert.equal(c.responses().length, 1)
})

test("through Calls, goodbye closes the transport locally without a model turn", async (t) => {
  const c = await call(t)
  c.ask("c1", "goodbye")
  await wait(() => c.heard.length === 1)
  const closed = once(c.sockets[0], "close")
  await c.utter("c1", "Goodbye.")
  await closed
  assert.equal(c.calls.connected("test", "call"), false)
  assert.equal(c.live.closed, true)
  assert.equal(c.responses().length, 0)
})

test("through Calls, overheard or unattributed speech is ignored and the model is released silently", async (t) => {
  const c = await call(t, 150)
  c.ask("tv", "Breaking news tonight.")
  await wait(() => c.heard.length === 1)
  await c.utter("tv", "Breaking news tonight.", { actor: "tv" })
  await c.utter("aside", "Can you pass the salt?", { direct: false })
  await c.utter("guest", "What time is it?", { actor: "guest" })
  const r = await c.waitFor((m) => m.toolResponse)
  assert.deepEqual(r.toolResponse.functionResponses[0].response, { say: "" })
  assert.equal(c.lab.store.rows("run").length, 0)
  assert.equal(c.lab.store.rows("speech").length, 0)
})

test("the site selects a transport by name and a Gemini family never carries a version", () => {
  const base = exampleSite()
  assert.equal(parseSite(base).voice.transport, "gpt-live")
  const gemini = {
    ...base,
    voice: { transport: "gemini-live", voice: "Kore" },
    settings: {
      ...base.settings,
      bindings: { ...base.settings.bindings, gemini: "https://generativelanguage.googleapis.com" },
    },
    secrets: { ...base.secrets, files: { ...base.secrets.files, gemini: "/run/secrets/gemini" } },
  }
  assert.deepEqual(parseSite(gemini).voice, { transport: "gemini-live", family: "live", voice: "Kore" })
  for (const family of ["gemini-4-live", "live-4", "4"])
    assert.throws(() => parseSite({ ...gemini, voice: { transport: "gemini-live", family } }))
  assert.throws(
    () => parseSite({ ...gemini, secrets: base.secrets }),
    (e) => e instanceof Fault && e.code === "missing-capability",
  )
  const elsewhere = { ...gemini.settings.bindings, gemini: "https://example.com" }
  assert.throws(() => parseSite({ ...gemini, settings: { ...gemini.settings, bindings: elsewhere } }), /auth/)
})
