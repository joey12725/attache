import type { Server } from "node:http"
import { WebSocket, WebSocketServer } from "ws"
import { z } from "zod"
import type { SecretSource } from "../adapters/http.ts"
import type { Installation } from "../core/installation.ts"
import { bounded, Fault, key, matches, minute, requireThat, sensitive, token } from "../core/util.ts"
import type { Device, AudioOutput, VoiceEndpoint, Utterance } from "./voice.ts"
import { voiceCallPath, legacyCalls } from "./voice-call.ts"

const id = z.string().regex(/^[\w.-]{1,150}$/)
const time = z.int().positive()
const attribution = {
  actor: z.enum(["owner", "unknown", "guest", "tv"]),
  confidence: z.number().min(0).max(1),
  direct: z.boolean(),
  end: time,
  detected: time,
}
const input = z.discriminatedUnion("type", [
  z.object({ type: z.literal("utterance"), id, text: z.string().min(1).max(8000), ...attribution }).strict(),
  z.object({ type: z.literal("attribution"), id, ...attribution }).strict(),
  z
    .object({
      type: z.literal("played"),
      id,
      sequence: z.int().nonnegative(),
      audibleAt: time,
      contentAt: time.optional(),
    })
    .strict(),
  z.object({ type: z.literal("drained"), id, sequence: z.int().nonnegative(), done: time }).strict(),
  z.object({ type: z.literal("barge") }).strict(),
  z.object({ type: z.literal("hangup") }).strict(),
  z
    .object({
      type: z.literal("view"),
      ref: id,
      revision: z.int().positive(),
      at: time,
      details: z.partialRecord(z.enum(["name", "entrance", "subject"]), z.string().max(300)),
    })
    .strict(),
])
type Response = { type: "played"; audibleAt: number; contentAt?: number } | { type: "drained"; done: number }
export type Connector = (
  device: Device,
  output: AudioOutput,
  transcript: (id: string, text: string) => void,
) => VoiceEndpoint & { audio?: (pcm: Uint8Array) => void }

export function voiceBridge(
  server: Server,
  app: Installation,
  bindings: Record<string, Omit<Device, "id">>,
  credentials: SecretSource,
  connect: Connector,
  admit: () => void,
  compat: Parameters<typeof legacyCalls>[3] = {},
) {
  const stopCompat = legacyCalls(server, app, bindings, compat, credentials, connect, admit)
  const ws = new WebSocketServer({ noServer: true, maxPayload: 196608, perMessageDeflate: false })
  const clients = new Map<string, WebSocket>()
  let closing = false
  server.on("upgrade", async (req, socket, head) => {
    if (req.url === voiceCallPath) return
    try {
      requireThat(!closing && req.url === "/v1/voice" && req.method === "GET" && !req.headers.origin, "auth")
      const name = id.parse(req.headers["x-attache-client"])
      requireThat(Object.hasOwn(bindings, name) && !Object.hasOwn(compat, name), "auth")
      const bearer = req.headers.authorization?.match(/^Bearer (\S{12,4096})$/)?.[1]
      requireThat(bearer && matches(bearer, await bounded(1500, (s) => credentials(name, s))), "auth")
      admit()
      requireThat(!closing && !clients.has(name), "conflict")
      ws.handleUpgrade(req, socket, head, (client) => {
        clients.set(name, client)
        const config: Device = { ...bindings[name], id: name }
        const now = () => app.runtime.store.clock.now(),
          call = key(name, token())
        let sequence = 0,
          ready = false
        let active:
          { id: string; seq: number; resolve: (v: Response) => void; reject: (e: Error) => void } | undefined
        const transcripts = new Map<string, { text: string; at: number }>()
        const send = (event: object) => {
          admit()
          requireThat(
            client.readyState === WebSocket.OPEN && client.bufferedAmount < 1024 * 1024,
            "unavailable",
          )
          client.send(JSON.stringify(event))
        }
        const cancel = () => {
          const pending = active
          active = undefined
          if (pending) {
            pending.reject(new Fault("cancelled"))
            if (client.readyState === WebSocket.OPEN)
              client.send(JSON.stringify({ type: "interrupt", id: pending.id }))
          }
        }
        const request = async (id: string, payload: object, signal: AbortSignal) => {
          requireThat(!active, "conflict")
          const seq = ++sequence
          try {
            return await bounded(
              3000,
              () =>
                new Promise<Response>((resolve, reject) => {
                  active = { id, seq, resolve, reject }
                  send({ ...payload, id, sequence: seq })
                }),
              signal,
            )
          } finally {
            active = undefined
          }
        }
        const output: AudioOutput = {
          write: async (pcm, id, s) => {
            const receipt = await request(id, { type: "audio", pcm: pcm.toString("base64") }, s)
            requireThat(receipt.type === "played", "partial")
            return receipt
          },
          drain: async (id, s) => {
            const receipt = await request(id, { type: "drain" }, s)
            requireThat(receipt.type === "drained", "partial")
            return receipt.done
          },
          cancel,
        }
        const endpoint = connect(config, output, (id, text) => {
          if (
            !ready ||
            !text.trim() ||
            text.length > 8000 ||
            sensitive(text) ||
            client.readyState !== WebSocket.OPEN
          )
            return
          for (const [k, v] of transcripts) if (now() - v.at > 10000) transcripts.delete(k)
          if (transcripts.size >= 12) return
          transcripts.set(id, { text, at: now() })
          // The client identifies who spoke. A transcript on its own has no authority.
          send({ type: "identify", id })
        })
        const end = () => {
          if (clients.get(name) !== client) return
          clients.delete(name)
          transcripts.clear()
          cancel()
          if (app.calls.devices.get(name)?.call === call) app.calls.disconnect(name)
          else endpoint.close()
        }
        client.on("close", end)
        client.on("error", () => client.terminate())
        const utter = async (u: Utterance) => {
          requireThat(
            !sensitive(u.text) &&
              Math.abs(now() - u.end) < minute &&
              u.end <= u.detected &&
              u.detected <= now() + 5000,
            "expired",
          )
          await app.calls.input(app.runtime, name, u)
          if (!app.calls.devices.has(name)) client.close()
        }
        const receive = async (bytes: Buffer, binary: boolean) => {
          admit()
          requireThat(ready && app.calls.devices.get(name)?.call === call, "auth")
          if (binary) {
            requireThat(
              endpoint.audio && bytes.length % 2 === 0 && bytes.length > 0 && bytes.length <= 48000,
              "bad-input",
            )
            endpoint.audio(bytes)
            return
          }
          const e = input.parse(JSON.parse(bytes.toString()))
          switch (e.type) {
            case "hangup":
              client.close()
              return
            case "barge":
              app.calls.barge(name)
              return
            case "utterance":
              return utter(e)
            case "attribution": {
              const result = transcripts.get(e.id)
              transcripts.delete(e.id)
              requireThat(result && now() - result.at <= 10000, "expired")
              return utter({ ...e, text: result.text })
            }
            case "view":
              requireThat(config.surface === "glasses" && now() - e.at < minute, "auth")
              app.selections.show(app.runtime.settings.profile.principalRef, {
                ...e,
                device: name,
                kind: "view",
                source: "glasses",
                label: "Current view",
                expires: e.at + minute,
              })
              return
            case "played":
            case "drained": {
              const at = e.type === "played" ? e.audibleAt : e.done
              if (!active || e.id !== active.id || e.sequence !== active.seq) return
              requireThat(
                Math.abs(at - now()) <= 5000 &&
                  (e.type !== "played" ||
                    e.contentAt === undefined ||
                    (e.contentAt >= at && e.contentAt <= now() + 5000)),
                "expired",
              )
              active.resolve(e)
              return
            }
          }
        }
        client.on("message", (b, binary) => {
          void receive(Buffer.isBuffer(b) ? b : Buffer.from(b.toString()), binary).catch(() => {
            if (client.readyState === WebSocket.OPEN) client.close(1008, "Invalid or expired input")
          })
        })
        void app.calls
          .prewarm(config, call, endpoint)
          .then(() => {
            if (clients.get(name) !== client) {
              if (app.calls.devices.get(name)?.call === call) app.calls.disconnect(name)
              return
            }
            ready = true
            send({ type: "ready", call, format: "pcm_s16le", rate: 24000 })
          })
          .catch(() => client.close(1011, "Voice unavailable"))
      })
    } catch {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n")
    }
  })
  return () => {
    closing = true
    stopCompat()
    for (const [name, client] of clients) {
      app.calls.disconnect(name)
      client.terminate()
    }
    ws.close()
  }
}
