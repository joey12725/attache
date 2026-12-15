import { test, type TestContext } from "node:test"
import { once } from "node:events"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AddressInfo } from "node:net"
import { WebSocketServer, type WebSocket } from "ws"
import { fixture } from "../src/fixture/app.ts"
import { LiveVoice, type AudioOutput } from "../src/surfaces/voice.ts"
import { SpeechOnset } from "../src/surfaces/pcm.ts"
import { spokenMatches } from "../src/surfaces/spoken.ts"
import { sha, token, Fault } from "../src/core/util.ts"

async function mock(
  t: TestContext,
  options: { wrongSession?: boolean; wrongTranscript?: boolean; output?: Partial<AudioOutput> } = {},
) {
  const service = new WebSocketServer({ host: "127.0.0.1", port: 0 })
  await once(service, "listening")
  const secret = token()
  let ws!: WebSocket
  const log: { type: string; audio?: string; response_id?: string; response?: Record<string, unknown> }[] = []
  const writes: Buffer[] = [],
    heard: string[] = [],
    drains: string[] = []
  let cancels = 0
  const send = (msg: unknown) => ws.send(JSON.stringify(msg))
  service.on("connection", (socket, req) => {
    assert.equal(req.headers.authorization === "Bearer " + secret, true)
    assert.equal(req.url, "/v1/realtime?model=live-test")
    ws = socket
    ws.on("message", (data) => {
      const msg = JSON.parse(String(data))
      log.push(msg)
      if (msg.type === "session.update") {
        const session = msg.session
        assert.equal(session.audio.input.turn_detection.create_response, false)
        assert.equal(session.audio.input.transcription.language, "en")
        assert.equal(session.audio.input.transcription.model, "live-transcript")
        if (options.wrongTranscript) session.audio.input.transcription.model = "unrelated"
        if (options.wrongSession) session.audio.input.turn_detection.create_response = true
        send({ type: "session.updated", session })
      }
    })
  })
  const live = new LiveVoice({
    device: "test",
    base: "http://127.0.0.1:" + (service.address() as AddressInfo).port + "/v1",
    model: "live-test",
    transcription: "live-transcript",
    credential: async () => secret,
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
  const waitFor = async (type: string, n = 1) => {
    const signal = AbortSignal.timeout(2000)
    let found
    while (!(found = log.filter((m) => m.type === type)[n - 1])) await once(ws, "message", { signal })
    return found
  }
  const opened = live.ready(AbortSignal.timeout(2500))
  if (options.wrongSession || options.wrongTranscript) await assert.rejects(opened)
  else await opened
  const begin = (id: string, r = "r1") =>
    send({ type: "response.created", response: { id: r, metadata: { attache: id } } })
  const delta = (r = "r1") =>
    send({
      type: "response.output_audio.delta",
      response_id: r,
      delta: Buffer.from([1, 4, 2, 3]).toString("base64"),
    })
  const finish = (transcript?: string, r = "r1", status = "completed") =>
    send({
      type: "response.done",
      response: {
        id: r,
        status,
        output: [{ role: "assistant", content: [{ type: "output_audio", transcript }] }],
      },
    })
  return { live, log, heard, drains, writes, send, begin, delta, finish, waitFor, cancels: () => cancels }
}
test("the Realtime socket isolates each reply, filters foreign audio and credits matched speech only after device drain", async (t) => {
  const { live, waitFor, heard, writes, drains, log, send, begin, delta, finish } = await mock(t)
  live.audio(Buffer.from([55, 0]))
  const audio = await waitFor("input_audio_buffer.append")
  assert.equal(audio.audio, "NwA=")
  send({
    type: "conversation.item.input_audio_transcription.completed",
    item_id: "u1",
    transcript: "When do we leave?",
  })
  const text = "At 6:30 PM.",
    signal = AbortSignal.timeout(2000)
  const answer = live.play("a", text, signal)
  const q = await waitFor("response.create")
  assert.equal(q.response?.conversation, "none")
  assert.ok(!JSON.stringify(q).includes("When do we leave?"))
  assert.ok(JSON.stringify(q.response?.input).includes(text))
  assert.ok(!String(q.response?.instructions).includes(text))
  begin("a")
  delta("stale")
  delta()
  send({ type: "response.output_audio_transcript.done", response_id: "r1", transcript: "At six thirty p.m." })
  finish("At six thirty PM.")
  const receipt = await answer
  assert.deepEqual(writes, [Buffer.from([1, 4, 2, 3])])
  assert.deepEqual(drains, ["a"])
  assert.deepEqual(heard, ["u1 When do we leave?"])
  assert.deepEqual(receipt, {
    id: "a",
    device: "test",
    firstAudio: 31,
    firstContent: 37,
    done: 50,
    digest: sha(text),
  })
  assert.deepEqual(await live.play("a", text, signal), receipt)
  assert.equal(log.filter((row) => row.type === "response.create").length, 1)
  await assert.rejects(live.play("a", "At seven.", signal))
})
test("playback cannot get a receipt for a changed number, absent transcript, partial audio or a failed response", async (t) => {
  const { live, waitFor, begin, delta, finish } = await mock(t)
  for (const [i, value] of ["Five", undefined, "Four", "Four"].entries()) {
    const id = "case-" + i,
      r = "response-" + i
    const pending = assert.rejects(
      live.play(id, "4", AbortSignal.timeout(2000)),
      (e: unknown) => e instanceof Fault && e.code === "partial",
    )
    await waitFor("response.create", i + 1)
    begin(id, r)
    if (i !== 2) delta(r)
    finish(value, r, i === 3 ? "failed" : "completed")
    await pending
    assert.equal(await live.inspect(id), "unknown")
  }
})
test("interruption cancels only the old response. A delayed write failure cannot cut off its replacement", async (t) => {
  let reject!: (err: Error) => void
  let notify!: () => void
  const entered = new Promise<void>((resolve) => {
    notify = resolve
  })
  const { live, waitFor, begin, send, delta, finish, cancels } = await mock(t, {
    output: {
      write: async (_pcm, id) =>
        id === "a"
          ? new Promise((_resolve, r) => {
              reject = r
              notify()
            })
          : { audibleAt: 11, contentAt: 14 },
    },
  })
  const old = assert.rejects(
    live.play("a", "One", AbortSignal.timeout(3000)),
    (e: unknown) => e instanceof Fault && e.code === "cancelled",
  )
  await waitFor("response.create")
  begin("a")
  delta()
  await entered
  send({ type: "input_audio_buffer.speech_started" })
  await old
  assert.equal((await waitFor("response.cancel")).response_id, "r1")
  const second = live.play("b", "Two", AbortSignal.timeout(2000))
  await waitFor("response.create", 2)
  begin("b", "r2")
  reject(Error("late device close"))
  finish("One")
  delta("r2")
  finish("Two", "r2")
  assert.equal((await second).id, "b")
  assert.equal(cancels(), 1)
})
test("a provider that silently enables automatic replies fails prewarm", async (t) => {
  await mock(t, { wrongSession: true })
})
test("an unverified voice answer goes privately exactly once and never gets a spoken receipt", async (t) => {
  const { live, waitFor, begin, delta, finish } = await mock(t)
  const dir = mkdtempSync(join(tmpdir(), "attache-fallback-"))
  const lab = fixture(dir, { persist: false })
  t.after(() => {
    lab.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const calls = lab.install.calls
  // The mock socket has already negotiated its session.
  await calls.prewarm({ id: "test", surface: "speaker", shared: true, consent: true }, "call", {
    ready: async () => {},
    play: live.play.bind(live),
    inspect: live.inspect.bind(live),
    interrupt: live.interrupt.bind(live),
    close: live.close.bind(live),
  })
  const event = {
    id: "u1",
    text: "2 + 3",
    actor: "owner" as const,
    confidence: 1,
    direct: true,
    end: Date.now(),
    detected: Date.now(),
  }
  const answer = calls.input(lab.app, "test", event)
  const msg = await waitFor("response.create")
  const { attache } = msg.response!.metadata as { attache: string }
  begin(attache)
  delta()
  finish("Six")
  const r = await answer
  assert.equal(r?.state, "done")
  assert.equal(r?.payload?.speechFallback, true)
  assert.equal(lab.store.rows("speech").length, 0)
  await calls.input(lab.app, "test", event)
  const sent = lab.world.transport.messages(r!.id)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].origin.venue, "owner-dm")
  assert.equal(sent[0].text, "5")
})
test("English speech comparison preserves sign, precision, units, currency and negation", () => {
  for (const [a, b] of [
    ["6.38 US quarts.", "Six point three eight US quarts"],
    ["It’s $4.20", "It's four dollars and twenty cents"],
    ["27%", "twenty-seven percent"],
  ])
    assert.equal(spokenMatches(a, b), true)
  for (const [a, b] of [
    ["6.38", "six point three"],
    ["-5", "five"],
    ["3:40 am", "three forty pm"],
    ["$4", "four"],
    ["It isn't closed", "It is closed"],
    ["one pint", "one quart"],
  ])
    assert.equal(spokenMatches(a, b), false)
})

test("only the quiet start is trimmed and chunk boundaries cannot cut a consonant, middle pause or ending", () => {
  for (const rate of [8000, 16000, 22050, 24000, 44100, 48000]) {
    const lead = Math.ceil(rate * 0.03)
    for (const quiet of [0, 2, lead - 1, lead, lead + 1, Math.round(rate * 0.25)]) {
      const stream = Buffer.alloc((quiet + rate) * 2)
      for (let i = 0; i < quiet; i++) stream.writeInt16LE((i % 65) - 32, i * 2)
      stream.writeInt16LE(-33, quiet * 2)
      stream.writeInt16LE(1043, (quiet + 10) * 2)
      stream.writeInt16LE(-32768, (quiet + Math.floor(rate / 2)) * 2)
      for (const block of [34, 480, 1416, 8192, 65536]) {
        const filter = new SpeechOnset(rate),
          delivered: Buffer[] = []
        for (let i = 0; i < stream.length; i += block) {
          const bytes = filter.accept(stream.subarray(i, i + block))
          if (bytes) delivered.push(bytes)
        }
        assert.deepEqual(Buffer.concat(delivered), stream.subarray(2 * Math.max(0, quiet - lead)))
      }
    }
  }
  const f = new SpeechOnset(24000)
  assert.throws(() => f.accept(Buffer.alloc(1)), /partial/)
  assert.throws(() => new SpeechOnset(0), /bad-input/)
  for (let i = 0; i < 1000; i++) assert.equal(f.accept(Buffer.alloc(480)), undefined)
})
test("even a matching transcript cannot earn credit when the only synthesized audio was silent", async (t) => {
  const { live, send, begin, finish, waitFor, writes, drains } = await mock(t)
  const play = assert.rejects(
    live.play("silent", "At six.", AbortSignal.timeout(2500)),
    (e: unknown) => e instanceof Fault && e.code === "partial",
  )
  await waitFor("response.create")
  begin("silent")
  send({ type: "response.audio.delta", response_id: "r1", delta: Buffer.alloc(28800).toString("base64") })
  finish("At six.")
  await play
  assert.deepEqual(writes, [])
  assert.deepEqual(drains, [])
  assert.equal(live.responses.has("silent"), false)
})
test("a long silent prefix straddling server frames is bounded and a new reply gets independent playback", async (t) => {
  const { live, send, begin, finish, waitFor, writes, drains } = await mock(t)
  for (const index of [1, 2]) {
    const request = "speech" + index,
      response = "r" + index
    const play = live.play(request, "Ready.", AbortSignal.timeout(3000))
    await waitFor("response.create", index)
    begin(request, response)
    const packet = (pcm: Buffer) =>
      send({ type: "response.audio.delta", response_id: response, delta: pcm.toString("base64") })
    packet(Buffer.alloc(24000))
    const start = Buffer.alloc(120)
    start.writeInt16LE(-456, 78)
    packet(start)
    packet(Buffer.alloc(2400))
    finish("Ready.", response)
    await play
    assert.equal(writes.at(-2)?.length, 1440 + 120 - 78)
    assert.equal(writes.at(-2)?.readInt16LE(1440), -456)
    assert.deepEqual(writes.at(-1), Buffer.alloc(2400))
  }
  assert.equal(writes.length, 4)
  assert.deepEqual(drains, ["speech1", "speech2"])
})
test("a conflicting transcription setting prevents a live session from accepting audio", async (t) => {
  await mock(t, { wrongTranscript: true })
})
