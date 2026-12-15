import type { Server } from "node:http"
import { setTimeout as delay } from "node:timers/promises"
import { WebSocket, WebSocketServer } from "ws"
import { z } from "zod"
import type { SecretSource } from "../adapters/http.ts"
import type { Installation } from "../core/installation.ts"
import { assistantName } from "../core/names.ts"
import { bounded, Fault, hour, key, matches, minute, requireThat, sensitive, token } from "../core/util.ts"
import type { Connector } from "./bridge.ts"
import type { AudioOutput, Device, VoiceEndpoint } from "./voice.ts"

const id = z.string().regex(/^[\w.-]{1,150}$/)
export const voiceCall = z
  .object({
    firmware: id,
    identity: z.enum(["personal-button", "attributed"]),
    address: z
      .string()
      .regex(/^[\p{L} -]{1,25}$/u)
      .default(() => assistantName()),
  })
  .strict()
type Binding = z.infer<typeof voiceCall>
const input = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), fw: id, caps: z.array(id).max(12).optional() }),
  z.object({ type: z.literal("ping") }),
  z.object({ type: z.literal("hangup"), reason: z.string().max(100).optional() }),
  z.object({
    type: z.literal("call_start"),
    trigger: z.enum(["button", "wake", "wake_word", "wakeword"]),
    preroll_ms: z.int().min(0).max(3000),
    resume: z.union([z.literal(true), id]).optional(),
  }),
  z.object({ type: z.literal("drained") }),
])
const identity = z
  .object({
    id,
    actor: z.enum(["owner", "guest", "tv", "unknown"]),
    confidence: z.number().min(0).max(1),
    end: z.int().positive(),
    direct: z.boolean(),
  })
  .strict()
export function speakerIdentity(app: Installation, device: string, raw: unknown) {
  const value = identity.parse(raw)
  const { store } = app.runtime,
    now = store.clock.now()
  const session = app.calls.devices.get(device)
  requireThat(session && value.end <= now + 1000 && value.end >= now - 5000, "expired")
  const ref = key(session.call, device, value.id)
  const added = store.tx(() => {
    if (!store.add("speaker-proof-used", ref, true, { due: now + minute })) return false
    return store.add("speaker-proof", ref, value, { group: session.call, due: now + 10_000 })
  })
  return { accepted: added }
}
// Voice Call 1 uses 20 ms packets with different sample rates in each direction.
// Interpolate across packet boundaries and preserve the exact sample count.
export class Uplink {
  previous?: number
  convert(pcm: Buffer) {
    requireThat(pcm.length === 640, "bad-input")
    const out = Buffer.allocUnsafe(960)
    let prior = this.previous ?? pcm.readInt16LE(0)
    for (let p = 0, q = 0; p < 640; p += 4, q += 6) {
      const a = pcm.readInt16LE(p),
        b = pcm.readInt16LE(p + 2)
      out.writeInt16LE(Math.round((prior + 2 * a) / 3), q)
      out.writeInt16LE(Math.round((2 * a + b) / 3), q + 2)
      out.writeInt16LE(b, q + 4)
      prior = b
    }
    this.previous = prior
    return out
  }
}

type Carry = {
  device: Device
  call: string
  socket?: WebSocket
  binding: Binding
  uplink: Uplink
  opened: number
  last?: number
  endTimer?: NodeJS.Timeout
  audio?: ReturnType<Connector>
  transport?: VoiceEndpoint
  ready: boolean
  playback?: Downlink
  end: (reason: string) => void
}
const ready = (ws?: WebSocket) => ws?.readyState === WebSocket.OPEN
function post(ws: WebSocket | undefined, payload: unknown) {
  requireThat(ws && ready(ws) && ws.bufferedAmount < 1_000_000, "unavailable")
  ws.send(Buffer.isBuffer(payload) ? payload : JSON.stringify(payload))
}
class Downlink implements AudioOutput {
  carry: Carry
  admit: () => void
  id?: string
  started = 0
  frames = 0
  ack = 0
  epoch = 0
  pending = Buffer.alloc(0)
  wait?: { resolve: () => void; reject: (error: Error) => void }
  constructor(c: Carry, admit: () => void) {
    this.carry = c
    this.admit = admit
  }
  private async frame(pcm: Buffer, epoch: number, s: AbortSignal) {
    if (!this.frames) this.started = Date.now()
    const gap = this.started + this.frames * 20 - Date.now() - 240
    if (gap > 1) await delay(gap, undefined, { signal: s })
    requireThat(!s.aborted && this.epoch === epoch, "cancelled")
    this.admit()
    post(this.carry.socket, pcm)
    this.frames++
  }
  write = async (bytes: Buffer, id: string, signal: AbortSignal) => {
    requireThat(!this.id || this.id === id, "conflict")
    requireThat(bytes.length > 0 && bytes.length % 2 === 0, "bad-input")
    if (!this.id) {
      this.id = id
      post(this.carry.socket, { type: "state", value: "assistant_speaking" })
    }
    const data = Buffer.concat([this.pending, bytes]),
      epoch = this.epoch
    let offset = 0
    for (; offset + 960 <= data.length; offset += 960)
      await this.frame(data.subarray(offset, offset + 960), epoch, signal)
    requireThat(epoch === this.epoch, "cancelled")
    this.pending = data.subarray(offset)
    // Protocol 1 acknowledges only drain. These dispatch times are never
    // promoted to first-audible observations by Calls.inspect.
    const at = Date.now()
    return { audibleAt: at, contentAt: at }
  }
  drained() {
    if (!this.id || !this.frames || Date.now() + 20 < this.started + this.frames * 20) return
    this.ack = this.frames
    this.wait?.resolve()
  }
  drain = async (id: string, signal: AbortSignal) => {
    requireThat(this.id === id, "conflict")
    if (this.pending.length) {
      const final = Buffer.alloc(960)
      this.pending.copy(final)
      this.pending = Buffer.alloc(0)
      await this.frame(final, this.epoch, signal)
    }
    requireThat(this.frames, "partial")
    try {
      if (this.ack !== this.frames)
        await bounded(
          5000,
          () =>
            new Promise<void>((resolve, reject) => {
              this.wait = { resolve, reject }
            }),
          signal,
        )
      requireThat(id === this.id && this.frames === this.ack, "partial")
      post(this.carry.socket, { type: "state", value: "listening" })
      return Date.now()
    } finally {
      if (this.id === id) this.reset()
    }
  }
  private reset() {
    this.epoch++
    this.id = undefined
    this.wait = undefined
    this.pending = Buffer.alloc(0)
    this.frames = this.ack = 0
  }
  cancel = () => {
    this.wait?.reject(new Fault("cancelled"))
    if (this.id && ready(this.carry.socket)) this.carry.socket!.send(JSON.stringify({ type: "clear" }))
    this.reset()
  }
}
export const voiceCallPath = "/v1/voice/speakers/call"
export function legacyCalls(
  server: Server,
  app: Installation,
  devices: Record<string, Omit<Device, "id">>,
  bindings: Record<string, Binding>,
  credentials: SecretSource,
  connect: Connector,
  admit: () => void,
) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 8192, perMessageDeflate: false })
  const sessions = new Map<string, Carry>()
  const { store } = app.runtime
  let closing = false
  const transcript = (c: Carry, id: string, raw: string) => {
    if (
      !c.ready ||
      !ready(c.socket) ||
      sessions.get(c.device.id) !== c ||
      !c.last ||
      !raw.trim() ||
      raw.length > 8000 ||
      sensitive(raw)
    )
      return
    admit()
    const now = store.clock.now(),
      device = c.device.id
    if (now - c.last > 10_000) return
    const addressed = raw
      .trim()
      .match(new RegExp("^(?:(?:hey|okay|ok)[, ]+)?" + c.binding.address + "[,.! ]+(.+)$", "iu"))
    const bye = /^(?:bye|goodbye|hang up|end (?:the )?call)[.!]?$/i.test(raw.trim())
    let end = c.last
    if (c.binding.identity === "attributed") {
      const list = store
        .rows<z.infer<typeof identity>>("speaker-proof", { group: c.call })
        .filter((r) => r.due! > now && Math.abs(r.data.end - c.last!) <= 4000)
      for (const row of list) store.remove("speaker-proof", row.id)
      const verified = list[0]?.data
      if (list.length !== 1 || !verified.direct || verified.confidence < 0.9 || verified.actor !== "owner")
        return
      end = verified.end
    } else if (!addressed && !bye) return
    post(c.socket, { type: "state", value: "thinking" })
    void app.calls
      .input(app.runtime, device, {
        id: key(c.call, id),
        text: addressed?.[1] ?? raw.trim(),
        actor: "owner",
        direct: true,
        confidence: 1,
        end,
        detected: now,
      })
      .then(() => {
        if (sessions.get(device) !== c) return
        if (!app.calls.connected(device, c.call) && c.ready) c.end("goodbye")
        else if (ready(c.socket) && !c.playback?.id) post(c.socket, { type: "state", value: "listening" })
      })
      .catch(() => c.end("error"))
  }
  server.on("upgrade", async (req, socket, head) => {
    if (req.url !== voiceCallPath) return
    try {
      requireThat(!closing && req.method === "GET" && !req.headers.origin, "auth")
      const name = id.parse(req.headers["x-attache-device"])
      requireThat(Object.hasOwn(bindings, name) && Object.hasOwn(devices, name), "auth")
      const binding = bindings[name],
        device = { id: name, ...devices[name] }
      requireThat(
        binding.identity === "attributed" || (device.surface === "glasses" && !device.shared),
        "auth",
      )
      const value = req.headers.authorization?.match(/^Bearer (\S{12,4096})$/)?.[1]
      requireThat(value && matches(value, await bounded(1500, (s) => credentials(name, s))), "auth")
      admit()
      requireThat(!closing, "cancelled")
      wss.handleUpgrade(req, socket, head, (ws) => {
        let hello = false,
          started = false,
          canResume = false,
          c: Carry | undefined
        const deadline = setTimeout(() => {
          if (!c?.ready) ws.close(1008, "Start timeout")
        }, 10_000)
        const ping = setInterval(() => {
          if (ready(ws)) ws.ping()
        }, 20_000)
        const detach = () => {
          clearTimeout(deadline)
          clearInterval(ping)
          if (!c || c.socket !== ws) return
          c.socket = undefined
          if (!c.ready || closing) {
            c.end("unavailable")
            return
          }
          c.ready = false
          app.calls.suspend(name, c.call)
          c.endTimer = setTimeout(() => c?.end("unavailable"), minute)
        }
        ws.on("close", detach)
        ws.on("error", () => ws.terminate())
        const start = async (resume?: string | true) => {
          requireThat(hello && !started, "conflict")
          started = true
          const old = sessions.get(name)
          if (resume) {
            requireThat(
              old &&
                old.transport &&
                old.audio &&
                old.device.id === name &&
                (resume === old.call || (resume === true && !old.socket)) &&
                Date.now() - old.opened < 4 * hour,
              "auth",
            )
            c = old
            clearTimeout(c.endTimer)
            if (c.socket && c.socket !== ws) {
              requireThat(c.ready, "conflict")
              app.calls.suspend(name, c.call)
              c.socket.terminate()
            }
            c.socket = ws
            c.uplink = new Uplink()
            c.last = undefined
            post(ws, { type: "accepted" })
            app.calls.resume(device, c.call, old.transport)
          } else {
            requireThat(!old && !app.calls.devices.has(name), "conflict")
            const call = key(name, token())
            const current: Carry = {
              device,
              binding,
              call,
              opened: Date.now(),
              ready: false,
              socket: ws,
              uplink: new Uplink(),
              end: (reason) => {
                if (sessions.get(name) !== current) return
                sessions.delete(name)
                clearTimeout(current.endTimer)
                const peer = current.socket
                current.socket = undefined
                current.ready = false
                if (app.calls.connected(name, call)) app.calls.disconnect(name)
                else current.audio?.close()
                if (ready(peer)) {
                  peer!.send(JSON.stringify({ type: "hangup", reason }))
                  peer!.close()
                }
              },
            }
            c = current
            sessions.set(name, current)
            post(ws, { type: "accepted" })
            const downlink = new Downlink(current, admit)
            current.playback = downlink
            const stream = connect(device, downlink, (id, text) => transcript(current, id, text))
            requireThat(stream.audio, "missing-capability")
            current.audio = stream
            const endpoint: VoiceEndpoint = {
              ready: (s) => stream.ready(s),
              play: async (id, text, s) => ({ ...(await stream.play(id, text, s)), drainOnly: true }),
              inspect: async (id, s) => {
                const r = await stream.inspect(id, s)
                return typeof r === "string" ? r : { ...r, drainOnly: true }
              },
              close: () => stream.close(),
              interrupt: () => stream.interrupt(),
            }
            current.transport = endpoint
            await app.calls.prewarm(device, call, endpoint)
            if (!ready(ws) || sessions.get(name) !== current) {
              if (app.calls.connected(name, call)) app.calls.disconnect(name)
              return
            }
          }
          c.ready = true
          clearTimeout(deadline)
          if (canResume) post(ws, { type: "call", id: c.call, resumed: !!resume })
          post(ws, { type: "ready" })
          post(ws, { type: "state", value: "listening" })
        }
        const receive = async (data: Buffer, binary: boolean) => {
          admit()
          if (binary) {
            requireThat(c?.ready && c.socket === ws && c.audio?.audio, "auth")
            requireThat(Date.now() - c.opened < 4 * hour, "expired")
            c.last = store.clock.now()
            c.audio.audio(c.uplink.convert(data))
            return
          }
          const event = input.parse(JSON.parse(data.toString()))
          switch (event.type) {
            case "hello":
              requireThat(!hello && binding.firmware === event.fw, "auth")
              hello = true
              canResume = event.caps?.includes("resume") === true
              post(ws, { type: "hello", bridge: "voice", protocol: 1 })
              return
            case "ping":
              post(ws, { type: "pong" })
              return
            case "call_start":
              requireThat(
                binding.identity === "attributed" || (event.trigger === "button" && event.preroll_ms === 0),
                "auth",
              )
              await start(event.resume)
              return
            case "drained":
              if (c?.socket === ws) c.playback?.drained()
              return
            case "hangup":
              if (c?.socket === ws) c.end("user")
              else ws.close()
              return
          }
        }
        ws.on(
          "message",
          (bytes, binary) =>
            void receive(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.toString()), binary).catch(() => {
              if (c?.socket === ws) c.end("unavailable")
              else ws.close(1008, "Invalid call")
            }),
        )
      })
    } catch {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n")
    }
  })
  return () => {
    closing = true
    for (const c of sessions.values()) c.end("shutdown")
    for (const client of wss.clients) client.terminate()
    wss.close()
  }
}
