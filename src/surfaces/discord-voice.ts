import { setTimeout as delay } from "node:timers/promises"
import { z } from "zod"
import Opus from "opusscript"
import {
  entersState,
  joinVoiceChannel,
  VoiceConnectionStatus,
  type DiscordGatewayAdapterLibraryMethods,
  type DiscordGatewayAdapterCreator,
} from "@discordjs/voice"
import type { Context } from "../core/runtime.ts"
import type { Outcome } from "../core/types.ts"
import { bounded, key, requireThat, sensitive, token } from "../core/util.ts"
import type { Calls, Device, VoiceEndpoint, AudioOutput } from "./voice.ts"
import type { DiscordConfig } from "./discord.ts"
import type { Installation } from "../core/installation.ts"
import { assistantName } from "../core/names.ts"

const snow = z.string().regex(/^\d{1,22}$/)
export const discordVoiceConfig = z
  .object({
    channels: z.array(snow).min(1).max(50),
    consent: z.boolean(),
    address: z
      .string()
      .regex(/^[\p{L} -]{1,25}$/u)
      .default(() => assistantName()),
  })
  .strict()
type Options = z.infer<typeof discordVoiceConfig>
type Share = VoiceEndpoint & { audio: (pcm: Uint8Array) => void }
type SpeechConnector = (
  device: Device,
  output: AudioOutput,
  transcript: (id: string, text: string) => void,
) => Share
export type SessionLink = { send: (opus: Buffer) => boolean; silence: () => void; close: () => void }
export type Joiner = (
  guild: string,
  channel: string,
  owner: string,
  adapter: DiscordGatewayAdapterCreator,
  receive: (opus: Buffer) => void,
  end: () => void,
  signal: AbortSignal,
) => Promise<SessionLink>

const state = z.object({
  guild_id: snow.optional(),
  user_id: snow,
  channel_id: snow.nullable(),
  session_id: z.string(),
})
const botState = state.extend({
  deaf: z.boolean(),
  mute: z.boolean(),
  self_deaf: z.boolean(),
  self_mute: z.boolean(),
  self_stream: z.boolean().optional(),
  self_video: z.boolean(),
  suppress: z.boolean(),
  request_to_speak_timestamp: z.string().nullable(),
})
const voiceServer = z.object({ guild_id: snow, endpoint: z.string().nullable(), token: z.string().min(1) })

// Only the owner's audio stream is subscribed. No other member's recording
// or credential goes into the inbox, telemetry or persistent call state.
export const discordJoin: Joiner = async (guild, channel, owner, adapter, receive, end, signal) => {
  const link = joinVoiceChannel({
    guildId: guild,
    channelId: channel,
    adapterCreator: adapter,
    selfDeaf: false,
    selfMute: false,
    daveEncryption: true,
  })
  const close = () => {
    if (link.state.status !== VoiceConnectionStatus.Destroyed) link.destroy()
  }
  signal.addEventListener("abort", close, { once: true })
  link.on("error", end)
  try {
    await entersState(link, VoiceConnectionStatus.Ready, signal)
    link.once(VoiceConnectionStatus.Disconnected, end)
    link.once(VoiceConnectionStatus.Destroyed, end)
    const source = link.receiver.subscribe(owner)
    source.on("error", end)
    source.on("data", receive)
    return {
      send: (packet) => link.playOpusPacket(packet) === true,
      silence: () => {
        link.setSpeaking(false)
      },
      close: () => {
        source.destroy()
        close()
      },
    }
  } catch (e) {
    close()
    throw e
  }
}

// Opus accepts 24 kHz mono directly and interoperates with stereo at 48 kHz.
// Dispatching a frame to Discord is observable. The user's audio hardware is not.
export class VoiceFrames implements AudioOutput {
  link: SessionLink
  encoder = new Opus(24000, 1, Opus.Application.VOIP)
  decoder = new Opus(24000, 1, Opus.Application.VOIP)
  pending = Buffer.alloc(0)
  next = 0
  closed = false
  epoch = 0
  constructor(link: SessionLink) {
    this.link = link
    this.encoder.setBitrate(40000)
  }
  decode(packet: Buffer) {
    requireThat(
      !this.closed && packet.byteLength > 0 && packet.byteLength <= Opus.MAX_PACKET_SIZE,
      "bad-input",
    )
    return this.decoder.decode(packet)
  }
  private async emit(packet: Buffer, epoch: number, signal: AbortSignal) {
    const wait = this.next - performance.now()
    if (wait > 0) await delay(wait, undefined, { signal })
    requireThat(!this.closed && epoch === this.epoch && !signal.aborted, "cancelled")
    requireThat(this.link.send(packet), "unavailable")
    this.next = Math.max(this.next, performance.now() - 1) + 20
  }
  write = async (pcm: Buffer, _id: string, signal: AbortSignal) => {
    requireThat(
      !this.closed && pcm.length > 0 && pcm.length <= 1_000_000 && pcm.length % 2 === 0,
      "bad-input",
    )
    const epoch = this.epoch
    const bytes = Buffer.concat([this.pending, pcm])
    let i = 0,
      at: number | undefined
    for (; i + 960 <= bytes.length; i += 960) {
      await this.emit(this.encoder.encode(bytes.subarray(i, i + 960), 480), epoch, signal)
      at ??= Date.now()
    }
    this.pending = bytes.subarray(i)
    return { audibleAt: at ?? Date.now(), contentAt: at }
  }
  drain = async (_id: string, signal: AbortSignal) => {
    const epoch = this.epoch
    if (this.pending.length) {
      const last = Buffer.alloc(960)
      this.pending.copy(last)
      this.pending = Buffer.alloc(0)
      await this.emit(this.encoder.encode(last, 480), epoch, signal)
    }
    for (let n = 0; n < 5; n++) await this.emit(Buffer.from([0xf8, 0xff, 0xfe]), epoch, signal)
    this.link.silence()
    this.next = 0
    return Date.now()
  }
  cancel = () => {
    this.epoch++
    this.next = 0
    this.pending = Buffer.alloc(0)
    if (!this.closed) this.link.silence()
  }
  close() {
    if (this.closed) return
    this.closed = true
    this.cancel()
    this.encoder.delete()
    this.decoder.delete()
  }
}

type Session = {
  channel: string
  call: string
  device: Device
  controller: AbortController
  link?: SessionLink
  adapter?: DiscordGatewayAdapterLibraryMethods
  stream?: Share
  frames?: VoiceFrames
  silence?: NodeJS.Timeout
  last?: number
  ready?: boolean
}
export class VoiceChannel {
  options: Options
  cfg: DiscordConfig
  calls: Calls
  app: Installation
  connector: SpeechConnector
  join: Joiner
  send: (op: number, data: unknown) => boolean
  admit: () => void
  ownerChannel?: string
  session?: Session
  constructor(o: {
    options: Options
    cfg: DiscordConfig
    app: Installation
    connect: SpeechConnector
    join?: Joiner
    send: (op: number, data: unknown) => boolean
    admit: () => void
  }) {
    this.options = o.options
    this.cfg = o.cfg
    this.calls = o.app.calls
    this.app = o.app
    this.connector = o.connect
    this.send = o.send
    this.admit = o.admit
    this.join = o.join ?? discordJoin
  }
  event(type: string, raw: unknown) {
    const { guild, owner, bot } = this.cfg
    if (type === "GUILD_CREATE") {
      const g = z.object({ id: snow, voice_states: z.array(z.unknown()).default([]) }).parse(raw)
      if (g.id !== guild) return
      this.ownerChannel = undefined
      for (const v of g.voice_states) {
        const r = state.safeParse(v)
        if (r.success && r.data.user_id === owner) this.ownerChannel = r.data.channel_id ?? undefined
      }
    }
    if (type === "VOICE_STATE_UPDATE") {
      const v = state.parse(raw)
      if (v.guild_id !== guild) return
      if (v.user_id === owner) this.ownerChannel = v.channel_id ?? undefined
      if (this.session && v.user_id === bot) {
        if (v.channel_id !== this.session.channel) {
          this.leave()
          return
        }
        const adapter = this.session.adapter
        if (adapter) adapter.onVoiceStateUpdate(botState.parse(raw))
      }
    }
    if (type === "VOICE_SERVER_UPDATE") {
      const v = voiceServer.parse(raw)
      if (v.guild_id === guild) this.session?.adapter?.onVoiceServerUpdate(v)
    }
    if (this.session && this.session.channel !== this.ownerChannel) this.leave()
  }
  lost() {
    this.ownerChannel = undefined
    this.leave()
  }
  leave() {
    const c = this.session
    if (!c) return
    this.session = undefined
    clearTimeout(c.silence)
    if (this.calls.devices.get(c.device.id)?.call === c.call) this.calls.disconnect(c.device.id)
    else c.stream?.close()
    c.controller.abort()
    c.frames?.close()
    c.link?.close()
  }
  private receive(c: Session, packet: Buffer) {
    if (!c.ready || !c.frames || !c.stream || this.session !== c) return
    try {
      this.admit()
      const data = c.frames.decode(packet)
      c.last = this.app.runtime.store.clock.now()
      c.stream.audio(data)
      clearTimeout(c.silence)
      c.silence = setTimeout(() => {
        if (this.session !== c || !c.stream) return
        try {
          this.admit()
          c.stream.audio(Buffer.alloc(33_600))
        } catch {
          this.leave()
        }
      }, 180)
    } catch {
      this.leave()
    }
  }
  private transcript(c: Session, id: string, text: string) {
    const now = this.app.runtime.store.clock.now()
    if (
      !c.ready ||
      this.session !== c ||
      this.ownerChannel !== c.channel ||
      sensitive(text) ||
      text.length > 8000 ||
      !c.last ||
      now - c.last > 15_000
    )
      return
    this.admit()
    const match = text
      .trim()
      .match(new RegExp("^(?:(?:hey|ok|okay)[, ]+)?" + this.options.address + "(?:[,.! ]+)(.+)$", "iu"))
    const bye = /^(?:bye|goodbye|end (?:the )?call|hang up)[.!]?$/i.test(text.trim())
    if (!match && !bye) return
    void this.calls
      .input(this.app.runtime, c.device.id, {
        id: key(c.call, id),
        direct: true,
        actor: "owner",
        confidence: 1,
        text: match?.[1] ?? text,
        end: c.last,
        detected: now,
      })
      .then(() => {
        if (this.session === c && !this.calls.connected(c.device.id, c.call)) this.leave()
      })
      .catch(() => {
        if (this.session === c) this.leave()
      })
  }
  async command(ctx: Context): Promise<Outcome | undefined> {
    const match = ctx.run.text.trim().match(/^\/vc(?:\s+(join|leave|stop|start))?$/i)
    if (!match) return
    requireThat(
      ctx.turn.source === "discord" &&
        ctx.turn.direct &&
        ctx.turn.actor === this.app.runtime.settings.profile.principalRef,
      "auth",
    )
    const choice = match[1]?.toLowerCase()
    if (choice === "leave" || choice === "stop" || (!choice && this.session)) {
      this.leave()
      return { text: "I’m out of voice chat." }
    }
    const channel = this.ownerChannel
    if (!channel || !this.options.channels.includes(channel))
      return { text: "Join one of your enabled voice channels first.", failed: true }
    if (this.session) return { text: this.session.ready ? "I’m already in voice chat." : "I’m connecting." }
    this.admit()
    const device: Device = {
      id: "discord-vc-" + this.cfg.guild,
      surface: "discord-voice",
      shared: true,
      consent: this.options.consent,
    }
    const c: Session = { channel, call: key(channel, token()), device, controller: new AbortController() }
    this.session = c
    const end = () => {
      if (this.session === c) this.leave()
    }
    const adapter: DiscordGatewayAdapterCreator = (methods) => {
      c.adapter = methods
      return {
        sendPayload: (q) => {
          if (
            q.op !== 4 ||
            q.d?.guild_id !== this.cfg.guild ||
            (q.d?.channel_id && q.d.channel_id !== channel)
          )
            return false
          if (q.d?.channel_id) {
            if (this.session !== c) return false
            this.admit()
          }
          return this.send(q.op, q.d)
        },
        destroy: () => {
          c.adapter = undefined
        },
      }
    }
    try {
      c.link = await bounded(
        9000,
        (signal) =>
          this.join(this.cfg.guild, channel, this.cfg.owner, adapter, (p) => this.receive(c, p), end, signal),
        AbortSignal.any([ctx.signal, c.controller.signal]),
      )
      requireThat(ctx.runtime.inbox.current(ctx.fence) && this.session === c, "cancelled")
      c.frames = new VoiceFrames(c.link)
      c.stream = this.connector(device, c.frames, (id, text) => this.transcript(c, id, text))
      const stream = c.stream
      await this.calls.prewarm(device, c.call, {
        ready: (s) => stream.ready(s),
        inspect: async (id, s) => {
          const receipt = await stream.inspect(id, s)
          return typeof receipt === "string" ? receipt : { ...receipt, transportOnly: true }
        },
        interrupt: () => stream.interrupt(),
        play: async (id, text, s) => ({ ...(await stream.play(id, text, s)), transportOnly: true }),
        close: () => stream.close(),
      })
      if (this.session !== c || !ctx.runtime.inbox.current(ctx.fence)) {
        if (this.calls.connected(device.id, c.call)) this.calls.disconnect(device.id)
        end()
        return { text: "Voice join cancelled.", failed: true }
      }
      c.ready = true
      return {
        text: "I’m in voice chat. Say “" + this.options.address + "” before your question.",
        evidence: [c.call],
      }
    } catch {
      end()
      return { text: "I couldn’t establish voice and audio together. I left the channel.", failed: true }
    }
  }
}
