import { WebSocket } from "ws"
import { z } from "zod"
import { bounded, key, requireThat, sensitive } from "../core/util.ts"
import { Discord, burstDelay, type DiscordMessage } from "./discord.ts"
import type { Printing } from "../work/printing.ts"
import type { VoiceChannel } from "./discord-voice.ts"

const packet = z.object({ op: z.int(), s: z.int().nullish(), t: z.string().nullish(), d: z.unknown() })
const interaction = z.object({
  id: z.string().regex(/^\d+$/),
  channel_id: z.string().regex(/^\d+$/),
  guild_id: z.string().optional(),
  type: z.int(),
  token: z.string(),
  message: z.object({ id: z.string().regex(/^\d+$/), author: z.object({ id: z.string() }) }).optional(),
  member: z.object({ user: z.object({ id: z.string() }) }).optional(),
  user: z.object({ id: z.string() }).optional(),
  data: z.object({
    name: z.string().optional(),
    custom_id: z.string().optional(),
    target_id: z.string().optional(),
    options: z.array(z.object({ name: z.string(), value: z.string() })).optional(),
  }),
})
export class Gateway {
  discord: Discord
  voice?: VoiceChannel
  printing?: Printing
  credential: (s: AbortSignal) => Promise<string>
  socket?: WebSocket
  timer?: NodeJS.Timeout
  reconnect?: NodeJS.Timeout
  session?: { id: string; url: string }
  sequence?: number
  acknowledged = true
  closed = true
  attempt = 0
  bursts = new Map<string, { items: DiscordMessage[]; at: number; timer: NodeJS.Timeout }>()
  constructor(discord: Discord, credential: Gateway["credential"]) {
    this.discord = discord
    this.credential = credential
  }
  start() {
    requireThat(this.closed, "conflict")
    this.closed = false
    this.connect()
  }
  connect() {
    if (this.closed) return
    const url = new URL(this.session?.url ?? "wss://gateway.discord.gg")
    requireThat(url.protocol === "wss:" && /^(?:[\w-]+\.)*discord\.gg$/.test(url.hostname), "auth")
    url.search = "?v=10&encoding=json"
    const socket = new WebSocket(url, { maxPayload: 8_000_000 })
    this.socket = socket
    socket.on("message", (data) => {
      if (socket !== this.socket) return
      let parsed
      try {
        parsed = packet.parse(JSON.parse(data.toString()))
      } catch {
        return
      }
      void this.packet(parsed).catch(() =>
        this.discord.app.store.metric("discord", "gateway-event-failed", { op: parsed.op }),
      )
    })
    socket.on("error", () => socket.terminate())
    socket.on("close", (code) => {
      clearTimeout(this.timer)
      if (this.closed || socket !== this.socket) return
      this.voice?.lost()
      if ([4004, 4010, 4011, 4012, 4013, 4014].includes(code)) {
        this.closed = true
        this.discord.app.store.metric("discord", "gateway-disabled", { code })
        return
      }
      if ([4007, 4009].includes(code)) this.session = undefined
      this.reconnect = setTimeout(
        () => this.connect(),
        Math.min(30_000, 1000 * 2 ** Math.min(5, this.attempt++)),
      )
    })
  }
  send(op: number, d: unknown) {
    if (this.socket?.readyState !== WebSocket.OPEN) return false
    this.socket.send(JSON.stringify({ op, d }))
    return true
  }
  heartbeat(interval: number) {
    if (!this.acknowledged) {
      this.socket?.terminate()
      return
    }
    this.acknowledged = false
    this.send(1, this.sequence ?? null)
    this.timer = setTimeout(() => this.heartbeat(interval), interval)
  }
  async packet(p: z.infer<typeof packet>) {
    if (p.s != null) this.sequence = p.s
    if (p.op === 10) {
      const interval = z.object({ heartbeat_interval: z.number().positive() }).parse(p.d).heartbeat_interval
      this.acknowledged = true
      clearTimeout(this.timer)
      this.timer = setTimeout(() => this.heartbeat(interval), Math.random() * interval)
      const token = await bounded(5000, this.credential)
      if (this.session && this.sequence !== undefined)
        this.send(6, { token, session_id: this.session.id, seq: this.sequence })
      else
        this.send(2, {
          token,
          intents: 1 | 512 | 4096 | 32768 | (this.voice ? 128 : 0),
          properties: { os: process.platform, browser: "attache", device: "attache" },
        })
    } else if (p.op === 11) this.acknowledged = true
    else if (p.op === 1) this.send(1, this.sequence ?? null)
    else if (p.op === 7 || p.op === 9) {
      if (p.op === 9 && !p.d) this.session = undefined
      this.socket?.terminate()
    } else if (p.op === 0) {
      const rest = this.discord.rest,
        c = rest.config
      if (p.t && ["GUILD_CREATE", "VOICE_STATE_UPDATE", "VOICE_SERVER_UPDATE"].includes(p.t))
        this.voice?.event(p.t, p.d)
      if (p.t === "READY") {
        const ready = z
          .object({
            session_id: z.string(),
            resume_gateway_url: z.string(),
            user: z.object({ id: z.string() }),
          })
          .parse(p.d)
        if (ready.user.id !== c.bot) {
          this.stop()
          return
        }
        this.session = { id: ready.session_id, url: ready.resume_gateway_url }
        this.attempt = 0
        const channels = new Set([
          c.dm,
          ...c.free,
          ...c.mention,
          ...rest.store.rows("discord-thread").map((x) => x.id),
        ])
        for (const channel of channels)
          await bounded(15000, (s) => this.discord.backfill(channel, s)).catch(() =>
            rest.store.metric("discord", "backfill-pending", { channel: key(channel) }),
          )
      }
      if (p.t === "MESSAGE_CREATE") await this.ingest(p.d as DiscordMessage)
      if (p.t === "MESSAGE_UPDATE") {
        const m = z.object({ channel_id: z.string(), id: z.string() }).parse(p.d)
        if (rest.canUse(m.channel_id) || rest.thread(m.channel_id))
          await this.discord.receive(await bounded(5000, (s) => rest.message(m.channel_id, m.id, s)))
      }
      if (p.t === "INTERACTION_CREATE") await this.interaction(p.d)
    }
  }
  async ingest(m: DiscordMessage) {
    const cfg = this.discord.rest.config
    if (m.author?.id !== cfg.owner || m.author.bot || m.webhook_id || !m.id) return
    if (
      !cfg.free.includes(m.channel_id) &&
      m.channel_id !== cfg.dm &&
      !this.discord.rest.thread(m.channel_id)
    )
      return this.discord.receive(m)
    const subject = key(m.channel_id, m.author.id),
      prior = this.bursts.get(subject)
    const now = this.discord.app.store.clock.now()
    const text = m.content ?? ""
    const wait = burstDelay(text, prior?.at, now)
    if (prior) {
      clearTimeout(prior.timer)
      this.bursts.delete(subject)
    }
    if (prior && (/^(?:\/|actually\b)|\?$|\*$/i.test(text) || m.message_reference || sensitive(text))) {
      await this.flush(prior.items)
      return this.discord.receive(m)
    }
    if (!prior && !wait) return this.discord.receive(m)
    const items = [...(prior?.items ?? []), m]
    const id = key("fragments", subject)
    if (sensitive(text) || text.trimStart().startsWith("/key")) return this.discord.receive(m)
    if (m.attachments?.length || m.message_reference || m.message_snapshots?.length) {
      if (prior) await this.flush(prior.items)
      return this.discord.receive(m)
    }
    // Persist only plain, safe fragments. File URLs remain in the transport.
    this.discord.app.store.put(
      "burst",
      id,
      items.map((x) => ({
        id: x.id,
        channel_id: x.channel_id,
        author: { id: x.author.id },
        guild_id: x.guild_id,
        content: x.content,
        timestamp: x.timestamp,
      })),
      { status: "pending" },
    )
    if (!wait || items.length >= 6) return this.flush(items)
    const timer = setTimeout(() => {
      this.bursts.delete(subject)
      void this.flush(items).catch(() => this.discord.app.store.metric("discord", "fragment-pending"))
    }, wait)
    this.bursts.set(subject, { items, timer, at: now })
  }
  async flush(items: DiscordMessage[]) {
    const last = items.at(-1)!
    const id = key("fragments", key(last.channel_id, last.author.id))
    const saved = this.discord.app.store.get<DiscordMessage[]>("burst", id)
    await this.discord.receive({ ...last, content: items.map((x) => x.content).join("\n") })
    if (this.discord.app.store.get<DiscordMessage[]>("burst", id)?.at(-1)?.id === saved?.at(-1)?.id)
      this.discord.app.store.remove("burst", id)
  }
  async recover() {
    for (const row of this.discord.app.store.rows<DiscordMessage[]>("burst")) await this.flush(row.data)
  }
  async interaction(raw: unknown) {
    const q = interaction.parse(raw),
      cfg = this.discord.rest.config,
      actor = q.member?.user.id ?? q.user?.id
    if (
      actor !== cfg.owner ||
      (q.guild_id && q.guild_id !== cfg.guild) ||
      (!this.discord.rest.canUse(q.channel_id) && !this.discord.rest.thread(q.channel_id))
    )
      return
    if (q.data.custom_id?.startsWith("print:")) {
      const match = /^print:([\w-]{32}):(confirm|decline)$/.exec(q.data.custom_id)
      if (
        !match ||
        q.type !== 3 ||
        q.guild_id ||
        q.member ||
        q.user?.id !== cfg.owner ||
        q.channel_id !== cfg.dm ||
        q.message?.author.id !== cfg.bot
      )
        return
      const { app, rest } = this.discord
      app.ports.admit?.()
      const answered = this.printing?.answer(
        match[1],
        app.settings.profile.principalRef,
        cfg.dm,
        q.message.id,
        q.id,
        match[2] === "confirm",
      )
      const response = await bounded(2000, (signal) =>
        rest.api.request("interactions/" + q.id + "/" + encodeURIComponent(q.token) + "/callback", {
          body: answered
            ? { type: 7, data: { components: [] } }
            : { type: 4, data: { content: "This printer confirmation is no longer active.", flags: 64 } },
          signal,
        }),
      )
      await response.body?.cancel()
      return
    }
    const grant = q.data.custom_id ? this.discord.press(q.data.custom_id, actor, q.channel_id) : undefined
    const content = grant
      ? grant.scope
      : q.data.name === "Thread this"
        ? "/thread"
        : "/" + q.data.name + " " + (q.data.options?.[0]?.value ?? "")
    const callback = await bounded(2000, (signal) =>
      this.discord.rest.api.request(
        "interactions/" + q.id + "/" + encodeURIComponent(q.token) + "/callback",
        {
          body: grant ? { type: 6 } : { type: 4, data: { content: "👀", flags: 64 } },
          signal,
        },
      ),
    )
    await callback.body?.cancel()
    await this.discord.receive({
      id: q.id,
      channel_id: q.channel_id,
      guild_id: q.guild_id,
      author: { id: actor },
      content: (cfg.mention.includes(q.channel_id) ? "<@" + cfg.bot + "> " : "") + content.trim(),
      message_reference: q.data.target_id ? { message_id: q.data.target_id } : undefined,
      timestamp: new Date(this.discord.app.store.clock.now()).toISOString(),
    })
  }
  stop() {
    this.voice?.lost()
    this.closed = true
    clearTimeout(this.timer)
    clearTimeout(this.reconnect)
    this.socket?.close(1000)
    for (const x of this.bursts.values()) clearTimeout(x.timer)
    this.bursts.clear()
  }
}
