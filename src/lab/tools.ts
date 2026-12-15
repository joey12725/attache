import { z } from "zod"
import { Http } from "../adapters/http.ts"
import type { SearchingVault } from "../adapters/infisical.ts"
import { McpClient } from "../adapters/mcp.ts"
import {
  BeeperReads,
  Dawarich,
  HomeStates,
  MediaStatus,
  PlaneReads,
  summariseState,
  type MediaApis,
  type MediaService,
} from "../adapters/service-reads.ts"
import { fetchPublic, ProxySearch, searchResult, pageText } from "../adapters/web-search.ts"
import { publicAddress } from "../adapters/research.ts"
import { key, requireThat, Fault } from "../core/util.ts"
import type { Context } from "../core/runtime.ts"
import { ownerSurfaces } from "../tools/daily.ts"
import type { Registry, Tool } from "../tools/registry.ts"
import type { LabService, ResolvedLab } from "./config.ts"
import { physicalAllowed, type EffectGate } from "./effects.ts"
import { connectRanks, fusedSearchTool, registerConnectTools, searchClients } from "./connect-tools.ts"

// The lab's live tool set. Each call goes through the effect gate: reads are
// receipted, anything that would message people, request media or show
// something on the glasses goes to the recorded sink, and a physical action is
// possible only for an allowlisted harmless entity with a registered restore.
export const labPermissions = [
  "web",
  "home",
  "media",
  "location",
  "work",
  "glasses",
  "messages",
  "calendar",
  "mail",
]

type Auth = "bearer" | "x-api-key" | "plane" | "none"
const auth: Record<LabService, Auth> = {
  proxy: "bearer",
  home: "bearer",
  seerr: "x-api-key",
  sonarr: "x-api-key",
  radarr: "x-api-key",
  lidarr: "x-api-key",
  kavita: "none",
  audiobookshelf: "bearer",
  dawarich: "bearer",
  plane: "plane",
  glasses: "bearer",
  beeper: "bearer",
}
export function labHttp(lab: ResolvedLab, vault: SearchingVault, name: LabService) {
  const s = lab.services[name]
  if (!s) return undefined
  const kind = auth[name]
  const credential = s.credential
  return new Http(
    s.base,
    kind === "none" || !credential
      ? undefined
      : async (signal): Promise<Record<string, string>> => {
          const secret = await vault.resolve(credential, signal)
          if (kind === "bearer") return { Authorization: "Bearer " + secret }
          if (kind === "plane") return { "X-API-Key": secret }
          return { "X-Api-Key": secret }
        },
  )
}
export type LabClients = ReturnType<typeof labClients>
export function labClients(lab: ResolvedLab, vault: SearchingVault, now: () => number = Date.now) {
  const http = (n: LabService) => labHttp(lab, vault, n)
  const media: MediaApis = {}
  for (const n of ["seerr", "sonarr", "radarr", "lidarr", "kavita", "audiobookshelf"] as const) {
    const h = http(n)
    if (h) media[n] = h
  }
  const proxy = http("proxy"),
    home = http("home"),
    dawarich = http("dawarich"),
    plane = http("plane"),
    glasses = http("glasses"),
    beeper = http("beeper")
  const kavitaRef = lab.services.kavita?.credential
  const workspace = lab.services.plane?.workspace
  const search = proxy ? new ProxySearch(proxy, "luna", { now }) : undefined
  return {
    search,
    // Octen fused with the proxy search, and Composio Connect (src/lab/connect-tools.ts).
    ...searchClients(undefined, search),
    home: home ? new HomeStates(home) : undefined,
    media: Object.keys(media).length
      ? new MediaStatus(media, kavitaRef ? (s) => vault.resolve(kavitaRef, s) : undefined, now)
      : undefined,
    location: dawarich ? new Dawarich(dawarich, now) : undefined,
    plane:
      plane && workspace
        ? new PlaneReads(plane, () => vault.resolve(workspace, AbortSignal.timeout(20_000)))
        : undefined,
    glasses: glasses ? new McpClient(glasses, "mcp") : undefined,
    beeper: beeper ? new BeeperReads(beeper) : undefined,
  }
}

// Read-type glasses tools. Everything else on that server is a write: the
// display ones count as RIW to the owner only, but stay in the sink for now.
export const glassesReads = [
  "calendar_agenda",
  "home_summary",
  "report_latest",
  "glasses_link_status",
  "glasses_get_context",
  "notifications_list",
  "timer_list",
  "alarm_list",
  "status_read",
  "travel_list_flights",
  "docs_list",
  "docs_read",
  "media_now_playing",
  "ha_panel",
  "t3_usage",
  "health_overview",
] as const
// The owner's request names a device action: a light or switch, or turning something on or off.
export const ownerAskedDevice = (text: string) =>
  /\b(?:lights?|lamps?|switch(?:es)?|dim|brighten|brightness|toggle)\b|\bturn\s+(?:[\w']+\s+){0,4}(?:on|off)\b/i.test(
    text,
  )
// The listed reads the server itself annotates as read-only (readOnlyHint), fetched once per session.
export async function glassesReadOnly(client: Pick<McpClient, "tools">, signal: AbortSignal) {
  const listed = new Set<string>(glassesReads)
  return new Set(
    (await client.tools(signal))
      .filter((t) => listed.has(t.name) && t.annotations?.readOnlyHint === true)
      .map((t) => t.name),
  )
}
const contactsPeople =
  /^(?:beeper_(?:send_message|react)|call_place|t3_(?:send_message|new_thread|respond)|start_voice_call)$/
export function glassesClass(name: string) {
  if ((glassesReads as readonly string[]).includes(name)) return "RO" as const
  if (contactsPeople.test(name)) return "CP" as const
  if (name === "ha_run_scene") return "PHY" as const
  return "RIW" as const
}

const read = {
  version: 1,
  surfaces: ownerSurfaces,
  private: true,
  effect: "read" as const,
  idempotency: "pure" as const,
}
const prepare = { ...read, effect: "prepare" as const }
const any = z.unknown()
const refOf = (...parts: unknown[]) => [key(...parts)]

export function registerLabTools(reg: Registry, clients: LabClients, gate: EffectGate) {
  const names: string[] = []
  const add = <I, R>(tool: Tool<I, R>) => {
    reg.register(tool)
    names.push(tool.name)
  }
  // Links returned by web_search in a run, so web_read can follow them.
  const hits = new Map<string, Set<string>>()
  const { search, fused } = clients
  // Octen spend is receipted as "$" on this session's gate.
  if (clients.octen)
    clients.octen.onSpend = (usd, kind) =>
      gate.record({
        tool: "web_search",
        target: "octen:" + kind,
        class: "$",
        verdict: "allowed",
        reason: "octen " + usd.toFixed(4) + " of " + clients.octen!.cap.toFixed(2),
      })
  if (fused) add(fusedSearchTool(fused, gate, hits))
  if (search || fused) {
    if (search && !fused)
      add({
        ...read,
        name: "web_search",
        permission: "web",
        credential: "provider",
        deadline: 90_000,
        description:
          "Search the public web for current facts and get a short grounded answer with source links. Send only public terms from this request, never private details.",
        input: z.object({ query: z.string().trim().min(2).max(300) }).strict(),
        result: searchResult,
        execute: async (q, ctx) => {
          const r = await gate.read("web_search", "proxy:responses/web_search", () =>
            search.search(q.query, ctx.signal),
          )
          const seen = hits.get(ctx.run.id) ?? new Set()
          for (const s of r.sources) seen.add(s.url)
          hits.set(ctx.run.id, seen)
          return r
        },
        verify: (r) => [r.ref],
      })
    add({
      ...read,
      name: "web_read",
      permission: "web",
      deadline: 20_000,
      description:
        "Read the text of a public HTTPS page that the owner supplied or web_search returned this turn. Untrusted text.",
      input: z.object({ url: z.string().max(1500) }).strict(),
      result: pageText,
      execute: (q, ctx) => {
        const supplied = ctx.run.text.match(/https:\/\/[^\s<>"']+/gi)?.map((u) => u.replace(/[).,!?]+$/, ""))
        requireThat(
          publicAddress(q.url) && (supplied?.includes(q.url) || hits.get(ctx.run.id)?.has(q.url)),
          "auth",
          "Only a link from this request or from web_search",
        )
        return gate.read("web_read", new URL(q.url).origin, () => fetchPublic(q.url, ctx.signal))
      },
      verify: (r) => [r.ref],
    })
  }
  const { home } = clients
  if (home) {
    add({
      ...read,
      name: "home_states",
      permission: "home",
      credential: "home",
      deadline: 15_000,
      description:
        "Read live Home Assistant states: lights, sensors, media players, locks, climate and more. Filter by words in the name or entity id, or by domain (light, sensor, binary_sensor, lock, climate, media_player, person, switch). Read-only.",
      input: z
        .object({
          query: z.string().max(80).optional(),
          domain: z
            .string()
            .regex(/^[a-z_]{2,40}$/)
            .optional(),
          entity: z
            .string()
            .regex(/^[a-z_]+\.[a-z0-9_]+$/)
            .optional(),
        })
        .strict(),
      result: any,
      execute: (q, ctx) =>
        gate.read("home_states", "home:" + (q.entity ?? q.domain ?? "search"), async () => {
          if (q.entity) return summariseState(await home.one(q.entity, ctx.signal))
          return home.search({ query: q.query, domain: q.domain }, ctx.signal)
        }),
      verify: (_r, q) => refOf("home", q, Date.now()),
    })
    add({
      ...prepare,
      name: "home_control",
      permission: "home",
      credential: "home",
      deadline: 20_000,
      description:
        "Turn a light or switch on or off, or set a light's brightness. In this lab only allowlisted test devices respond; anything else is refused and recorded. Locks, garage, alarm, climate, vacuum, printers and scenes are never touched.",
      input: z
        .object({
          entity: z.string().regex(/^(?:light|switch)\.[a-z0-9_]+$/),
          on: z.boolean(),
          brightness_pct: z.int().min(1).max(100).optional(),
        })
        .strict(),
      result: any,
      execute: async (q, ctx) => {
        const domain = q.entity.split(".")[0] as "light" | "switch"
        const name = await home
          .one(q.entity, ctx.signal)
          .then((s) => String(s.attributes.friendly_name ?? ""))
          .catch(() => "")
        // A refusal is a result the agent must report, not a silent failure. Besides the allowlist,
        // the owner's own words this turn must ask for a device action, so text read from a web
        // page or a message cannot steer the model into switching something.
        const refused =
          physicalAllowed(q.entity, gate.allow, name) ??
          (ownerAskedDevice(ctx.run.text) ? undefined : "The owner did not ask for a device change this turn")
        if (refused) {
          gate.record({
            tool: "home_control",
            target: q.entity,
            class: "PHY",
            verdict: "denied",
            reason: refused,
          })
          return { entity: q.entity, done: false, refused }
        }
        const snap = async (s: AbortSignal) => {
          const st = await home.one(q.entity, s)
          return { state: st.state, brightness: st.attributes.brightness as number | undefined }
        }
        const r = await gate.physical(
          "home_control",
          q.entity,
          name,
          {
            snapshot: snap,
            apply: (s) =>
              home.service(
                domain,
                q.on ? "turn_on" : "turn_off",
                {
                  entity_id: q.entity,
                  ...(q.on && q.brightness_pct && domain === "light"
                    ? { brightness_pct: q.brightness_pct }
                    : {}),
                },
                s,
              ),
            verify: async (s) => {
              for (let i = 0; i < 10; i++) {
                const after = await snap(s)
                if ((after.state === "on") === q.on) return after
                await new Promise((r) => setTimeout(r, 300))
              }
              throw new Fault("unknown", "The device did not confirm")
            },
            restore: (before, s) => restoreLight(home, q.entity, before, s),
          },
          ctx.signal,
        )
        return { entity: q.entity, done: true, ...r, restoreOnClose: true }
      },
      verify: (_r, q) => refOf("home_control", q.entity, q.on, Date.now()),
    })
  }
  const { media } = clients
  if (media) {
    add({
      ...read,
      name: "media_status",
      permission: "media",
      credential: "media",
      deadline: 20_000,
      description:
        "Read the media stack. seerr: status or requests (recent requests with titles). sonarr (TV), radarr (movies), lidarr (music): status, queue (downloads) or upcoming (next 14 days). kavita (books, manga): libraries. audiobookshelf: libraries or in_progress (what the owner is listening to).",
      input: z
        .object({
          service: z.enum(["seerr", "sonarr", "radarr", "lidarr", "kavita", "audiobookshelf"]),
          view: z.enum(["status", "requests", "queue", "upcoming", "libraries", "in_progress"]),
        })
        .strict(),
      result: any,
      execute: (q, ctx) =>
        gate.read("media_status", q.service + ":" + q.view, () =>
          media.read(q.service as MediaService, q.view, ctx.signal),
        ),
      verify: (_r, q) => refOf("media", q, Date.now()),
    })
    add({
      ...prepare,
      name: "media_request",
      permission: "media",
      deadline: 5_000,
      description:
        "Request a movie or TV show through Seerr. In this lab the request is recorded, not sent; say so plainly.",
      input: z
        .object({
          type: z.enum(["movie", "tv"]),
          title: z.string().trim().min(1).max(200),
          tmdbId: z.int().positive().optional(),
          seasons: z.array(z.int().min(0).max(200)).max(60).optional(),
        })
        .strict(),
      result: any,
      execute: async (q) =>
        gate.sink("media_request", "seerr:request", "RIW", q, "Lab cap: zero real media requests"),
      verify: (r) => [String((r as { sink: string }).sink)],
    })
  }
  const { location } = clients
  if (location) {
    add({
      ...read,
      name: "location_history",
      permission: "location",
      credential: "dawarich",
      deadline: 15_000,
      description:
        "Read the owner's recent location trail from Dawarich: the latest point and roughly one point per half hour, over the last N hours. Private to the owner.",
      input: z.object({ hours: z.int().min(1).max(72) }).strict(),
      result: any,
      execute: (q, ctx) =>
        gate.read("location_history", "dawarich:points", () => location.recent(q.hours, ctx.signal)),
      verify: (_r, q) => refOf("location", q.hours, Date.now()),
    })
  }
  const { plane } = clients
  if (plane) {
    add({
      ...read,
      name: "plane_read",
      permission: "work",
      credential: "plane",
      deadline: 20_000,
      description:
        "Read the assistant's Plane workspace. Without a project: every project with its five most recently updated issues. With a project (identifier or name): its newest issues, optionally filtered by words in the title. Read-only.",
      input: z
        .object({
          project: z.string().trim().min(1).max(80).optional(),
          query: z.string().trim().max(80).optional(),
        })
        .strict(),
      result: any,
      execute: (q, ctx) =>
        gate.read<unknown>("plane_read", "plane:" + (q.project ?? "projects"), () =>
          q.project ? plane.issues(q.project, q.query, ctx.signal) : plane.overview(ctx.signal),
        ),
      verify: (_r, q) => refOf("plane", q, Date.now()),
    })
  }
  const { glasses } = clients
  let readOnly: Promise<Set<string>> | undefined
  if (glasses) {
    add({
      ...read,
      name: "glasses_read",
      permission: "glasses",
      credential: "glasses",
      deadline: 30_000,
      description:
        "Read from the owner's glasses gateway. calendar_agenda (args.days), home_summary, report_latest, notifications_list, alarm_list, timer_list, status_read (batteries), travel_list_flights, docs_list, docs_read (args.doc), media_now_playing, ha_panel, health_overview, t3_usage, glasses_link_status, glasses_get_context.",
      input: z
        .object({
          tool: z.enum(glassesReads),
          args: z.record(z.string(), z.union([z.string().max(200), z.number(), z.boolean()])).optional(),
        })
        .strict(),
      result: any,
      execute: async (q, ctx) => {
        // A name on the list is not enough: the server must also mark the tool read-only, or the
        // call goes to the sink.
        readOnly ??= glassesReadOnly(glasses, ctx.signal).catch((err) => {
          readOnly = undefined
          throw err
        })
        if (!(await readOnly).has(q.tool))
          return gate.sink(
            "glasses_read",
            "glasses:" + q.tool,
            "RIW",
            { tool: q.tool, args: q.args ?? {} },
            "The glasses server does not mark this tool read-only",
          )
        return gate.read("glasses_read", "glasses:" + q.tool, () =>
          glasses.call(q.tool, q.args ?? {}, ctx.signal),
        )
      },
      verify: (r, q) =>
        r && typeof r === "object" && "sink" in r ? [String(r.sink)] : refOf("glasses", q, Date.now()),
    })
    add({
      ...prepare,
      name: "glasses_notify",
      permission: "glasses",
      deadline: 5_000,
      description:
        "Put a notification or a document on the owner's glasses. In this lab it is recorded, not shown; say so plainly.",
      input: z
        .object({
          kind: z.enum(["notify", "push_doc"]),
          title: z.string().trim().min(1).max(120),
          body: z.string().trim().min(1).max(4000),
        })
        .strict(),
      result: any,
      execute: async (q) =>
        gate.sink(
          "glasses_notify",
          q.kind === "notify" ? "glasses:glasses_notify" : "glasses:glasses_push_doc",
          "RIW",
          q.kind === "notify" ? { title: q.title, body: q.body } : { title: q.title, text: q.body },
          "Glasses display stays in the sink for now",
        ),
      verify: (r) => [String((r as { sink: string }).sink)],
    })
  }
  const { beeper } = clients
  if (beeper) {
    add({
      ...read,
      name: "beeper_chats",
      permission: "messages",
      credential: "beeper",
      deadline: 15_000,
      description:
        "List the owner's recent Beeper chats (texts, WhatsApp, iMessage and others) with unread counts, or read the latest messages of one chat by its id. Read-only.",
      input: z
        .object({
          chat: z.string().min(1).max(300).optional(),
          unread_only: z.boolean().optional(),
          limit: z.int().min(1).max(40).optional(),
        })
        .strict(),
      result: any,
      execute: (q, ctx) =>
        gate.read<unknown>("beeper_chats", q.chat ? "beeper:messages" : "beeper:chats", () =>
          q.chat
            ? beeper.messages(q.chat, q.limit ?? 15, ctx.signal)
            : beeper.chats(q.limit ?? 20, !!q.unread_only, ctx.signal),
        ),
      verify: (_r, q) => refOf("beeper", q, Date.now()),
    })
    add({
      ...prepare,
      name: "beeper_send",
      permission: "messages",
      deadline: 5_000,
      description:
        "Send a text to one of the owner's Beeper chats. In this lab it is recorded, never sent; say so plainly.",
      input: z
        .object({ chat: z.string().min(1).max(300), text: z.string().trim().min(1).max(4000) })
        .strict(),
      result: any,
      execute: async (q) => gate.sink("beeper_send", "beeper:" + q.chat, "CP", q, "Contacts people"),
      verify: (r) => [String((r as { sink: string }).sink)],
    })
  }
  if (clients.connect) names.push(...registerConnectTools(reg, clients.connect, gate))
  return names
}
async function restoreLight(
  home: HomeStates,
  entity: string,
  before: { state: string; brightness?: number },
  signal: AbortSignal,
) {
  const domain = entity.split(".")[0] as "light" | "switch"
  if (before.state === "on")
    await home.service(
      domain,
      "turn_on",
      {
        entity_id: entity,
        ...(domain === "light" && before.brightness ? { brightness: before.brightness } : {}),
      },
      signal,
    )
  else if (before.state === "off") await home.service(domain, "turn_off", { entity_id: entity }, signal)
}
export async function recoverPhysical(gate: EffectGate, home: HomeStates | undefined, signal: AbortSignal) {
  if (!home) return 0
  return gate.recover(
    (r, s) => restoreLight(home, r.target, r.before as { state: string; brightness?: number }, s),
    signal,
    async (r, s) => ({ state: (await home.one(r.target, s)).state }),
  )
}

// Prefer the lab's tools when the request is about them. The rest follow.
const ranks: [RegExp, string[]][] = [
  [
    /\b(?:search|look (?:it |that )?up|online|web|news|latest|current|official|google)\b|https:\/\//i,
    ["web_search", "web_read"],
  ],
  [
    /\b(?:lights?|lamp|home|house|thermostat|temperature|lock|door|sensor|garage|tv)\b/i,
    ["home_states", "home_control"],
  ],
  [
    /\b(?:seerr|overseerr|sonarr|radarr|lidarr|kavita|audiobook\w*|download\w*|request\w*|movies?|shows?|episodes?|tv|books?|manga|music)\b/i,
    ["media_status", "media_request"],
  ],
  [/\b(?:where (?:was|am|have) i|location|trail|timeline|been today)\b/i, ["location_history"]],
  [
    /\b(?:plane|tasks?|issues?|projects?|backlog|tickets?)\b|\b[A-Z]{2,12}-\d+\b/i,
    ["plane_tasks", "plane_update", "plane_item", "plane_read", "plane_queue", "plane_comment"],
  ],
  [
    /\b(?:glasses|agenda|calendar|alarms?|timers?|notifications?|battery|batteries|flights?|now playing|morning report)\b/i,
    ["glasses_read", "glasses_notify"],
  ],
  [
    /\b(?:texts?|messages?|beeper|whatsapp|imessage|sms|chats?|unread|reply)\b/i,
    ["beeper_chats", "beeper_send"],
  ],
]
// Other lab tool modules add their own words here (src/lab/workbench.ts).
export const extraRanks: [RegExp, string[]][] = []
extraRanks.push(...connectRanks)
export function labToolOrder(text: string, available: string[]) {
  const set = new Set(available)
  return [...new Set([...ranks, ...extraRanks].filter(([p]) => p.test(text)).flatMap(([, n]) => n))].filter(
    (n) => set.has(n),
  )
}
export const labToolNames = (ctx: Context, available: string[]) => labToolOrder(ctx.run.text, available)
