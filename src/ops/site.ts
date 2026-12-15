export { readPrivate } from "../core/files.ts"
import { z } from "zod"
import type { Store } from "../core/store.ts"
import {
  families,
  resolveRelease,
  proxyInventory,
  parseRelease,
  rememberRelease,
} from "../providers/catalog.ts"
import { settings, type Settings } from "../core/settings.ts"
import { bounded, key, requireThat, safeURL, sensitive } from "../core/util.ts"
import { contacts } from "../work/coordination.ts"
import { guestBinding } from "../work/guests.ts"
import { opportunityFeeds, verifyFeed } from "../adapters/opportunities.ts"
import { confirmationBinding, verifyThreads } from "../adapters/resolutions.ts"
import { paidNarration, studioVoice } from "../adapters/studio-voice.ts"
import { waveBinding } from "../adapters/wave.ts"
import { guides } from "../adapters/guidance.ts"
import { OwnerPages, researchConfig } from "../adapters/research.ts"
import { hasWellness, wellnessID } from "../adapters/wellness.ts"
import { travelBinding } from "../adapters/routes.ts"
import { Deposits } from "../adapters/funds.ts"
import { personalBinding, channelFor } from "../adapters/personal.ts"
import { printerBinding, probePrinter } from "../adapters/printers.ts"
import { libraries } from "../adapters/libraries.ts"
import { accounts } from "../adapters/communication.ts"
import { recipient } from "../adapters/messages.ts"
import { reportLink } from "../reports/compiler.ts"
import { planeListSource } from "../adapters/plane-lists.ts"
import { planeConfig } from "../adapters/plane.ts"
import { verifyDiscord } from "../adapters/discord-access.ts"
import { discordConfig } from "../surfaces/discord.ts"
import { discordVoiceConfig } from "../surfaces/discord-voice.ts"
import { displays } from "../surfaces/display.ts"
import { voiceCall } from "../surfaces/voice-call.ts"
import { liveFamily } from "../providers/gemini-catalog.ts"
import { roles, dailyPlan, uniqueSchedules } from "./compatibility.ts"
import { bearer, fileSecrets, Http, Infisical, type Fetcher, type SecretSource } from "../adapters/http.ts"
import { envLogin, openVault, SearchingVault } from "../adapters/infisical.ts"
import { rule } from "./wakes.ts"
import { eventBinding } from "./event-reminders.ts"
import { contextSource } from "../adapters/briefs.ts"
import { channelPlan, readChannels } from "../adapters/channels.ts"
import { routes } from "./bindings.ts"
import { Gate } from "./gate.ts"

const id = z
  .string()
  .trim()
  .min(1)
  .max(250)
  .refine((x) => !sensitive(x))
const code = z.string().regex(/^[A-Za-z][\w.-]{0,98}$/)
const path = z
  .string()
  .startsWith("/")
  .max(1024)
  .refine((v) => !v.includes("..") && !/[\r\n\0]/.test(v))
const indexURL = z.string().refine((v) => safeURL(v) && reportLink(v) === v)
const siteURL = z.string().refine((v) => safeURL(v) && new URL(v).origin === v)
const speakerScope = z.string().regex(/^speaker:[a-z0-9_.-]{1,65}$/)
const listening = z
  .object({ music: speakerScope, dinner: speakerScope.optional(), ceiling: z.number().positive().max(1) })
  .strict()
const playerId = id.regex(/^media_player\.[a-z0-9_]+$/)
const mix = z
  .object({
    name: id
      .min(2)
      .max(75)
      .regex(/^[\p{L}\p{N}][\p{L}\p{N} ’'&-]+$/u)
      .refine((s) => !/^usual$/i.test(s)),
    id: id.refine((s) => !/[\x00-\x1f]/.test(s)),
  })
  .strict()
const room = z
  .object({
    mixes: z.array(mix).min(1).max(80).optional(),
    listening: listening.optional(),
    name: id,
    lights: z.array(id.regex(/^(?:light|switch)\.[a-z0-9_]+$/)),
    tv: playerId.optional(),
    player: playerId.optional(),
    playlist: id.optional(),
    step: z.number().min(0.01).max(0.3).optional(),
    dinner: id.regex(/^scene\.[a-z0-9_]+$/).optional(),
  })
  .strict()
// Home Assistant scripts the alarm and TV launcher call. The defaults are
// examples; an installation names its own scripts here.
const haScript = id.regex(/^script\.[a-z0-9_]+$/)
export const defaultAlarmScripts = {
  apply: "script.assistant_apply_alarm",
  soundSet: "script.alarm_sound_set",
  soundPlay: "script.alarm_sound_play",
  tvLauncher: "script.tv_launcher_play_media",
}
export const alarmScripts = z
  .object({
    apply: haScript.default(defaultAlarmScripts.apply),
    soundSet: haScript.default(defaultAlarmScripts.soundSet),
    soundPlay: haScript.default(defaultAlarmScripts.soundPlay),
    tvLauncher: haScript.default(defaultAlarmScripts.tvLauncher),
  })
  .strict()
const entities = (rooms: z.output<typeof room>[]) =>
  rooms.flatMap((r) => [...r.lights, r.player, r.tv, r.dinner]).filter((e): e is string => !!e)
const client = z
  .object({
    id: code,
    role: z.enum(["owner", "device", "job", "worker", "observer", "peer", "voice", "source", "display"]),
    environment: id,
    project: id,
    destinations: z
      .object({ dm: id.optional(), home: id.optional(), passive: id.optional() })
      .strict()
      .optional(),
  })
  .strict()
// Optional proxy aliases only. Use the current service defaults when omitted.
const audioAlias = id.refine(
  (name) => /^[a-z]+(?:[-_][a-z]+)*$/i.test(name),
  "Choose an unversioned audio alias.",
)
const machine = z
  .object({ device: id, project: id, branch: id, provider: id, models: z.array(id).nonempty() })
  .strict()
// Either a resolver token file or a universal-auth login file (KEY=value lines
// with INFISICAL_CLIENT_ID and INFISICAL_CLIENT_SECRET). A handle without its
// own folder is searched in the listed folders in order.
const keyStore = z
  .object({
    tokenFile: path.optional(),
    login: path.optional(),
    paths: z
      .array(z.string().regex(/^\/[\w./-]*$/))
      .min(1)
      .max(4)
      .optional(),
    projectId: id,
    environment: code,
    handles: z.record(code, z.object({ path: z.string().startsWith("/").optional(), name: code }).strict()),
  })
  .strict()
  .refine((v) => !v.tokenFile !== !v.login, "Use either tokenFile or login")
  .refine((v) => Object.values(v.handles).every((h) => h.path || v.paths), "Give each handle a folder")
const voices = z
  .object({
    room: id.optional(),
    surface: z.enum(["speaker", "clock", "glasses", "discord-voice"]),
    shared: z.boolean(),
    consent: z.boolean(),
  })
  .strict()
// Voice transport behind the shared VoiceEndpoint interface. GPT-Live stays
// the launch default. Gemini Live names an unversioned family only.
export const voiceTransport = z.discriminatedUnion("transport", [
  z.object({ transport: z.literal("gpt-live") }).strict(),
  z
    .object({
      transport: z.literal("gemini-live"),
      family: liveFamily.default("live"),
      voice: z
        .string()
        .regex(/^[A-Za-z][\w-]{0,40}$/)
        .optional(),
      language: z
        .string()
        .regex(/^[a-z]{2,3}(?:-[A-Z]{2})?$/)
        .optional(),
    })
    .strict(),
])
export const geminiOrigin = "https://generativelanguage.googleapis.com"
export const siteSchema = z
  .object({
    voice: voiceTransport.default({ transport: "gpt-live" }),
    discordVoice: discordVoiceConfig.optional(),
    daily: dailyPlan.optional(),
    wave: waveBinding.optional(),
    confirmations: confirmationBinding.optional(),
    opportunityFeeds: opportunityFeeds.optional(),
    peerContacts: contacts.optional(),
    guests: guestBinding.optional(),
    updates: z
      .object({ file: path, publicKey: z.string().regex(/^[a-f0-9]{64}$/) })
      .strict()
      .optional(),
    hoursLens: z
      .string()
      .regex(/^[a-z][a-z0-9_]*$/)
      .optional(),
    research: researchConfig.optional(),
    personal: personalBinding.optional(),
    printer: printerBinding.optional(),
    travel: travelBinding.optional(),
    displays: displays.default({}),
    libraries: libraries.default({}),
    voiceCalls: z.record(code, voiceCall).default({}),
    alarm: z
      .object({ scripts: alarmScripts.default(defaultAlarmScripts) })
      .strict()
      .default({ scripts: defaultAlarmScripts }),
    // Hermes-compatible routes for the old API's callers (src/surfaces/hermes-compat.ts). Each
    // credential is a client handle (client.<credential>); today's callers share one key.
    hermesCompat: z
      .object({
        callers: z
          .array(
            z
              .object({
                id: code,
                credential: code,
                scopes: z.array(z.enum(["runs", "sessions", "voice"])).min(1),
                agent: z.string().max(200).optional(),
              })
              .strict(),
          )
          .min(1)
          .max(16),
        rooms: z
          .record(
            z.string().max(128),
            z
              .object({
                room: z.string().max(80).optional(),
                shared: z.boolean().optional(),
                consent: z.boolean().optional(),
              })
              .strict(),
          )
          .default({}),
        maxConcurrent: z.int().min(1).max(64).default(8),
      })
      .strict()
      .optional(),
    recipients: z.array(recipient).max(500).default([]),
    memo: z
      .object({ voice: code, licensed: z.literal(true) })
      .strict()
      .optional(),
    version: z.literal(1),
    settings: z.custom<Settings>().transform((input) => settings(input)),
    discord: discordConfig,
    plane: planeConfig,
    accounts,
    secrets: z.object({ files: z.record(code, path), infisical: keyStore.optional() }).strict(),
    provider: z
      .object({
        mode: z.literal("codex-proxy"),
        classifier: id.optional(),
        // The Hermes-policy Jev router (config/assistant/router/router.toml). Its secret references
        // (e.g. "openrouter") resolve through secrets like every other credential.
        router: z.object({ config: path }).strict().optional(),
        effort: z.boolean(),
        priority: z.boolean(),
        usage: z.boolean(),
        completionTokens: z.boolean(),
        realtime: audioAlias.optional(),
        transcription: audioAlias.optional(),
        attachmentTranscription: audioAlias.optional(),
      })
      .strict(),
    rooms: z.array(room).nonempty(),
    t3: z
      .object({
        inputClient: code.optional(),
        executable: path,
        machine,
        guides: guides.optional(),
        artifactOrigins: z.array(siteURL).nonempty(),
        reviews: path,
        automaticPageReview: z.boolean().optional(),
      })
      .strict(),
    reports: z
      .object({
        phoneSignIn: z.boolean().optional(),
        arrivalMinutes: z.int().min(0).max(90).optional(),
        artistIndex: indexURL.optional(),
        workIndex: indexURL.optional(),
        health: z.boolean().optional(),
        origin: siteURL,
        allowedLinks: z.array(siteURL),
        room: code,
        player: playerId,
        narrator: studioVoice,
        inputs: z.array(contextSource).optional(),
        contactLens: z
          .string()
          .regex(/^[a-z][a-z0-9_]*$/)
          .optional(),
      })
      .strict(),
    clients: z.array(client).nonempty(),
    roles: z
      .record(code, z.object({ role: roles, target: z.enum(["dm", "home", "passive"]) }).strict())
      .default({}),
    voices: z.record(code, voices).default({}),
    beeper: z.record(id, z.array(id)).optional(),
    rules: z.array(rule).default([]),
    profile: path.optional(),
    port: z.int().min(1024).max(65535).default(7437),
    events: z.array(eventBinding).default([]),
  })
  .strict()
export type Site = z.output<typeof siteSchema>
export function parseSite(raw: unknown) {
  const site = siteSchema.parse(raw),
    s = site.settings
  const aliases = [s.models.luna, s.models.sol, s.models.astra]
  requireThat(
    site.t3.machine.provider === "codex" && site.t3.machine.models.every((m) => aliases.includes(m)),
    "auth",
    "Use the Codex provider with version-free worker families.",
  )
  requireThat(!site.provider.classifier || aliases.includes(site.provider.classifier), "auth")
  for (const b of site.opportunityFeeds ?? [])
    requireThat(
      !site.clients.some((c) => c.role === "source" && c.project === "radar." + b.source),
      "conflict",
    )
  const confirmers = site.clients.filter((c) => c.role === "source" && c.project === "resolution.check")
  requireThat(confirmers.length === (site.confirmations ? 1 : 0), "auth")
  if (site.confirmations) {
    requireThat(!site.wave || site.confirmations.ownerHandle === site.wave.ownerHandle, "conflict")
    requireThat(
      site.confirmations.people.every((p) => p.person !== s.profile.principalRef),
      "auth",
    )
  }
  requireThat(!site.travel || site.personal?.tracker, "missing-capability")
  requireThat(
    !site.peerContacts ||
      site.peerContacts.every((p) => site.clients.some((c) => c.id === p.id && c.role === "peer")),
    "auth",
  )
  requireThat(!site.reports.health || hasWellness(site.personal?.sources ?? []), "missing-capability")
  requireThat(
    !site.t3.inputClient ||
      site.clients.some(
        (c) =>
          c.id === site.t3.inputClient &&
          c.role === "worker" &&
          c.project === s.worker.project &&
          c.environment === s.worker.device,
      ),
    "auth",
  )
  requireThat(
    !site.t3.guides?.some((x) => !site.t3.machine.models.includes(parseRelease(x.model)?.family ?? x.model)),
    "conflict",
  )
  const { allowedLinks, artistIndex, workIndex } = site.reports
  for (const url of [artistIndex, workIndex])
    if (url) requireThat(allowedLinks.includes(new URL(url).origin), "auth")
  if (workIndex) {
    const prefix = site.plane.web.replace(/\/$/, "") + "/" + site.plane.workspace + "/"
    const url = new URL(workIndex)
    requireThat(url.href.startsWith(prefix) && !/%(?:25|2e|2f|5c)/i.test(url.pathname), "auth")
  }
  const feeds = site.reports.inputs ?? []
  requireThat(
    new Set(feeds.map((i) => i.id)).size === feeds.length &&
      !feeds.some(
        (i) =>
          ["calendar", "contacts", wellnessID].includes(i.id) ||
          (site.reports.health && i.kind === "health") ||
          (site.wave && i.id === "wave"),
      ),
    "conflict",
  )
  requireThat(
    s.mode === "live" &&
      site.discord.dm === s.privateVenue &&
      site.discord.owner !== site.discord.bot &&
      site.discord.owner !== site.discord.dm &&
      !site.discord.free.includes(site.discord.dm) &&
      !site.discord.mention.includes(site.discord.dm),
    "auth",
  )
  requireThat(
    site.t3.machine.device === s.worker.device &&
      site.t3.machine.project === s.worker.project &&
      site.t3.machine.models.includes(s.models.sol),
    "conflict",
  )
  requireThat(
    new Set(site.clients.map((c) => c.id)).size === site.clients.length &&
      site.clients.filter((c) => c.role === "owner").length === 1,
    "auth",
  )
  requireThat(
    Object.keys(site.voices).every((id) => site.clients.some((c) => c.id === id && c.role === "voice")),
    "auth",
  )
  const channels = [
    site.discord.owner,
    site.discord.bot,
    site.discord.guild,
    site.discord.dm,
    ...site.discord.free,
    ...site.discord.mention,
    ...(site.discordVoice?.channels ?? []),
  ]
  requireThat(
    new Set(channels).size === channels.length &&
      new Set(site.discord.private).size === site.discord.private.length &&
      site.discord.private.every((id) => site.discord.free.includes(id) || site.discord.mention.includes(id)),
    "conflict",
    "Ambiguous Discord binding",
  )
  requireThat(
    !site.discordVoice || !Object.hasOwn(site.voices, "discord-vc-" + site.discord.guild),
    "conflict",
  )
  requireThat(
    new Set(site.rooms.map((r) => r.name.toLowerCase())).size === site.rooms.length &&
      new Set(entities(site.rooms)).size === entities(site.rooms).length,
    "conflict",
  )
  for (const room of site.rooms) {
    const mixes = room.mixes ?? []
    requireThat(
      !mixes.length || (room.player && new Set(mixes.map((m) => m.name.toLowerCase())).size === mixes.length),
      "conflict",
    )
  }
  const scopes = site.rooms.flatMap((r) =>
    r.listening ? [r.listening.music, ...(r.listening.dinner ? [r.listening.dinner] : [])] : [],
  )
  requireThat(
    scopes.length === new Set(scopes).size &&
      site.rooms.every((r) => !r.listening || (r.player && (!r.listening.dinner || r.dinner))),
    "conflict",
  )
  if (scopes.length)
    requireThat(
      site.clients.some((c) => c.role === "source" && c.project === "adjust.speaker"),
      "missing-capability",
    )
  const targets = new Set<string>()
  for (const [id, binding] of Object.entries(site.displays)) {
    requireThat(
      site.clients.some((c) => c.id === id && c.role === "display"),
      "auth",
    )
    if (binding.kind === "glasses") {
      requireThat(
        binding.voice &&
          Object.hasOwn(site.voices, binding.voice) &&
          site.voices[binding.voice].surface === "glasses" &&
          !site.voices[binding.voice].shared,
        "auth",
      )
    } else requireThat(!binding.voice, "auth")
    const target = binding.voice ?? binding.kind
    requireThat(!targets.has(target), "conflict")
    targets.add(target)
  }
  for (const [name, binding] of Object.entries(site.voiceCalls)) {
    requireThat(Object.hasOwn(site.voices, name), "auth")
    const v = site.voices[name]
    requireThat(
      binding.identity === "personal-button"
        ? v.surface === "glasses" && !v.shared
        : site.clients.some((c) => c.role === "source" && c.project === "speaker." + name),
      "auth",
    )
  }
  requireThat(
    !site.guests ||
      site.guests.contacts.every(
        (p) => site.beeper && Object.hasOwn(site.beeper, p.person) && site.beeper[p.person].includes(p.chat),
      ),
    "auth",
  )
  requireThat(
    site.recipients.every(
      (p) => site.beeper && Object.hasOwn(site.beeper, p.person) && site.beeper[p.person].includes(p.chat),
    ) && new Set(site.recipients.map((r) => r.chat)).size === site.recipients.length,
    "auth",
  )
  for (const c of site.clients) {
    if (c.project.startsWith("radar."))
      requireThat(
        c.role === "source" &&
          /^radar\.[a-z][a-z0-9_-]{0,39}$/.test(c.project) &&
          site.clients.filter((x) => x.project === c.project).length === 1,
        "auth",
      )
    if (c.project.startsWith("fresh."))
      requireThat(
        c.role === "source" &&
          ["fresh.calendar", "fresh.list", "fresh.events"].includes(c.project) &&
          site.clients.filter((x) => x.project === c.project).length === 1,
        "auth",
      )
    if (c.project.startsWith("itinerary."))
      requireThat(
        c.role === "source" && site.accounts.calendars.some((a) => c.project === "itinerary." + a.name),
        "auth",
      )
    if (c.role === "display") requireThat(Object.hasOwn(site.displays, c.id), "auth")
    if (c.role === "voice") requireThat(Object.hasOwn(site.voices, c.id), "auth")
    if (c.role === "job") requireThat(Object.hasOwn(site.roles, c.id), "auth")
    if (c.destinations?.dm) requireThat(c.destinations.dm === s.privateVenue, "auth")
    requireThat(!c.id.startsWith("hook."), "auth")
  }
  requireThat(uniqueSchedules(site.roles, site.daily), "conflict")
  requireThat(
    Object.keys(site.roles).every((id) => site.clients.some((c) => c.id === id && c.role === "job")),
    "auth",
  )
  if (site.research?.pages)
    requireThat(
      ["https://here.now", "https://api.here.now"].includes(s.bindings.herenow?.replace(/\/$/, "")),
      "auth",
    )
  if (site.research?.web?.search)
    requireThat(s.bindings.brave?.replace(/\/$/, "") === "https://api.search.brave.com", "auth")
  if (site.libraries.books) requireThat(s.bindings.books?.replace(/\/$/, "").endsWith("/agent"), "auth")
  if (site.accounts.conditionalMoves || site.accounts.conditionalRemovals || site.accounts.messageBody)
    requireThat(s.bindings.composio?.replace(/\/$/, "").endsWith("/api/v3.1"), "auth")
  if (site.libraries.seerr) requireThat(s.bindings.seerr?.replace(/\/$/, "").endsWith("/api/v1"), "auth")
  if (site.voice.transport === "gemini-live")
    requireThat(s.bindings.gemini?.replace(/\/$/, "") === geminiOrigin, "auth")
  for (const name of [
    ...(site.travel ? ["directions"] : []),
    ...Object.keys(site.libraries),
    "memory",
    "ingest",
    "plane",
    "discord",
    "composio",
    "provider",
    "realtime",
    "home",
    ...(site.beeper ? ["beeper"] : []),
    ...(site.voice.transport === "gemini-live" ? ["gemini"] : []),
    ...(site.memo || paidNarration(site.reports.narrator) ? ["elevenlabs"] : []),
    ...(site.secrets.infisical ? ["keystore"] : []),
  ])
    requireThat(Object.hasOwn(s.bindings, name), "missing-capability", "Incomplete service addresses")
  const available = new Set([
    ...Object.keys(site.secrets.files),
    ...Object.keys(site.secrets.infisical?.handles ?? {}),
  ])
  requireThat(
    available.size ===
      Object.keys(site.secrets.files).length + Object.keys(site.secrets.infisical?.handles ?? {}).length,
    "conflict",
  )
  const required = [
    ...(site.travel ? ["directions"] : []),
    ...(site.research?.pages ? ["herenow"] : []),
    ...(site.research?.web?.search ? ["brave"] : []),
    ...Object.keys(site.libraries),
    "memory.read",
    "memory.ingest",
    "plane",
    "discord",
    "composio",
    "provider",
    "home",
    "realtime",
    ...(site.beeper ? ["beeper"] : []),
    ...(site.voice.transport === "gemini-live" ? ["gemini"] : []),
    ...(site.memo || paidNarration(site.reports.narrator) ? ["elevenlabs"] : []),
    ...site.clients.map((c) => "client." + c.id),
    ...[...site.rules, ...site.events].map((r) => "hook." + r.source),
    ...(s.bindings.glasses ? ["glasses"] : []),
  ]
  requireThat(
    required.every((n) => available.has(n)),
    "missing-capability",
    "Missing credential references",
  )

  return site
}
export function configureSecrets(site: Site, fetcher?: Fetcher) {
  const files = fileSecrets(site.secrets.files)
  const vault = site.secrets.infisical
  const resolver = !vault
    ? undefined
    : vault.login
      ? openVault({
          base: site.settings.bindings.keystore,
          login: envLogin(vault.login),
          projectId: vault.projectId,
          environment: vault.environment,
          handles: vault.handles,
          paths: vault.paths ?? [],
          fetcher,
        })
      : vault.paths
        ? new SearchingVault(
            new Http(
              site.settings.bindings.keystore,
              bearer(fileSecrets({ vault: vault.tokenFile! }), "vault"),
              fetcher,
            ),
            vault.projectId,
            vault.environment,
            vault.handles,
            vault.paths,
          )
        : new Infisical(
            new Http(
              site.settings.bindings.keystore,
              bearer(fileSecrets({ vault: vault.tokenFile! }), "vault"),
              fetcher,
            ),
            vault.projectId,
            vault.environment,
            Object.fromEntries(
              Object.entries(vault.handles).map(([k, h]) => [k, { name: h.name, path: h.path! }]),
            ),
          )
  const resolve: SecretSource = async (ref, s) => {
    const value =
      resolver && Object.hasOwn(resolver.handles, ref) ? await resolver.resolve(ref, s) : await files(ref, s)
    requireThat(value.length >= 12 && !/[\r\n]/.test(value), "auth")
    return value
  }
  return { resolve, resolver }
}
function siteChecks(site: Site, resolve: SecretSource, fetcher: Fetcher, store?: Store) {
  const api = (name: string, ref: string, style: "bearer" | "api" | "bot" = "bearer") =>
    new Http(
      site.settings.bindings[name],
      async (signal) => {
        const value = await resolve(ref, signal)
        const headers: Record<string, string> = {}
        if (style === "api") headers["X-API-Key"] = value
        else headers.Authorization = (style === "bot" ? "Bot " : "Bearer ") + value
        return headers
      },
      fetcher,
    )
  const checks: Record<string, (s: AbortSignal) => Promise<void>> = {
    ...(site.research
      ? {
          research: async (s: AbortSignal) => {
            if (site.research!.pages) {
              const binding = site.research!.pages
              await new OwnerPages(api("herenow", "herenow"), binding, { now: Date.now }).details(
                binding.owned,
                s,
              )
            }
            if (site.research!.web?.search) await resolve("brave", s)
          },
        }
      : {}),
    ...(site.travel
      ? {
          directions: async (s: AbortSignal) => {
            await api("directions", "directions").json(
              "status",
              { signal: s },
              z.object({ version: id, tileset_last_modified: z.int().positive() }),
            )
          },
        }
      : {}),
    ...(site.printer ? { printer: (s: AbortSignal) => probePrinter(site.printer!, s) } : {}),
    libraries: async (s) => {
      const addr = site.settings.bindings
      if (site.libraries.books) {
        const resource = addr.books.replace(/\/$/, "")
        await api("books", "books").json(
          "me",
          { signal: s, headers: { "X-Book-Resource": resource } },
          z.object({
            owner: z.literal(site.libraries.books.owner),
            service: z.literal("books"),
            resource: z.literal(resource),
          }),
        )
      }
      if (site.libraries.seerr)
        await api("seerr", "seerr", "api").json(
          "auth/me",
          { signal: s },
          z.object({ id: z.literal(site.libraries.seerr.user) }),
        )
    },
    clients: async (s) => {
      const values = await Promise.all(site.clients.map((c) => resolve("client." + c.id, s)))
      requireThat(new Set(values.map((v) => key(v))).size === values.length, "auth")
    },
    memory: async (s) => {
      const rows = await readChannels(api("memory", "memory.read"), s)
      for (const b of site.opportunityFeeds ?? []) verifyFeed(b, rows)
      if (site.confirmations) verifyThreads(site.confirmations, rows)
      if (site.wave)
        requireThat(
          ["transcripts.wave", "recordings.wave"].every((name) => rows.some((c) => c.name === name)),
          "missing-capability",
        )
      if (site.personal)
        requireThat(
          site.personal.sources.every((k) => rows.some((c) => c.name === channelFor(k))),
          "missing-capability",
        )
      if (site.personal?.cash)
        await new Deposits(api("memory", "memory.read"), site.personal.cash, {
          now: Date.now,
        }).verify(s)
      requireThat(
        channelPlan(rows, "").channels.every((c) => c.state === "ready"),
        "missing-capability",
      )
    },
    plane: async (s) => {
      const service = api("plane", "plane", "api"),
        p = site.plane
      await service.json("api/v1/users/me/", { signal: s }, z.object({ id: z.literal(p.assistant) }))
      const list = z.array(z.object({ id: z.string() }))
      const data = await service.json(
        "api/v1/workspaces/" + p.workspace + "/projects/" + p.project + "/states/",
        { signal: s },
        z.union([list, z.object({ results: list })]),
      )
      const ids = new Set((Array.isArray(data) ? data : data.results).map((x) => x.id))
      requireThat(
        Object.values(p.states).every((id) => ids.has(id)),
        "conflict",
      )
      for (const binding of p.lists ?? []) await planeListSource(service, p).read(binding.name, s)
    },
    home: async (s) => {
      const ha = api("home", "home")
      await ha.json(
        "api/config",
        { signal: s },
        z.object({ time_zone: z.literal(site.settings.profile.timeZone), version: id }),
      )
      if (site.personal?.tracker)
        await ha.json(
          "api/states/" + site.personal.tracker,
          { signal: s },
          z.object({ entity_id: z.literal(site.personal.tracker), last_updated: z.string() }),
        )
      const ids = [...new Set([...entities(site.rooms), site.reports.player])]
      for (let i = 0; i < ids.length; i += 6)
        await Promise.all(
          ids.slice(i, i + 6).map(async (ref) => {
            await ha.json(
              "api/states/" + ref,
              { signal: s },
              z.object({
                entity_id: z.literal(ref),
                state: z.string().min(1),
                last_updated: z.string().min(1),
              }),
            )
          }),
        )
      const scripts = await ha.json(
        "api/services",
        { signal: s },
        z.array(z.object({ domain: id, services: z.record(z.string(), z.unknown()) })),
      )
      const script = scripts.find((x) => x.domain === "script")?.services
      requireThat(
        script &&
          Object.values(site.alarm.scripts).every((k) => Object.hasOwn(script, k.replace(/^script\./, ""))),
        "missing-capability",
      )
    },
    discord: async (s) => {
      const credential = await resolve("discord", s)
      const rest = new Http(
        site.settings.bindings.discord,
        async () => ({ Authorization: "Bot " + credential }),
        fetcher,
      )
      await verifyDiscord(rest, site.discord, site.discordVoice?.channels ?? [], s)
    },
    models: async (s) => {
      const rows = await proxyInventory(api("provider", "provider"), s)
      s.throwIfAborted()
      for (const family of families) {
        const available = resolveRelease(rows, family)
        if (store) rememberRelease(store, available)
      }
    },
    credentials: async (s) => {
      for (const ref of new Set([
        "memory.ingest",
        "composio",
        "realtime",
        ...(site.beeper ? ["beeper"] : []),
        ...(site.voice.transport === "gemini-live" ? ["gemini"] : []),
        ...(site.memo || paidNarration(site.reports.narrator) ? ["elevenlabs"] : []),
        ...(site.settings.bindings.glasses ? ["glasses"] : []),
        ...[...site.rules, ...site.events].map((r) => "hook." + r.source),
      ]))
        await resolve(ref, s)
    },
  }
  return checks
}
async function runChecks(checks: ReturnType<typeof siteChecks>, names: string[], signal?: AbortSignal) {
  const gaps: string[] = []
  await Promise.all(
    names.map(async (name) => {
      try {
        requireThat(Object.hasOwn(checks, name), "missing-capability")
        await bounded(6500, checks[name], signal)
      } catch {
        gaps.push(name)
      }
    }),
  )
  return gaps.sort()
}
export async function probes(site: Site, resolve: SecretSource, fetcher: Fetcher = fetch, store?: Store) {
  const checks = siteChecks(site, resolve, fetcher, store)
  const gaps = await runChecks(checks, Object.keys(checks))
  return { ok: !gaps.length, gaps, mode: site.settings.mode, site: key(site) }
}
export async function retryChecks(
  site: Site,
  resolve: SecretSource,
  fetcher: Fetcher,
  names: string[],
  signal: AbortSignal,
  store?: Store,
) {
  return runChecks(siteChecks(site, resolve, fetcher, store), names, signal)
}
export function operational(gate: Gate) {
  const gaps = routes.filter((r) => {
    try {
      gate.assert(r)
      return false
    } catch {
      return true
    }
  })
  return { ok: gaps.length === 0, gaps, mode: "live" }
}
