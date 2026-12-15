import { z } from "zod"
import { families } from "../providers/catalog.ts"
import type { Confirmation } from "../work/printing.ts"
import type { Runtime } from "../core/runtime.ts"
import type { Input, Media, Message, Origin, Transport } from "../core/types.ts"
import type { Store } from "../core/store.ts"
import { destination } from "../core/inbox.ts"
import {
  bounded,
  day,
  key,
  keyCommand,
  minute,
  Mutex,
  redact,
  requireThat,
  sensitive,
  sha,
  token,
} from "../core/util.ts"
import { checkAudience } from "../adapters/discord-access.ts"
import { Http, readBytes } from "../adapters/http.ts"
import { MediaVault } from "./media.ts"
import type { ThreadPort } from "./threads.ts"

const snow = z.string().regex(/^\d{1,21}$/)
export const discordConfig = z.object({
  owner: snow,
  bot: snow,
  dm: snow,
  free: z.array(snow),
  mention: z.array(snow),
  private: z.array(snow).default([]),
  guild: snow,
  mentionThread: z.boolean().default(false),
  // Renew a typing signal every 8 s while a turn is open. Off until cutover:
  // while Hermes answers on the same bot, a second signal would be misleading.
  typing: z.boolean().default(false),
})
export type DiscordConfig = z.output<typeof discordConfig>
const attachment = z.object({
  id: snow,
  filename: z.string(),
  size: z.int().nonnegative(),
  url: z.string(),
  content_type: z.string().optional(),
})
const event = z.object({
  id: snow,
  channel_id: snow,
  guild_id: snow.optional(),
  author: z.object({ id: snow, bot: z.boolean().optional() }),
  content: z.string(),
  timestamp: z.string(),
  edited_timestamp: z.string().nullish(),
  webhook_id: z.string().optional(),
  nonce: z.union([z.string(), z.number()]).nullish(),
  attachments: z.array(attachment).default([]),
  components: z
    .array(
      z.object({
        type: z.number(),
        components: z
          .array(
            z.object({
              type: z.number(),
              label: z.string().optional(),
              custom_id: z.string().optional(),
              disabled: z.boolean().optional(),
            }),
          )
          .optional(),
      }),
    )
    .optional(),
  message_reference: z
    .object({ message_id: snow.optional(), channel_id: snow.optional(), type: z.number().optional() })
    .optional(),
  message_snapshots: z
    .array(
      z.object({
        message: z.object({ content: z.string().optional(), attachments: z.array(attachment).optional() }),
      }),
    )
    .optional(),
})
export type DiscordMessage = z.input<typeof event>
export type FileLoader = (file: z.infer<typeof attachment>, signal: AbortSignal) => Promise<Uint8Array>
// Discord's own upload ceiling, matching Hermes's max_attachment_bytes.
export const attachmentLimit = 500 * 1024 * 1024
// Time to fetch a set of attachments: a floor for small files plus about 4 MB/s.
export const attachmentBudget = (bytes: number) =>
  Math.min(10 * 60_000, 6000 + Math.ceil(bytes / 4_000_000) * 1000)
export const cdn: FileLoader = async (file, signal) => {
  const url = new URL(file.url)
  requireThat(
    url.protocol === "https:" &&
      ["cdn.discordapp.com", "media.discordapp.net"].includes(url.hostname) &&
      !url.username &&
      !url.password &&
      url.pathname.startsWith("/attachments/") &&
      file.size <= attachmentLimit,
    "auth",
  )
  const response = await fetch(url, { signal, redirect: "error" })
  requireThat(response.ok, "unavailable")
  const data = await readBytes(response, attachmentLimit)
  requireThat(data.length === file.size, "partial")
  return data
}
export const commands = [
  ...["thread", "queue", "stop", "reset", "bg", "progress", "agents", "status", "vc"].map((name) => ({
    name,
    type: 1,
    description: (
      {
        thread: "Start a focused side discussion",
        queue: "Show or add a follow-up",
        stop: "Stop this work",
        reset: "Start fresh here",
        bg: "Continue a request in the background",
        progress: "Check the latest verified progress",
        agents: "Show active workers",
        status: "Show session status",
        vc: "Join or leave voice",
      } as Record<string, string>
    )[name],
    ...(["thread", "queue", "bg", "progress", "stop", "vc"].includes(name)
      ? {
          options: [
            { type: 3, name: "input", description: "Topic, target or request", required: name === "bg" },
          ],
        }
      : {}),
  })),
  { name: "models", type: 1, description: "Refresh the available Codex releases in private" },
  {
    name: "model",
    type: 1,
    description: "Choose a Codex family or check the latest request in this conversation",
    options: [
      {
        type: 3,
        name: "choice",
        description: "Follow a family, use automatic routing, or inspect the last request",
        required: false,
        choices: [
          { name: "Automatic routing", value: "auto" },
          ...families.map((value) => ({ name: value[0].toUpperCase() + value.slice(1), value })),
          { name: "Last request", value: "last" },
        ],
      },
    ],
  },
  { name: "Thread this", type: 3 },
]
export class DiscordRest implements Transport, ThreadPort {
  api: Http
  store: Store
  config: DiscordConfig
  vault: MediaVault
  load: FileLoader
  constructor(
    api: Http,
    store: Store,
    config: z.input<typeof discordConfig>,
    vault: MediaVault,
    load: FileLoader = cdn,
  ) {
    this.api = api
    this.store = store
    this.config = discordConfig.parse(config)
    this.vault = vault
    this.load = load
  }
  // Merge Attaché's commands into whatever the application already carries
  // (for example an earlier agent's own slash commands), keeping a snapshot so
  // restoreCommands() can put the previous set back on rollback.
  async register(signal: AbortSignal) {
    const path = "applications/" + this.config.bot + "/commands"
    const existing = await this.api.json(path, { signal }, z.array(z.record(z.string(), z.unknown())))
    if (!this.store.get("discord-commands-snapshot", this.config.bot))
      this.store.put("discord-commands-snapshot", this.config.bot, existing)
    const ours = new Set(commands.map((c) => c.type + ":" + c.name))
    const kept = existing
      .filter((c) => !ours.has(c.type + ":" + c.name))
      .map(({ id: _id, application_id: _a, version: _v, guild_id: _g, ...rest }) => rest)
    return this.api.json(
      path,
      { signal, body: [...kept, ...commands], method: "PUT" },
      z.array(z.object({ name: z.string() })),
    )
  }
  async restoreCommands(signal: AbortSignal) {
    const snapshot = this.store.get<Record<string, unknown>[]>("discord-commands-snapshot", this.config.bot)
    requireThat(snapshot, "missing-capability", "No command snapshot to restore")
    const body = snapshot.map(({ id: _id, application_id: _a, version: _v, guild_id: _g, ...rest }) => rest)
    await this.api.json(
      "applications/" + this.config.bot + "/commands",
      { signal, body, method: "PUT" },
      z.array(z.object({ name: z.string() })),
    )
    this.store.remove("discord-commands-snapshot", this.config.bot)
  }
  // Discord shows a typing signal for about ten seconds per call.
  async typing(origin: Origin, signal: AbortSignal) {
    const channel = this.target(origin)
    const r = await this.api.request("channels/" + channel + "/typing", { signal, method: "POST" })
    await r.body?.cancel()
  }
  thread(id: string) {
    return this.store.get<{ venue: string; parent: string }>("discord-thread", id)
  }
  canUse(venue: string) {
    return venue === this.config.dm || this.config.free.includes(venue) || this.config.mention.includes(venue)
  }
  target(origin: Origin) {
    requireThat(
      origin.surface === "discord" &&
        this.canUse(origin.venue) &&
        (!origin.thread || this.thread(origin.thread)?.venue === origin.venue),
      "auth",
    )
    if (origin.audience === "owner")
      requireThat(origin.venue === this.config.dm || this.config.private.includes(origin.venue), "auth")
    return origin.thread ?? origin.venue
  }
  async create(origin: Origin, topic: string, ref: string, signal: AbortSignal) {
    const prior = this.store.get<{ id: string; venue: string; name: string; url: string; parent: string }>(
      "discord-created",
      ref,
    )
    if (prior) return prior
    const channel = this.target(origin)
    requireThat(
      !origin.thread && channel !== this.config.dm && snow.safeParse(origin.message).success,
      "missing-capability",
    )
    const path = "channels/" + channel + "/messages/" + origin.message + "/threads"
    const metadata = z.object({ id: snow, name: z.string(), parent_id: snow })
    const pending = this.store.get("discord-thread-submit", ref)
    const result = await this.api.json(
      pending ? "channels/" + origin.message : path,
      pending
        ? { signal }
        : {
            signal,
            body: { name: topic, auto_archive_duration: 1440 },
            beforeDispatch: (s) => checkAudience(this.api, this.config, channel, s),
            eligible: () => this.store.add("discord-thread-submit", ref, { channel, parent: origin.message }),
          },
      metadata,
    )
    requireThat(result.parent_id === channel && result.id === origin.message, "conflict")
    const thread = {
      id: result.id,
      venue: channel,
      parent: origin.message,
      name: result.name,
      url: "https://discord.com/channels/" + this.config.guild + "/" + result.id,
    }
    this.store.put("discord-thread", result.id, thread)
    this.store.put("discord-created", ref, thread)
    return thread
  }
  async rename(id: string, title: string, signal: AbortSignal) {
    requireThat(this.thread(id) && title.length <= 100 && !sensitive(title), "auth")
    const r = await this.api.json(
      "channels/" + id,
      {
        signal,
        method: "PATCH",
        body: { name: title },
        beforeDispatch: (s) => checkAudience(this.api, this.config, this.thread(id)!.venue, s),
      },
      z.object({ id: snow, name: z.string() }),
    )
    requireThat(r.id === id && r.name === title, "unknown")
  }
  message(channel: string, id: string, signal: AbortSignal) {
    requireThat(snow.safeParse(id).success && !!(this.canUse(channel) || this.thread(channel)), "auth")
    return this.api.json("channels/" + channel + "/messages/" + id, { signal }, event)
  }
  private components(m: Message) {
    if (!m.edition?.startsWith("printer.")) return
    const id = m.edition.slice(8)
    const f = this.store.get<Confirmation>("print-form", id)
    requireThat(
      f &&
        f.id === id &&
        f.owner === m.origin.principal &&
        f.request === m.ref &&
        f.revision === m.revision &&
        m.origin.venue === this.config.dm &&
        !m.origin.thread &&
        m.origin.audience === "owner" &&
        f.venue === this.config.dm &&
        m.media.length === 1 &&
        m.kind === "notice" &&
        f.expires > this.store.clock.now(),
      "auth",
    )
    return [
      {
        type: 1,
        components: [
          { type: 2, style: 3, label: "Confirm checks and start", custom_id: "print:" + id + ":confirm" },
          { type: 2, style: 4, label: "Decline", custom_id: "print:" + id + ":decline" },
        ],
      },
    ]
  }
  async send(m: Message, signal: AbortSignal, eligible?: () => boolean) {
    const channel = this.target(m.origin)
    const payload = {
      components: this.components(m),
      content: m.text,
      nonce: m.id.slice(0, 24),
      enforce_nonce: true,
      allowed_mentions: { parse: [], replied_user: false },
      attachments: m.media.map((f, i) => ({ id: i, filename: f.name })),
    }
    let body: unknown = payload
    if (m.media.length) {
      const form = new FormData()
      form.append("payload_json", JSON.stringify(payload))
      for (const [i, file] of m.media.entries()) {
        const data = this.vault.read(file, m.origin.principal)
        form.append("files[" + i + "]", new Blob([new Uint8Array(data)], { type: file.type }), file.name)
      }
      body = form
    }
    const sent = await this.api.json(
      "channels/" + channel + "/messages",
      {
        signal,
        body,
        beforeDispatch: (s) => checkAudience(this.api, this.config, m.origin.venue, s),
        eligible: () => {
          // Authentication may outlast a correction, a stop or a timed offer.
          requireThat(eligible?.() !== false && this.target(m.origin) === channel, "expired")
          requireThat(
            this.store.add("discord-sending", m.id, { channel, at: this.store.clock.now() }),
            "unknown",
          )
          return true
        },
      },
      event,
    )
    requireThat(sent.channel_id === channel && sent.author.id === this.config.bot, "unknown")
    this.store.put("discord-remote", m.id, sent.id)
  }
  async inspect(m: Message, signal: AbortSignal) {
    const channel = this.target(m.origin)
    const id = this.store.get<string>("discord-remote", m.id)
    let record
    if (id) record = await this.message(channel, id, signal)
    else {
      const submission = this.store.get<{ channel: string; at: number }>("discord-sending", m.id)
      if (!submission) return "absent" as const
      const rows = await this.api.json(
        "channels/" + channel + "/messages?limit=100",
        { signal },
        z.array(event),
      )
      record = rows.find((x) => x.author.id === this.config.bot && x.nonce === m.id.slice(0, 24))
      if (!record) return "unknown" as const
      this.store.put("discord-remote", m.id, record.id)
    }
    requireThat(record.author.id === this.config.bot && record.channel_id === channel, "auth")
    const expected = this.components(m)?.[0]
    if (expected) {
      const rows = record.components,
        buttons = rows?.[0]?.components
      requireThat(
        rows?.length === 1 &&
          rows[0].type === 1 &&
          buttons?.length === 2 &&
          buttons.every(
            (b, i) =>
              b.type === 2 &&
              !b.disabled &&
              b.custom_id === expected.components[i].custom_id &&
              b.label === expected.components[i].label,
          ),
        "partial",
      )
    }
    const media = await Promise.all(
      record.attachments.map(async (a) => ({ id: a.id, digest: sha(await this.load(a, signal)) })),
    )
    return {
      id: m.id,
      ref: destination(m.origin),
      remote: record.id,
      textDigest: sha(record.content),
      media,
      at: Date.parse(record.timestamp),
    }
  }
}

export type KeyExchange = {
  authorize?: (channel: string, signal: AbortSignal) => Promise<void>
  read: (name: string, signal: AbortSignal) => Promise<string>
  write: (name: string, value: string, signal: AbortSignal) => Promise<void>
  // This path must never use the normal outbound queue, mirrors or memory.
  deliver: (channel: string, value: string, event: string, signal: AbortSignal) => Promise<boolean>
}
function fileCount(m: z.output<typeof event>) {
  return (
    m.attachments.length +
    (m.message_snapshots ?? []).reduce((sum, x) => sum + (x.message.attachments?.length ?? 0), 0)
  )
}
export class Discord {
  app: Runtime
  rest: DiscordRest
  keys?: KeyExchange
  lock = new Mutex()
  // Show Discord's typing signal while a turn is open (site.discord.typing).
  get typing() {
    return this.rest.config.typing
  }
  constructor(app: Runtime, rest: DiscordRest, keys?: KeyExchange) {
    this.app = app
    this.rest = rest
    this.keys = keys
  }
  async secret(m: z.output<typeof event>, signal: AbortSignal) {
    const command = m.content.match(/^\/key\s+(get|put)\s+([A-Z0-9_]{1,80})(?:\s+([^\r\n]+))?$/)
    const at = Date.parse(m.timestamp),
      now = this.app.store.clock.now()
    requireThat(
      command &&
        m.channel_id === this.rest.config.dm &&
        !m.guild_id &&
        !m.message_reference &&
        !m.message_snapshots &&
        !m.attachments.length &&
        !m.edited_timestamp &&
        !m.webhook_id &&
        Number.isFinite(at) &&
        at <= now + minute &&
        now - at < 5 * minute &&
        !m.author.bot &&
        m.author.id === this.rest.config.owner &&
        this.keys,
      "auth",
    )
    const [, op, name, value] = command
    requireThat(op === "get" ? !value : !!value, "bad-input")
    const id = key("key", m.id)
    if (!this.app.store.add("key-request", id, { at: this.app.store.clock.now() }, { status: "pending" }))
      return
    await this.keys.authorize?.(m.channel_id, signal)
    if (op === "put") await this.keys.write(name, value, signal)
    const result = op === "get" ? await this.keys.read(name, signal) : "Saved."
    requireThat(result && (await this.keys.deliver(m.channel_id, result, id, signal)), "unknown")
    this.app.store.put("key-request", id, { at: this.app.store.clock.now() }, { status: "verified" })
  }
  async collect(
    m: z.output<typeof event>,
    signal: AbortSignal,
  ): Promise<{ media: Media[]; attachmentSlots: number[] }> {
    const revision = m.edited_timestamp ? Date.parse(m.edited_timestamp) : 1
    const files = [
      ...m.attachments,
      ...(m.message_snapshots ?? []).flatMap((x) => x.message.attachments ?? []),
    ]
    requireThat(files.length <= 10 && files.every((x) => x.size <= attachmentLimit), "partial")
    // One file at a time, so a set of large uploads never sits in memory together.
    const fetched: PromiseSettledResult<Media>[] = []
    for (const f of files)
      fetched.push(
        await Promise.allSettled([
          (async () =>
            this.rest.vault.put(await this.rest.load(f, signal), {
              actor: this.app.settings.profile.principalRef,
              message: m.id,
              revision,
              name: f.filename,
              bytes: f.size,
              type: f.content_type?.split(";")[0] ?? "application/octet-stream",
            }))(),
        ]).then((x) => x[0]),
      )
    const received = fetched.flatMap((item, slot) =>
      item.status === "fulfilled" ? [{ slot, file: item.value }] : [],
    )
    return { media: received.map((item) => item.file), attachmentSlots: received.map((item) => item.slot) }
  }
  async receive(raw: unknown) {
    const parsed = event.safeParse(raw)
    if (!parsed.success) return
    const m = parsed.data,
      config = this.rest.config,
      store = this.app.store
    if (m.webhook_id || m.author.bot || m.author.id !== config.owner) return
    const thread = this.rest.thread(m.channel_id),
      venue = thread?.venue ?? m.channel_id
    const dm = venue === config.dm && !m.guild_id
    if (!this.rest.canUse(venue) || (!dm && m.guild_id !== config.guild)) return
    if (/^\/key\b/i.test(m.content.trimStart())) {
      // Edited or replayed historical commands never cause a fresh disclosure.
      if (m.edited_timestamp || store.clock.now() - Date.parse(m.timestamp) >= 5 * minute) return
      await bounded(8000, (s) => this.secret(m, s))
      return
    }
    // A credential pasted into chat is withheld from the turn, memory and logs,
    // but the message is still answered instead of silently dropped.
    const withheld = sensitive(m.content)
    // A credential command that is not the exact private form stays out entirely.
    if (withheld && keyCommand(m.content)) return
    const mention = new RegExp("<@!?" + config.bot + ">")
    if (!dm && !thread && !config.free.includes(venue) && !mention.test(m.content)) return
    const spoken = m.content.replace(mention, "").trim()
    const text = withheld
      ? "[A credential-like value in this message was withheld and not stored] " + redact(spoken)
      : spoken
    const revision = m.edited_timestamp ? Date.parse(m.edited_timestamp) : 1
    const at = Date.parse(m.edited_timestamp ?? m.timestamp)
    if (!Number.isFinite(at) || revision < 1) return
    const input: Input = {
      source: "discord",
      actor: this.app.settings.profile.principalRef,
      venue,
      thread: thread ? m.channel_id : undefined,
      event: m.id,
      message: m.id,
      at,
      revision,
      audience: dm || config.private.includes(venue) ? "owner" : "shared",
      text,
    }
    const dedupe = key(this.app.settings.installation, "discord", m.id, revision)
    if (store.get("inbox", dedupe)) return
    if (config.private.includes(venue))
      await bounded(2400, (s) => checkAudience(this.rest.api, config, venue, s))
    const ref = m.message_reference
    if (ref?.message_id) {
      const channel = ref.channel_id ?? m.channel_id,
        other = this.rest.thread(channel)
      if (this.rest.canUse(channel) || other)
        input.reply = {
          message: ref.message_id,
          venue: other?.venue ?? channel,
          thread: other ? channel : undefined,
        }
    }
    // Count the original attachments even if their downloads fail. A failed
    // upload must not be silently replaced with the file it was replying to.
    input.attachmentCount = fileCount(m)
    const size = (x: z.output<typeof event>) =>
      [...x.attachments, ...(x.message_snapshots ?? []).flatMap((y) => y.message.attachments ?? [])].reduce(
        (sum, f) => sum + f.size,
        0,
      )
    const current = await bounded(attachmentBudget(size(m)), (s) => this.collect(m, s)).catch(() => ({
      media: [],
      attachmentSlots: [],
    }))
    input.media = current.media
    input.attachmentSlots = current.attachmentSlots
    if (input.reply && !input.attachmentCount && ref?.type !== 1) {
      const channel = ref?.channel_id ?? m.channel_id
      const sameAudience =
        (channel === config.dm || config.private.includes(input.reply.venue)) === (input.audience === "owner")
      if (sameAudience) {
        if (input.reply.venue !== venue)
          await bounded(2400, (s) => checkAudience(this.rest.api, config, input.reply!.venue, s))
        const source = await bounded(4000, (s) => this.rest.message(channel, input.reply!.message, s)).catch(
          () => undefined,
        )
        if (
          source &&
          source.channel_id === channel &&
          source.id === input.reply.message &&
          [config.owner, config.bot].includes(source.author.id)
        ) {
          input.attachmentCount = fileCount(source)
          const delivered =
            source.author.id === config.bot && !source.edited_timestamp
              ? store.get<{ revision: number }>(
                  "sent-detail",
                  key(input.actor, input.source, input.reply.venue, input.reply.thread, input.reply.message),
                )
              : undefined
          input.reply.revision =
            delivered?.revision ?? (source.edited_timestamp ? Date.parse(source.edited_timestamp) : 1)
          const attached = await bounded(attachmentBudget(size(source)), (s) =>
            this.collect(source, s),
          ).catch(() => ({
            media: [],
            attachmentSlots: [],
          }))
          input.media = attached.media
          input.attachmentSlots = attached.attachmentSlots
        }
      }
    }
    if (!input.media.length && input.attachmentCount) input.text = "[Attachment unavailable] " + text
    if (!input.text && !input.media.length) return
    if (!thread && config.mentionThread && config.mention.includes(venue) && mention.test(m.content))
      input.text = "/thread " + input.text
    const a = store.tx(() => {
      const result = this.app.accept(input)
      const cursor = store.get<string>("discord-cursor", m.channel_id)
      if (!cursor || BigInt(cursor) < BigInt(m.id)) store.put("discord-cursor", m.channel_id, m.id)
      return result
    })
    if (!a.stale) {
      const stop = this.typing ? this.signal(a.request) : undefined
      try {
        await this.app.process(a.request)
      } finally {
        stop?.()
      }
    }
    return this.app.inbox.get(a.request)
  }
  // Keep a typing signal up while a turn is open, renewed every 8 s. A refused
  // or failed signal is ignored; it never holds up the turn.
  signal(request: string) {
    const origin = this.app.inbox.get(request)?.origin
    if (!origin) return
    const stop = new AbortController()
    const tick = () =>
      void bounded(4000, (s) => this.rest.typing(origin, s), stop.signal).catch(() => undefined)
    tick()
    const timer = setInterval(tick, 8000)
    return () => {
      clearInterval(timer)
      stop.abort()
    }
  }
  async backfill(channel: string, signal: AbortSignal) {
    const store = this.app.store
    requireThat(this.rest.canUse(channel) || this.rest.thread(channel), "auth")
    for (let n = 0; n < 20; n++) {
      const cursor = store.get<string>("discord-cursor", channel)
      if (!cursor) return
      const rows = await this.rest.api.json(
        "channels/" + channel + "/messages?after=" + cursor + "&limit=100",
        { signal },
        z.array(event),
      )
      if (!rows.length) return
      rows.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1))
      for (const m of rows) {
        await this.receive(m)
        const now = store.get<string>("discord-cursor", channel)
        if (!now || BigInt(now) < BigInt(m.id)) store.put("discord-cursor", channel, m.id)
      }
      if (rows.length < 100) return
    }
  }
  button(runId: string, scope: string, expires = this.app.store.clock.now() + 7 * day) {
    const run = this.app.inbox.get(runId)
    requireThat(run, "conflict")
    const id = token()
    this.app.store.add(
      "button",
      id,
      {
        run: runId,
        revision: run.revision,
        owner: this.rest.config.owner,
        venue: run.origin.thread ?? run.origin.venue,
        scope,
        expires,
      },
      { due: expires },
    )
    return id
  }
  press(id: string, actor: string, venue: string) {
    return this.app.store.tx(() => {
      const d = this.app.store.get<{
        run: string
        revision: number
        owner: string
        venue: string
        scope: string
        expires: number
      }>("button", id)
      requireThat(
        d && d.owner === actor && d.venue === venue && d.expires > this.app.store.clock.now(),
        "auth",
      )
      const r = this.app.inbox.get(d.run)
      requireThat(r?.revision === d.revision && r.state === "needs-owner", "conflict")
      this.app.store.remove("button", id)
      return d
    })
  }
}
export function burstDelay(text: string, previousAt: number | undefined, at: number) {
  if (
    /[.!?]$/.test(text) ||
    text.startsWith("/") ||
    !/(?:,|\.\.|(?:\band|\bwith|\balso|\bfor))\s*$/i.test(text)
  )
    return 0
  return Math.min(600, Math.max(100, previousAt === undefined ? 350 : (at - previousAt) * 1.5))
}
export class Mirror {
  api: Http
  store: Store
  constructor(api: Http, store: Store) {
    this.api = api
    this.store = store
  }
  async send(
    exchange: {
      id: string
      origin: Origin
      session: string
      at: number
      answered: number
      question: string
      answer: string
    },
    signal: AbortSignal,
  ) {
    const e = exchange
    if (
      e.origin.audience !== "owner" ||
      e.origin.surface !== "discord" ||
      sensitive(e.question + e.answer) ||
      /\/key\b|\[removed\]/.test(e.question + e.answer)
    )
      return false
    if (!this.store.add("mirror", e.id, { at: e.at }, { status: "submitted", due: e.at + 30 * day }))
      return false
    const body = {
      platform: "discord",
      chatId: e.origin.venue,
      threadId: e.origin.thread,
      isDM: !e.origin.thread,
      delivered: true,
      sender: "owner",
      inboundKind: "request",
      sessionId: e.session,
      turnId: e.id,
      prompt: { at: e.at, text: e.question },
      response: { at: e.answered, text: e.answer },
    }
    await bounded(
      minute,
      (s) =>
        this.api.json("glasses/v1/notify/hermes", { signal: s, body }, z.record(z.string(), z.unknown())),
      signal,
    )
    this.store.put("mirror", e.id, { at: e.at }, { status: "delivered", due: e.at + 30 * day })
    return true
  }
}
