// Shadow mode for Discord: a second, strictly passive gateway session on the
// assistant's production bot while an existing Hermes-agent deployment still
// answers on the same token. Attaché sees what the owner sends, runs its own turn
// with effects to the lab sink, and records the reply Hermes actually sent. Nothing reaches Discord except reads, plus replies
// and typing in channels explicitly listed for live replies (default none).
//
// The rules are enforced at two transport layers, not by convention:
//  - REST: guardedDiscordFetch() wraps the fetcher every Discord Http uses. Any
//    request outside the policy is refused before the inner fetch runs.
//  - Gateway: only heartbeat, identify (without presence) and resume may be sent.
import { WebSocket } from "ws"
import { z } from "zod"
import { Fault, bounded, key, requireThat } from "../core/util.ts"
import type { Fetcher } from "../adapters/http.ts"

const snow = /^\d{1,21}$/
export type WritePolicy = {
  // Channel or thread IDs where Attaché may post a reply and a typing signal.
  liveReply: readonly string[]
}
export type Denial = { method: string; path: string; reason: string }

// Classify a Discord REST call against the shadow policy. Returns undefined when
// it may proceed, else the reason it is refused.
export function shadowDenial(method: string, url: URL, policy: WritePolicy): string | undefined {
  if (url.protocol !== "https:" || url.hostname !== "discord.com") return "host"
  const path = url.pathname.replace(/^\/api(?:\/v\d+)?\//, "")
  const verb = method.toUpperCase()
  // Application commands are never touched in shadow mode, not even read for a
  // later write: the production agent owns this app's slash commands.
  if (/(?:^|\/)commands(?:\/|$)/.test(path) && verb !== "GET") return "application-commands"
  if (/^interactions\//.test(path) || /^webhooks\//.test(path)) return "interaction"
  if (verb === "GET") return undefined
  if (verb !== "POST") return "write-method"
  const m = /^channels\/(\d{1,21})\/(messages|typing)$/.exec(path)
  if (!m) return "write-path"
  if (!policy.liveReply.includes(m[1]))
    return m[2] === "typing" ? "typing-not-allowlisted" : "send-not-allowlisted"
  return undefined
}

// A deny-list wrapper over the Discord REST fetcher. A refused call never reaches
// the network and is reported to onDeny.
export function guardedDiscordFetch(
  inner: Fetcher,
  policy: WritePolicy,
  onDeny?: (denial: Denial) => void,
): Fetcher {
  const guarded: Fetcher = async (input, init) => {
    const method = (init.method ?? "GET").toUpperCase()
    const reason = shadowDenial(method, input, policy)
    if (reason) {
      onDeny?.({ method, path: input.pathname, reason })
      throw new Fault("auth", "Discord shadow mode refused " + method + " " + reason)
    }
    if (method === "POST" && /\/messages$/.test(input.pathname)) {
      // A live reply can never mention anyone, whatever the caller built.
      const body =
        typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined
      requireThat(body && typeof body.content === "string" && !body.components, "auth")
      init = { ...init, body: JSON.stringify({ ...body, allowed_mentions: { parse: [] } }) }
    }
    return inner(input, init)
  }
  if (inner.assertReady) guarded.assertReady = inner.assertReady
  return guarded
}

// Gateway opcodes a passive session may send: heartbeat, identify, resume.
// Presence (3), voice state (4), member requests (8) and anything else are refused.
export function gatewayDenial(op: number, d: unknown): string | undefined {
  if (op === 1) return undefined
  if (op === 6) return undefined
  if (op === 2) {
    const identify = d as Record<string, unknown> | null
    if (!identify || typeof identify !== "object") return "identify"
    if ("presence" in identify) return "presence"
    // Guild presences (256), members (2) and voice states (128) are not needed.
    const intents = Number(identify.intents)
    if (!Number.isInteger(intents) || intents & ~shadowIntents) return "intents"
    return undefined
  }
  return "opcode-" + op
}
// GUILDS, GUILD_MESSAGES, DIRECT_MESSAGES, MESSAGE_CONTENT
export const shadowIntents = 1 | 512 | 4096 | 32768

const packet = z.object({ op: z.int(), s: z.int().nullish(), t: z.string().nullish(), d: z.unknown() })
export type Dispatch = (type: string, data: unknown) => void | Promise<void>

// A passive gateway client. It only listens.
export class ShadowGateway {
  credential: (s: AbortSignal) => Promise<string>
  dispatch: Dispatch
  onDeny?: (denial: { op: number; reason: string }) => void
  onState?: (state: string, detail?: Record<string, unknown>) => void
  open: (url: URL) => WebSocket
  socket?: WebSocket
  timer?: NodeJS.Timeout
  reconnect?: NodeJS.Timeout
  session?: { id: string; url: string }
  sequence?: number
  acknowledged = true
  closed = true
  attempt = 0
  constructor(
    credential: ShadowGateway["credential"],
    dispatch: Dispatch,
    open: (url: URL) => WebSocket = (url) => new WebSocket(url, { maxPayload: 8_000_000 }),
  ) {
    this.credential = credential
    this.dispatch = dispatch
    this.open = open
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
    const socket = this.open(url)
    this.socket = socket
    socket.on("message", (data) => {
      if (socket !== this.socket) return
      let parsed
      try {
        parsed = packet.parse(JSON.parse(data.toString()))
      } catch {
        return
      }
      void this.packet(parsed).catch((err) => this.onState?.("event-failed", { error: String(err) }))
    })
    socket.on("error", () => socket.terminate())
    socket.on("close", (code) => {
      clearTimeout(this.timer)
      if (this.closed || socket !== this.socket) return
      this.onState?.("closed", { code })
      if ([4004, 4010, 4011, 4012, 4013, 4014].includes(code)) {
        this.closed = true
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
    const reason = gatewayDenial(op, d)
    if (reason) {
      this.onDeny?.({ op, reason })
      return false
    }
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
          intents: shadowIntents,
          properties: { os: process.platform, browser: "attache-shadow", device: "attache-shadow" },
        })
    } else if (p.op === 11) this.acknowledged = true
    else if (p.op === 1) this.send(1, this.sequence ?? null)
    else if (p.op === 7 || p.op === 9) {
      if (p.op === 9 && !p.d) this.session = undefined
      this.socket?.terminate()
    } else if (p.op === 0 && p.t) {
      if (p.t === "READY") {
        const ready = z.object({ session_id: z.string(), resume_gateway_url: z.string() }).parse(p.d)
        this.session = { id: ready.session_id, url: ready.resume_gateway_url }
        this.attempt = 0
      }
      if (p.t === "RESUMED") this.attempt = 0
      await this.dispatch(p.t, p.d)
    }
  }
  stop() {
    this.closed = true
    clearTimeout(this.timer)
    clearTimeout(this.reconnect)
    this.socket?.close(1000)
  }
}

// Which owner messages the assistant answers, mirroring Hermes's Discord gate: DMs always;
// in a guild, free-response channels, threads the assistant owns or auto-created, and any
// message that mentions the bot. Hermes's own record (reply_to_mode "first" makes
// its first chunk a reply to the owner message) pairs each reply back.
export type ShadowConfig = {
  owner: string
  bot?: string
  free: readonly string[]
  liveReply: readonly string[]
  // How long after an owner message a bot message in the same scope still counts
  // as Hermes's reply when it carries no reference.
  window?: number
}
export type Inbound = {
  id: string
  channel: string
  guild?: string
  kind: "dm" | "free" | "mention" | "thread"
  at: number
  text: string
  attachments: { name: string; type?: string; size: number }[]
  live: boolean
}
export type HermesReply = {
  inbound?: string
  channel: string
  at: number
  text: string
  match: "reference" | "thread" | "scope" | "unmatched"
}
const author = z.object({ id: z.string(), bot: z.boolean().optional() })
const messageEvent = z.object({
  id: z.string().regex(snow),
  channel_id: z.string().regex(snow),
  guild_id: z.string().optional(),
  author,
  content: z.string().default(""),
  timestamp: z.string(),
  webhook_id: z.string().optional(),
  mentions: z.array(z.object({ id: z.string() })).default([]),
  attachments: z
    .array(z.object({ filename: z.string(), size: z.number(), content_type: z.string().optional() }))
    .default([]),
  message_reference: z
    .object({ message_id: z.string().optional(), channel_id: z.string().optional() })
    .optional(),
})
const threadEvent = z.object({
  id: z.string().regex(snow),
  parent_id: z.string().nullish(),
  owner_id: z.string().nullish(),
  type: z.number().optional(),
})

export class ShadowLedger {
  config: ShadowConfig
  bot?: string
  threads = new Map<string, { parent?: string; owner?: string }>()
  pending = new Map<string, Inbound & { replies: number }>()
  constructor(config: ShadowConfig) {
    this.config = config
    this.bot = config.bot
  }
  ready(data: unknown) {
    const r = z.object({ user: z.object({ id: z.string() }) }).safeParse(data)
    if (r.success) this.bot = r.data.user.id
  }
  guild(data: unknown) {
    const g = z.object({ threads: z.array(threadEvent).default([]) }).safeParse(data)
    if (g.success) for (const t of g.data.threads) this.thread(t)
  }
  thread(data: unknown) {
    const t = threadEvent.safeParse(data)
    if (!t.success) return
    this.threads.set(t.data.id, {
      parent: t.data.parent_id ?? undefined,
      owner: t.data.owner_id ?? undefined,
    })
  }
  owner(data: unknown): Inbound | undefined {
    const parsed = messageEvent.safeParse(data)
    if (!parsed.success) return
    const m = parsed.data,
      c = this.config
    if (m.author.id !== c.owner || m.author.bot || m.webhook_id) return
    const mention =
      !!this.bot &&
      (m.mentions.some((x) => x.id === this.bot) || new RegExp("<@!?" + this.bot + ">").test(m.content))
    const thread = this.threads.get(m.channel_id)
    let kind: Inbound["kind"] | undefined
    if (!m.guild_id) kind = "dm"
    else if (c.free.includes(m.channel_id) || (thread?.parent && c.free.includes(thread.parent)))
      kind = "free"
    else if (thread && thread.owner === this.bot) kind = "thread"
    else if (mention) kind = "mention"
    if (!kind) return
    const text = this.bot ? m.content.replace(new RegExp("<@!?" + this.bot + ">", "g"), "").trim() : m.content
    const inbound: Inbound = {
      id: m.id,
      channel: m.channel_id,
      guild: m.guild_id,
      kind,
      at: Date.parse(m.timestamp),
      text,
      attachments: m.attachments.map((a) => ({ name: a.filename, type: a.content_type, size: a.size })),
      live: c.liveReply.includes(m.channel_id),
    }
    this.pending.set(m.id, { ...inbound, replies: 0 })
    this.prune(inbound.at)
    return inbound
  }
  // A message the assistant's bot sent. Only Hermes posts as the bot while shadow mode runs,
  // except in live-reply channels, where the caller passes our own message IDs.
  reply(data: unknown, ours: ReadonlySet<string> = new Set()): HermesReply | undefined {
    const parsed = messageEvent.safeParse(data)
    if (!parsed.success || !this.bot) return
    const m = parsed.data
    if (m.author.id !== this.bot || ours.has(m.id)) return
    const at = Date.parse(m.timestamp)
    let inbound: (Inbound & { replies: number }) | undefined
    let match: HermesReply["match"] = "unmatched"
    const ref = m.message_reference?.message_id
    if (ref && this.pending.has(ref)) {
      inbound = this.pending.get(ref)
      match = "reference"
    } else if (this.pending.has(m.channel_id)) {
      // Hermes answers a mention in a thread it starts from that message.
      inbound = this.pending.get(m.channel_id)
      match = "thread"
    } else {
      const parent = this.threads.get(m.channel_id)?.parent
      const window = this.config.window ?? 30 * 60_000
      const latest = (channel?: string) =>
        [...this.pending.values()]
          .filter((x) => channel && x.channel === channel && x.at <= at && at - x.at <= window)
          .sort((a, b) => b.at - a.at)[0]
      inbound = latest(m.channel_id) ?? latest(parent)
      if (inbound) match = "scope"
    }
    if (inbound) inbound.replies++
    return { inbound: inbound?.id, channel: m.channel_id, at, text: m.content, match }
  }
  prune(now: number) {
    const horizon = 6 * 60 * 60_000
    for (const [id, x] of this.pending) if (now - x.at > horizon) this.pending.delete(id)
  }
}

// Turn identity hashing for the private log. Raw snowflakes stay out of it.
export const shadowId = (id: string) => key("discord-shadow", id).slice(0, 16)
