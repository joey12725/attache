// The Home Assistant assistant_voice routes, served by Attaché with Hermes's wire shapes:
//   POST /v1/voice/speakers/prewarm   → {"ok": true}; warms a speech session
//   POST /v1/voice/stt                WAV in → {"text"}
//   POST /v1/voice/speakers/turn      {"text","device_id","conversation_id"} → NDJSON
//                                         {"type":"start","turn_id"} {"type":"delta","text"} … {"type":"done","text"}
//   GET  /v1/voice/speakers/audio/ID  that turn's speech as a streaming 24 kHz mono WAV
//   POST /v1/voice/tts                {"text"} → streaming WAV, read verbatim
// A speaker turn enters the runtime through the native voice path (Calls.input), so shared-room
// disclosure, the 4-second handoff and private delivery of long answers all apply. Each spoken
// reply is synthesized into the turn's audio, which Home Assistant fetches by turn id.
import type { IncomingMessage, ServerResponse } from "node:http"
import { randomBytes } from "node:crypto"
import type { SecretSource } from "../adapters/http.ts"
import type { Installation } from "../core/installation.ts"
import { readRequest } from "../core/server.ts"
import { Fault, failure, key, minute, sha } from "../core/util.ts"
import { authorizer, sendJson, authFailed, type Caller, type Handler } from "./hermes-compat.ts"
import type { Transcribe } from "./memos.ts"
import { LiveVoice, type Device, type Speech, type VoiceEndpoint } from "./voice.ts"

export const RATE = 24000
export function wavHeader(rate = RATE) {
  // Streaming header with maximal sizes; players read until EOF (Hermes's wav_header).
  const size = 0x7ffffff0
  const b = Buffer.alloc(44)
  b.write("RIFF", 0)
  b.writeUInt32LE(size + 36, 4)
  b.write("WAVEfmt ", 8)
  b.writeUInt32LE(16, 16)
  b.writeUInt16LE(1, 20)
  b.writeUInt16LE(1, 22)
  b.writeUInt32LE(rate, 24)
  b.writeUInt32LE(rate * 2, 28)
  b.writeUInt16LE(2, 32)
  b.writeUInt16LE(16, 34)
  b.write("data", 36)
  b.writeUInt32LE(size, 40)
  return b
}

// Speech synthesis: text in, 24 kHz mono 16-bit PCM out through the sink.
export type Synth = {
  prewarm(): void
  speak(text: string, sink: (pcm: Buffer) => void, signal: AbortSignal): Promise<void>
  close(): void
}

// Split long replies so each piece stays inside one realtime response.
export function pieces(text: string, max = 1200) {
  const out: string[] = []
  let rest = text.trim()
  while (rest.length > max) {
    const cut = Math.max(rest.lastIndexOf(". ", max), rest.lastIndexOf("\n", max), rest.lastIndexOf(" ", max))
    const at = cut > max / 3 ? cut + 1 : max
    out.push(rest.slice(0, at).trim())
    rest = rest.slice(at).trim()
  }
  if (rest) out.push(rest)
  return out
}

// Pooled realtime sessions on the model proxy, as Hermes keeps a warm spare. A session speaks one
// text at a time; idle sessions close after idleMs.
export function liveSynth(options: {
  base: string
  credential: (signal: AbortSignal) => Promise<string>
  transcription: string
  model?: string
  voice?: string
  idleMs?: number
}): Synth {
  type Pooled = { voice: LiveVoice; sink?: (pcm: Buffer) => void; used: number }
  const idle: Pooled[] = []
  let warming: Promise<Pooled> | undefined
  const idleMs = options.idleMs ?? 45_000
  const open = async () => {
    const p: Pooled = { used: Date.now() } as Pooled
    p.voice = new LiveVoice({
      base: options.base,
      device: "ha-voice",
      credential: options.credential,
      transcription: options.transcription,
      model: options.model,
      voice: options.voice,
      transcript: () => {},
      output: {
        write: async (pcm) => {
          p.sink?.(pcm)
          const t = Date.now()
          return { audibleAt: t, contentAt: t }
        },
        drain: async () => Date.now(),
        cancel: () => {},
      },
    })
    await p.voice.ready(AbortSignal.timeout(10_000))
    return p
  }
  const reap = setInterval(() => {
    for (let i = idle.length - 1; i >= 0; i--)
      if (Date.now() - idle[i].used > idleMs) idle.splice(i, 1)[0].voice.close()
  }, 5000)
  reap.unref()
  const take = async () => {
    const ready = idle.pop()
    if (ready && ready.voice.socket?.readyState === 1) return ready
    ready?.voice.close()
    if (warming) {
      const w = warming
      warming = undefined
      const p = await w.catch(() => undefined)
      if (p) return p
    }
    return open()
  }
  return {
    prewarm() {
      if (idle.length || warming) return
      warming = open()
      warming.catch(() => (warming = undefined))
    },
    async speak(text, sink, signal) {
      const p = await take()
      p.sink = sink
      try {
        for (const part of pieces(text)) await p.voice.play(key(randomBytes(8).toString("hex")), part, signal)
        p.sink = undefined
        p.used = Date.now()
        idle.push(p)
      } catch (e) {
        p.voice.close()
        throw e
      }
    },
    close() {
      clearInterval(reap)
      for (const p of idle.splice(0)) p.voice.close()
      void warming?.then((p) => p.voice.close()).catch(() => {})
    },
  }
}

class Turn {
  id = "jt-" + randomBytes(6).toString("hex")
  created = Date.now()
  text = ""
  audio: Buffer[] = []
  bytes = 0
  done = false
  speaking: Promise<void> = Promise.resolve()
  waiters = new Set<() => void>()
  poke() {
    for (const w of this.waiters) w()
    this.waiters.clear()
  }
  changed(ms: number) {
    return new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms)
      this.waiters.add(() => {
        clearTimeout(t)
        resolve()
      })
    })
  }
}

// The runtime's transport endpoint for one Home Assistant speaker. A reply the runtime delivers
// joins the current HTTP turn's text and is synthesized into its audio.
class SpeakerEndpoint implements VoiceEndpoint {
  device: string
  synth?: Synth
  turn?: Turn
  heard = new Map<string, Speech>()
  constructor(device: string, synth?: Synth) {
    this.device = device
    this.synth = synth
  }
  async ready() {}
  async play(id: string, text: string): Promise<Speech> {
    const old = this.heard.get(id)
    if (old) return old
    const t = this.turn
    if (!t || t.done) throw new Fault("unavailable")
    t.text += (t.text ? " " : "") + text.trim()
    if (this.synth) {
      const synth = this.synth
      t.speaking = t.speaking.then(() =>
        synth
          .speak(
            text,
            (pcm) => {
              t.audio.push(pcm)
              t.bytes += pcm.length
              t.poke()
            },
            AbortSignal.timeout(120_000),
          )
          .catch(() => {}),
      )
    }
    t.poke()
    const speech: Speech = {
      id,
      device: this.device,
      done: Date.now(),
      digest: sha(text),
      transportOnly: true,
    }
    this.heard.set(id, speech)
    if (this.heard.size > 256) this.heard.delete(this.heard.keys().next().value!)
    return speech
  }
  async inspect(id: string) {
    return this.heard.get(id) ?? ("unknown" as const)
  }
  interrupt() {}
  close() {}
}

export type SpeakerRoom = { room?: string; shared?: boolean; consent?: boolean }

export function haVoice(options: {
  app: Installation
  callers: Caller[]
  credentials: SecretSource
  transcribe?: Transcribe
  synth?: Synth
  // Home Assistant device ids to rooms, like Hermes's speakers.rooms.
  rooms?: Record<string, SpeakerRoom>
  idleMs?: number
  maxWaitMs?: number
}): Handler & { close(): void; turns: Map<string, Turn> } {
  const auth = authorizer(options.callers, options.credentials)
  const { app } = options
  const turns = new Map<string, Turn>()
  const speakers = new Map<string, { call: string; endpoint: SpeakerEndpoint; used: number }>()
  const idleMs = options.idleMs ?? 45_000
  const sweep = setInterval(() => {
    for (const [id, t] of turns) if (Date.now() - t.created > 10 * minute) turns.delete(id)
  }, 30_000)
  sweep.unref()

  async function stream(res: ServerResponse, t: Turn) {
    res.writeHead(200, { "content-type": "audio/wav" })
    res.write(wavHeader())
    let i = 0
    let carry: Buffer | undefined
    for (;;) {
      while (i < t.audio.length) {
        let chunk = t.audio[i++]
        if (carry) {
          chunk = Buffer.concat([carry, chunk])
          carry = undefined
        }
        if (chunk.length % 2) {
          carry = chunk.subarray(chunk.length - 1)
          chunk = chunk.subarray(0, chunk.length - 1)
        }
        if (chunk.length && !res.write(chunk)) await new Promise((r) => res.once("drain", r))
      }
      if (t.done && i >= t.audio.length) break
      if (res.destroyed) return
      await t.changed(1000)
    }
    res.end()
  }

  function speaker(deviceId: string) {
    const name = "speaker." + (deviceId ? key(deviceId).slice(0, 16) : "unknown")
    const room = options.rooms?.[deviceId] ?? {}
    const device: Device = {
      id: name,
      room: room.room ?? "home",
      surface: "speaker",
      shared: room.shared ?? true,
      consent: room.consent ?? false,
    }
    let s = speakers.get(name)
    const fresh = !s || Date.now() - s.used > idleMs || !app.calls.connected(name, s.call)
    if (fresh) {
      s = {
        call: key(name, randomBytes(8).toString("hex")),
        endpoint: new SpeakerEndpoint(name, options.synth),
        used: Date.now(),
      }
      speakers.set(name, s)
    }
    return { device, s: s!, fresh }
  }

  async function turnRoute(req: IncomingMessage, res: ServerResponse) {
    let body: Record<string, unknown> = {}
    try {
      body = JSON.parse((await readRequest(req, 64_000)).toString() || "{}")
    } catch {
      return sendJson(res, 400, { error: "invalid json" })
    }
    const text = String(body.text ?? "").trim()
    const deviceId = String(body.device_id ?? "")
    res.writeHead(200, { "content-type": "application/x-ndjson" })
    const emit = (obj: unknown) => {
      if (!res.writableEnded) res.write(JSON.stringify(obj) + "\n")
    }
    const t = new Turn()
    turns.set(t.id, t)
    emit({ type: "start", turn_id: t.id })
    let sent = 0,
      last = Date.now()
    const flush = () => {
      if (t.text.length > sent) {
        emit({ type: "delta", text: t.text.slice(sent) })
        sent = t.text.length
        last = Date.now()
      } else if (Date.now() - last > 15_000) {
        emit({ type: "ping" })
        last = Date.now()
      }
    }
    try {
      const { device, s, fresh } = speaker(deviceId)
      if (fresh) await app.calls.prewarm(device, s.call, s.endpoint)
      s.endpoint.turn = t
      s.used = Date.now()
      if (text) {
        const now = app.runtime.store.clock.now()
        let settled = false
        const pending = app.calls
          .input(app.runtime, device.id, {
            id: t.id,
            text,
            actor: "owner",
            confidence: 1,
            direct: true,
            end: now,
            detected: now,
          })
          .finally(() => (settled = true))
        const deadline = Date.now() + (options.maxWaitMs ?? 300_000)
        while (!settled && Date.now() < deadline) {
          flush()
          await t.changed(1000)
        }
        const run = await pending
        // The answer may still be on its way out of the outbox.
        const grace = Date.now() + 10_000
        while (
          Date.now() < grace &&
          run &&
          (app.runtime.inbox.get(run.id)?.state === "delivering" ||
            (!t.text && app.runtime.inbox.get(run.id)?.state === "running"))
        ) {
          flush()
          await t.changed(500)
        }
      }
      flush()
      s.used = Date.now()
      if (s.endpoint.turn === t) s.endpoint.turn = undefined
      emit({ type: "done", text: t.text.trim() })
    } catch (e) {
      emit({ type: "error", message: e instanceof Error ? e.message : String(e) })
    } finally {
      void t.speaking.finally(() => {
        t.done = true
        t.poke()
      })
      res.end()
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
    const routes = ["/v1/voice/speakers/prewarm", "/v1/voice/stt", "/v1/voice/speakers/turn", "/v1/voice/tts"]
    const audio = path.match(/^\/v1\/voice\/speakers\/audio\/([^/]{1,64})$/)
    if (!routes.includes(path) && !audio) return false
    if ((audio && req.method !== "GET") || (!audio && req.method !== "POST")) return false
    if (!(await auth(req, "voice"))) {
      authFailed(res)
      return true
    }
    if (path.endsWith("/prewarm")) {
      options.synth?.prewarm()
      sendJson(res, 200, { ok: true })
      return true
    }
    if (path.endsWith("/stt")) {
      const bytes = await readRequest(req, 25_000_000)
      if (!options.transcribe) {
        sendJson(res, 502, { error: "transcription is not configured" })
        return true
      }
      try {
        const text = await options.transcribe(
          { bytes, type: "audio/wav", name: "speech.wav" },
          AbortSignal.timeout(60_000),
        )
        sendJson(res, 200, { text: text.trim() })
      } catch (e) {
        // An empty, unreadable or refused transcript reads as nothing said, like Hermes's empty text.
        const code = failure(e)
        if (code === "partial" || code === "auth") sendJson(res, 200, { text: "" })
        else sendJson(res, 502, { error: "transcription " + code })
      }
      return true
    }
    if (path.endsWith("/turn")) {
      await turnRoute(req, res)
      return true
    }
    if (audio) {
      const t = turns.get(audio[1])
      if (!t) sendJson(res, 404, { error: "unknown turn" })
      else await stream(res, t)
      return true
    }
    // tts
    let text = ""
    try {
      text = String(JSON.parse((await readRequest(req, 64_000)).toString() || "{}").text ?? "").trim()
    } catch {}
    if (!text) {
      sendJson(res, 400, { error: "empty text" })
      return true
    }
    if (!options.synth) {
      sendJson(res, 503, { error: "speech is not configured" })
      return true
    }
    const t = new Turn()
    void options.synth
      .speak(
        text,
        (pcm) => {
          t.audio.push(pcm)
          t.poke()
        },
        AbortSignal.timeout(120_000),
      )
      .catch(() => {})
      .finally(() => {
        t.done = true
        t.poke()
      })
    await stream(res, t)
    return true
  }
  return Object.assign(handle, {
    turns,
    close() {
      clearInterval(sweep)
      options.synth?.close()
      for (const [name] of speakers) app.calls.disconnect(name)
    },
  })
}
