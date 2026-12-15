import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import type { AddressInfo } from "node:net"
import { join } from "node:path"
import { setTimeout as pause } from "node:timers/promises"
import { WebSocket } from "ws"
import { fixture } from "../src/fixture/app.ts"
import { serve } from "../src/core/server.ts"
import { voiceBridge } from "../src/surfaces/bridge.ts"
import { voiceCallPath, speakerIdentity, Uplink } from "../src/surfaces/voice-call.ts"
import { sha, token } from "../src/core/util.ts"
const wait = async (predicate: () => boolean) => {
  for (let n = 0; n < 200 && !predicate(); n++) await pause(10)
  assert.ok(predicate())
}

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "attache-legacy-")),
    lab = fixture(dir, { persist: false })
  const keys = new Map([
    ["glasses", token()],
    ["bedroom", token()],
  ])
  const server = serve({
    jobs: lab.install.jobs,
    clients: [],
    credentials: async () => "",
    readiness: () => ({ mode: "fixture", ok: true, gaps: [] }),
  })
  const heard: Buffer[] = [],
    answers: string[] = []
  let starts = 0,
    question = "Attaché, how much is 15 + 17?"
  const stop = voiceBridge(
    server,
    lab.install,
    {
      glasses: { surface: "glasses", shared: false, consent: false },
      bedroom: { surface: "speaker", shared: true, consent: false, room: "Bedroom" },
    },
    async (name) => keys.get(name)!,
    (device, output, transcript) => {
      starts++
      return {
        ready: async () => {},
        interrupt: output.cancel,
        close: () => {},
        inspect: async () => "unknown",
        play: async (id, text, signal) => {
          answers.push(text)
          const before = await output.write(Buffer.alloc(500, 2), id, signal)
          await output.write(Buffer.alloc(700, 2), id, signal)
          const done = await output.drain(id, signal)
          return {
            id,
            digest: sha(text),
            device: device.id,
            firstAudio: before.audibleAt,
            firstContent: before.contentAt!,
            done,
          }
        },
        audio: (pcm) => {
          heard.push(Buffer.from(pcm))
          transcript("in" + heard.length, question)
        },
      }
    },
    () => {},
    {
      glasses: { firmware: "glasses-android", identity: "personal-button", address: "Attaché" },
      bedroom: { firmware: "bedroom-1", identity: "attributed", address: "Attaché" },
    },
  )
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => {
    stop()
    server.close()
    lab.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const base = "ws://127.0.0.1:" + (server.address() as AddressInfo).port
  async function socket(name: string, bearer = name, url = voiceCallPath) {
    const client = new WebSocket(base + url, {
      headers: {
        "X-Attache-Device": name,
        "X-Attache-Client": name,
        Authorization: "Bearer " + keys.get(bearer),
      },
    })
    const events: { type: string; id?: string; value?: string; resumed?: boolean }[] = [],
      frames: Buffer[] = []
    client.on("message", (msg, binary) => {
      if (binary) frames.push(Buffer.from(msg as Buffer))
      else events.push(JSON.parse(msg.toString()))
    })
    await once(client, "open")
    const send = (msg: object) => client.send(JSON.stringify(msg))
    const start = (resume?: string) => {
      send({
        type: "hello",
        fw: name === "glasses" ? "glasses-android" : "bedroom-1",
        caps: ["agent", "resume", "session"],
      })
      send({ type: "call_start", trigger: name === "glasses" ? "button" : "wake", preroll_ms: 0, resume })
    }
    const ready = async () => {
      await wait(() => events.some((x) => x.type === "ready"))
      return events.find((x) => x.type === "call")!
    }
    const end = async () => {
      const done = once(client, "close")
      send({ type: "hangup", reason: "user" })
      await done
    }
    return { client, events, frames, send, start, ready, end, speak: () => client.send(Buffer.alloc(640, 3)) }
  }
  return {
    socket,
    lab,
    heard,
    answers,
    starts: () => starts,
    question: (v: string) => {
      question = v
    },
  }
}

test("Voice Call 1 converts contiguous frames at 16 to 24 kHz with signed sample continuity", () => {
  const src = Buffer.alloc(640)
  for (let i = 0; i < 320; i++) src.writeInt16LE(-12000 + i * 32, i * 2)
  const processor = new Uplink()
  const first = processor.convert(src),
    next = processor.convert(src)
  assert.equal(first.length, 960)
  assert.equal(first.readInt16LE(0), -12000)
  assert.equal(first.readInt16LE(958), src.readInt16LE(638))
  assert.equal(next.readInt16LE(0), Math.round((first.readInt16LE(958) - 24000) / 3))
  assert.throws(() => processor.convert(src.subarray(0, 639)))
})
test("Voice Call 1 checks device scopes, sends real packet sizes, waits for drained and preserves the same session through reconnect", async (t) => {
  const { socket, lab, starts, answers, heard, question } = await setup(t)
  await assert.rejects(socket("glasses", "bedroom"))
  await assert.rejects(socket("glasses", "glasses", "/v1/voice"))
  const s = await socket("glasses")
  s.start()
  const { id } = await s.ready()
  assert.ok(id)
  assert.deepEqual(
    s.events.slice(0, 4).map((e) => e.type),
    ["hello", "accepted", "call", "ready"],
  )
  s.send({ type: "ping" })
  await wait(() => s.events.some((e) => e.type === "pong"))
  question("Turn off the bedroom lights")
  s.speak()
  await wait(() => heard.length === 1)
  assert.equal(heard[0].length, 960)
  assert.equal(lab.store.rows("run").length, 0)
  question("Dispatch, turn off the bedroom lights.")
  s.speak()
  await wait(() => heard.length === 2)
  assert.equal(lab.store.rows("run").length, 0)
  assert.equal(lab.world.home.writes, 0)
  question("Hey Attaché, 18 + 7?")
  s.speak()
  await wait(() => s.frames.length === 2)
  assert.deepEqual(
    s.frames.map((f) => f.length),
    [960, 960],
  )
  assert.deepEqual(answers, ["25"])
  assert.equal(lab.store.rows("speech").length, 0)
  await pause(45)
  s.send({ type: "drained" })
  await wait(() => lab.store.rows("speech").length === 1)
  const stats = lab.store.rows<{ name: string }>("metric").map((x) => x.data.name)
  assert.ok(stats.includes("voice-drained") && !stats.includes("spoken"))
  s.client.terminate()
  await wait(() => !lab.install.calls.devices.size)
  const wrong = await socket("bedroom")
  const rejected = once(wrong.client, "close")
  wrong.start(id)
  await rejected
  assert.equal(lab.install.calls.devices.size, 0)
  const resumed = await socket("glasses")
  resumed.start(id)
  const call = await resumed.ready()
  assert.equal(call.id, id)
  assert.equal(call.resumed, true)
  assert.equal(starts(), 1)
  assert.equal(lab.world.home.writes, 0)
  await resumed.end()
  assert.equal(lab.install.calls.devices.size, 0)
  assert.equal(lab.store.rows("memory-pending").length, 0)
})
test("a speaker wake cannot authorize its own transcript. Verified attribution expires and is single use", async (t) => {
  const { socket, lab, answers, heard, question } = await setup(t)
  const speaker = await socket("bedroom")
  speaker.start()
  await speaker.ready()
  question("Turn off the bedroom lights")
  speaker.speak()
  await wait(() => heard.length === 1)
  const verify = (id: string, actor: string, end = Date.now()) =>
    speakerIdentity(lab.install, "bedroom", { id, actor, end, direct: true, confidence: 0.97 })
  assert.throws(() => verify("old", "owner", Date.now() - 12000))
  verify("screen", "tv")
  speaker.speak()
  await wait(() => heard.length === 2)
  assert.equal(lab.world.home.writes, 0)
  verify("owner-a", "owner")
  speaker.speak()
  await wait(() => answers.length === 1 && speaker.frames.length === 2)
  assert.equal(lab.world.home.writes, 2)
  await pause(45)
  speaker.send({ type: "drained" })
  await wait(() => lab.store.rows("speech").length === 1)
  assert.equal(verify("owner-a", "owner").accepted, false)
  speaker.speak()
  await wait(() => heard.length === 4)
  assert.equal(answers.length, 1)
  await speaker.end()
})
