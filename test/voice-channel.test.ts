import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as pause } from "node:timers/promises"
import Opus from "opusscript"
import { VoiceChannel, VoiceFrames, type Joiner } from "../src/surfaces/discord-voice.ts"
import { fixture } from "../src/fixture/app.ts"
import { discordConfig } from "../src/surfaces/discord.ts"
import { sha } from "../src/core/util.ts"

function lab(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "attache-voice-"))
  const f = fixture(dir, { persist: false })
  t.after(() => {
    f.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return f
}
function sample() {
  const pcm = Buffer.alloc(960)
  for (let i = 0; i < 480; i++)
    pcm.writeInt16LE(Math.round(5500 * Math.sin((2 * Math.PI * 440 * i) / 24000)), i * 2)
  return pcm
}
test("Opus carries 20 ms PCM, pads the tail, paces network frames, drains silence and drops interrupted output", async () => {
  const packets: Buffer[] = []
  let silent = false
  const io = new VoiceFrames({
    send: (p) => {
      packets.push(p)
      return true
    },
    silence: () => {
      silent = true
    },
    close: () => {},
  })
  const receiver = new Opus(48000, 2, Opus.Application.VOIP)
  const signal = new AbortController().signal
  try {
    const pcm = sample()
    await io.write(pcm.subarray(0, 200), "one", signal)
    assert.equal(packets.length, 0)
    await io.write(Buffer.concat([pcm.subarray(200), pcm, pcm.subarray(0, 20)]), "one", signal)
    assert.equal(packets.length, 2)
    assert.equal(io.decode(packets[0]).length, 960)
    const decoded = receiver.decode(packets[0])
    assert.equal(decoded.length, 3840)
    assert.ok(decoded.some((x) => x !== 0))
    await io.drain("one", signal)
    assert.equal(packets.length, 8)
    assert.equal(silent, true)
    const pending = io.write(Buffer.concat([pcm, pcm, pcm]), "two", signal)
    io.cancel()
    await assert.rejects(pending)
    assert.ok(packets.length <= 9)
    assert.throws(() => io.decode(Buffer.alloc(9000)))
  } finally {
    io.close()
    receiver.delete()
  }
})
test("Discord VC follows only the owner in an enabled channel, requires address, drops unrelated packets and leaves on owner exit", async (t) => {
  const { install, app, world, store } = lab(t)
  const cfg = discordConfig.parse({ owner: "1", guild: "10", bot: "2", free: [], mention: [], dm: "3" })
  let closed = 0,
    joins = 0
  let receive: (packet: Buffer) => void
  let transcript: (id: string, text: string) => void
  const heard: string[] = []
  const enter: Joiner = async (g, c, u, _adapter, input) => {
    assert.deepEqual([g, c, u], ["10", "12", "1"])
    joins++
    receive = input
    return {
      send: () => true,
      silence: () => {},
      close: () => {
        closed++
      },
    }
  }
  const voice = new VoiceChannel({
    options: { channels: ["12"], consent: false, address: "Attaché" },
    cfg,
    app: install,
    join: enter,
    send: () => true,
    admit: () => {},
    connect: (device, _, say) => {
      transcript = say
      return {
        ready: async () => {},
        audio: () => {},
        interrupt: () => {},
        close: () => {},
        inspect: async () => "unknown",
        play: async (id, text) => {
          heard.push(text)
          return { id, device: device.id, digest: sha(text), firstAudio: 1, firstContent: 2, done: 3 }
        },
      }
    },
  })
  t.after(() => voice.lost())
  install.wiring.ports.before = (ctx) => voice.command(ctx)
  const send = (text: string) => app.receive(world.turn(text))
  const state = (user_id: string, channel_id: string | null, guild_id = "10") =>
    voice.event("VOICE_STATE_UPDATE", { user_id, channel_id, guild_id, session_id: "voice" })
  state("1", "12", "40")
  state("2", "12")
  assert.equal((await send("/vc")).state, "failed")
  state("1", "99")
  assert.equal((await send("/vc join")).state, "failed")
  assert.equal(joins, 0)
  voice.event("GUILD_CREATE", {
    id: "10",
    voice_states: [{ user_id: "1", channel_id: "12", session_id: "active" }],
  })
  assert.equal((await send("/vc join")).state, "done")
  assert.equal(joins, 1)
  const encoder = new Opus(24000, 1, Opus.Application.VOIP)
  t.after(() => encoder.delete())
  receive!(encoder.encode(sample(), 480))
  transcript!("asr", "Turn off the lights")
  assert.equal(world.home.writes, 0)
  transcript!("ask", "Hey Attaché, 2 + 2?")
  for (let i = 0; i < 30 && !heard.length; i++) await pause(20)
  assert.deepEqual(heard, ["4"])
  await pause(10)
  const metrics = store.rows<{ name: string }>("metric").map((x) => x.data.name)
  assert.ok(metrics.includes("voice-dispatched") && !metrics.includes("spoken"))
  state("7", null)
  assert.equal(closed, 0)
  state("1", null)
  assert.equal(closed, 1)
  assert.equal(install.calls.devices.size, 0)
  transcript!("late", "Attaché, turn off the bedroom lights")
  assert.equal(world.home.writes, 0)
  state("1", "12")
  assert.equal((await send("/vc")).state, "done")
  assert.equal((await send("/vc leave")).state, "done")
  assert.equal(closed, 2)
})
test("a response finishing after disconnection goes to the private destination, never a later call on the device", async (t) => {
  const { install, app, world } = lab(t)
  let started!: () => void, release!: () => void
  const ready = new Promise<void>((r) => {
      started = r
    }),
    answer = new Promise<void>((r) => {
      release = r
    })
  const device = { id: "room", room: "Studio", surface: "speaker" as const, shared: false, consent: true }
  const endpoint = {
    ready: async () => {},
    play: async () => assert.fail(),
    inspect: async () => "unknown" as const,
    interrupt: () => {},
    close: () => {},
  }
  app.ports.answer = async () => {
    started()
    await answer
    return { text: "The last one was blue." }
  }
  await install.calls.prewarm(device, "first", endpoint)
  const r = install.calls.input(app, "room", {
    id: "one",
    text: "Which color did I pick?",
    actor: "owner",
    direct: true,
    confidence: 1,
    end: Date.now(),
    detected: Date.now(),
  })
  await ready
  install.calls.disconnect("room")
  await install.calls.prewarm(device, "second", endpoint)
  release()
  const result = await r
  assert.equal(result?.state, "done")
  const letters = world.transport.messages(result!.id)
  assert.equal(letters.length, 1)
  assert.equal(letters[0].origin.venue, "owner-dm")
  assert.equal(letters[0].origin.surface, "discord")
})
