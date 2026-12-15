import { z } from "zod"
import { excerpt, Fault, parallel, redact, requireThat } from "../core/util.ts"
import type { Http } from "./http.ts"

// Read-only clients for self-hosted services. Each returns a small,
// summarised shape for the agent; no client here writes. Writes in the lab go
// through the effect gate's sink instead.
const loose = z.record(z.string(), z.unknown())
const str = (v: unknown, n = 200) => (typeof v === "string" ? excerpt(v, n) : undefined)
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined)

// Home Assistant states. Location coordinates are dropped from attributes.
const haState = z.object({
  entity_id: z.string(),
  state: z.string(),
  last_changed: z.string().optional(),
  last_updated: z.string().optional(),
  attributes: loose.default({}),
})
export type HaState = z.infer<typeof haState>
const keep = [
  "friendly_name",
  "unit_of_measurement",
  "device_class",
  "brightness",
  "color_temp_kelvin",
  "temperature",
  "current_temperature",
  "hvac_action",
  "media_title",
  "media_artist",
  "source",
  "volume_level",
  "battery_level",
  "next_alarm",
]
export function summariseState(s: HaState) {
  const a: Record<string, unknown> = {}
  for (const k of keep) if (s.attributes[k] !== undefined && s.attributes[k] !== null) a[k] = s.attributes[k]
  return { entity: s.entity_id, state: s.state, changed: s.last_changed, ...a }
}
export class HomeStates {
  api: Http
  constructor(api: Http) {
    this.api = api
  }
  async all(signal: AbortSignal) {
    return this.api.json("api/states", { signal }, z.array(haState).max(20_000))
  }
  async one(entity: string, signal: AbortSignal) {
    requireThat(/^[a-z_]+\.[a-z0-9_]+$/.test(entity), "bad-input")
    const s = await this.api.json("api/states/" + entity, { signal }, haState)
    requireThat(s.entity_id === entity, "conflict")
    return s
  }
  async search(q: { query?: string; domain?: string; limit?: number }, signal: AbortSignal) {
    const words = (q.query ?? "").toLowerCase().split(/\s+/).filter(Boolean)
    const rows = (await this.all(signal)).filter((s) => {
      if (q.domain && !s.entity_id.startsWith(q.domain + ".")) return false
      const hay = (s.entity_id + " " + String(s.attributes.friendly_name ?? "")).toLowerCase()
      return words.every((w) => hay.includes(w))
    })
    return {
      total: rows.length,
      items: rows.slice(0, q.limit ?? 40).map(summariseState),
    }
  }
  // Only the effect gate calls this, for an allowlisted light or switch.
  async service(
    domain: "light" | "switch",
    action: "turn_on" | "turn_off",
    body: object,
    signal: AbortSignal,
  ) {
    const r = await this.api.request("api/services/" + domain + "/" + action, { signal, body })
    await r.body?.cancel()
  }
}

// Seerr, the arrs, Kavita and Audiobookshelf.
export type MediaService = "seerr" | "sonarr" | "radarr" | "lidarr" | "kavita" | "audiobookshelf"
export type MediaView = "status" | "queue" | "upcoming" | "requests" | "in_progress" | "libraries"
export type MediaApis = Partial<Record<MediaService, Http>>
const page = z.object({ records: z.array(loose).max(500), totalRecords: z.int().optional() }).passthrough()
export class MediaStatus {
  apis: MediaApis
  kavitaToken?: { value: string; until: number }
  kavitaKey?: (signal: AbortSignal) => Promise<string>
  now: () => number
  constructor(apis: MediaApis, kavitaKey?: MediaStatus["kavitaKey"], now: () => number = Date.now) {
    this.apis = apis
    this.kavitaKey = kavitaKey
    this.now = now
  }
  private api(s: MediaService) {
    const a = this.apis[s]
    requireThat(a, "missing-capability", s + " is not connected")
    return a
  }
  private async kavita(path: string, signal: AbortSignal) {
    const api = this.api("kavita")
    if (!this.kavitaToken || this.kavitaToken.until < this.now()) {
      requireThat(this.kavitaKey, "missing-capability")
      const key = await this.kavitaKey(signal)
      const login = await api.json(
        "Plugin/authenticate?" + new URLSearchParams({ apiKey: key, pluginName: "attache-lab" }),
        { signal, method: "POST" },
        z.object({ token: z.string().min(10) }).passthrough(),
      )
      this.kavitaToken = { value: login.token, until: this.now() + 30 * 60_000 }
    }
    return api.json(
      path,
      { signal, headers: { Authorization: "Bearer " + this.kavitaToken.value } },
      z.unknown(),
    )
  }
  async read(service: MediaService, view: MediaView, signal: AbortSignal): Promise<unknown> {
    if (service === "seerr") return this.seerr(view, signal)
    if (service === "kavita") return this.kavitaView(view, signal)
    if (service === "audiobookshelf") return this.abs(view, signal)
    return this.arr(service, view, signal)
  }
  private async seerr(view: MediaView, signal: AbortSignal) {
    const api = this.api("seerr")
    if (view === "status") {
      const [status, count] = await Promise.all([
        api.json("status", { signal }, loose),
        api.json("request/count", { signal }, loose),
      ])
      return { version: status.version, updateAvailable: status.updateAvailable, requests: count }
    }
    requireThat(view === "requests", "bad-input", "Seerr offers status or requests")
    const list = await api.json(
      "request?" + new URLSearchParams({ take: "12", sort: "added" }),
      { signal },
      z.object({ results: z.array(loose).max(100) }).passthrough(),
    )
    const statusName: Record<number, string> = {
      1: "pending",
      2: "approved",
      3: "declined",
      4: "failed",
      5: "completed",
    }
    const mediaName: Record<number, string> = {
      1: "unknown",
      2: "pending",
      3: "processing",
      4: "partially available",
      5: "available",
      6: "blocklisted",
      7: "deleted",
    }
    return parallel(list.results, 4, async (r) => {
      const media = (r.media ?? {}) as Record<string, unknown>
      const type = r.type === "tv" ? "tv" : "movie"
      const title = await api
        .json(type + "/" + Number(media.tmdbId), { signal }, loose)
        .then((d) => str(d.title ?? d.name))
        .catch(() => undefined)
      return {
        id: r.id,
        type,
        title: title ?? "tmdb " + media.tmdbId,
        request: statusName[Number(r.status)] ?? r.status,
        media: mediaName[Number(media.status)] ?? media.status,
        seasons: Array.isArray(r.seasons) ? r.seasons.length : undefined,
        added: r.createdAt,
      }
    })
  }
  private async arr(service: "sonarr" | "radarr" | "lidarr", view: MediaView, signal: AbortSignal) {
    const api = this.api(service)
    if (view === "status") {
      const [status, health] = await Promise.all([
        api.json("system/status", { signal }, loose),
        api.json("health", { signal }, z.array(loose).max(200)),
      ])
      return {
        version: status.version,
        health: health.map((h) => ({ type: h.type, source: h.source, message: str(h.message, 240) })),
      }
    }
    if (view === "queue") {
      const q = await api.json("queue?" + new URLSearchParams({ pageSize: "25" }), { signal }, page)
      return {
        total: q.totalRecords ?? q.records.length,
        items: q.records.map((r) => ({
          title: str(r.title, 160),
          status: r.status,
          state: r.trackedDownloadState,
          left: num(r.sizeleft),
          size: num(r.size),
          eta: r.timeleft ?? r.estimatedCompletionTime,
          problem: str(r.errorMessage, 160) ?? undefined,
        })),
      }
    }
    requireThat(view === "upcoming", "bad-input", service + " offers status, queue or upcoming")
    const start = new Date(this.now()).toISOString()
    const end = new Date(this.now() + 14 * 86_400_000).toISOString()
    const rows = await api.json(
      "calendar?" +
        new URLSearchParams({ start, end, ...(service === "sonarr" ? { includeSeries: "true" } : {}) }),
      { signal },
      z.array(loose).max(500),
    )
    return rows.slice(0, 40).map((r) => {
      const series = (r.series ?? r.artist ?? {}) as Record<string, unknown>
      return {
        title: str(series.title ?? series.artistName, 120) ?? str(r.title, 120),
        episode: service === "sonarr" ? str(r.title, 120) : undefined,
        season: num(r.seasonNumber),
        number: num(r.episodeNumber),
        at: r.airDateUtc ?? r.digitalRelease ?? r.physicalRelease ?? r.inCinemas ?? r.releaseDate,
        hasFile: r.hasFile,
      }
    })
  }
  private async kavitaView(view: MediaView, signal: AbortSignal) {
    if (view === "status" || view === "libraries") {
      const libs = z.array(loose).parse(await this.kavita("Library/libraries", signal))
      return libs.map((l) => ({ name: l.name, type: l.type, lastScanned: l.lastScanned }))
    }
    throw new Fault("bad-input", "Kavita offers status or libraries")
  }
  private async abs(view: MediaView, signal: AbortSignal) {
    const api = this.api("audiobookshelf")
    if (view === "in_progress") {
      const r = await api.json(
        "me/items-in-progress",
        { signal },
        z.object({ libraryItems: z.array(loose).max(500) }).passthrough(),
      )
      return r.libraryItems.slice(0, 25).map((i) => {
        const meta = ((i.media as Record<string, unknown> | undefined)?.metadata ?? {}) as Record<
          string,
          unknown
        >
        return { title: str(meta.title, 160), author: str(meta.authorName, 120), type: i.mediaType }
      })
    }
    const r = await api.json("libraries", { signal }, z.object({ libraries: z.array(loose) }).passthrough())
    return r.libraries.map((l) => ({ name: l.name, mediaType: l.mediaType, lastScan: l.lastScan }))
  }
}

// Dawarich location points. The newest first.
const point = z
  .object({
    id: z.number(),
    timestamp: z.number(),
    lonlat: z.string().nullish(),
    latitude: z.union([z.string(), z.number()]).nullish(),
    longitude: z.union([z.string(), z.number()]).nullish(),
    accuracy: z.number().nullish(),
    battery: z.number().nullish(),
    city: z.string().nullish(),
    country_name: z.string().nullish(),
  })
  .passthrough()
export function position(p: z.infer<typeof point>) {
  const m = /POINT\s*\(\s*(-?[\d.]+)\s+(-?[\d.]+)\s*\)/i.exec(p.lonlat ?? "")
  const lon = m ? Number(m[1]) : Number(p.longitude),
    lat = m ? Number(m[2]) : Number(p.latitude)
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return undefined
  return { lat: Math.round(lat * 1e4) / 1e4, lon: Math.round(lon * 1e4) / 1e4 }
}
export class Dawarich {
  api: Http
  now: () => number
  constructor(api: Http, now: () => number = Date.now) {
    this.api = api
    this.now = now
  }
  async recent(hours: number, signal: AbortSignal) {
    const end = this.now(),
      start = end - hours * 3_600_000
    const rows = await this.api.json(
      "points?" +
        new URLSearchParams({
          start_at: new Date(start).toISOString(),
          end_at: new Date(end).toISOString(),
          per_page: "500",
          order: "desc",
        }),
      { signal },
      z.array(point).max(1000),
    )
    const pts = rows
      .map((p) => ({
        at: new Date(p.timestamp * 1000).toISOString(),
        ...position(p),
        acc: p.accuracy ?? undefined,
        battery: p.battery ?? undefined,
        city: p.city ?? undefined,
      }))
      .filter((p) => "lat" in p && p.lat !== undefined)
    // A sparse trail: the newest point and roughly one per 30 minutes.
    const trail: typeof pts = []
    for (const p of pts)
      if (!trail.length || Date.parse(trail.at(-1)!.at) - Date.parse(p.at) >= 30 * 60_000) trail.push(p)
    return { count: rows.length, latest: pts[0], trail: trail.slice(0, 48) }
  }
}

// Plane, with the assistant's Plane key. Reads only.
const paged = z.object({ results: z.array(loose).max(1000) }).passthrough()
export class PlaneReads {
  api: Http
  workspace: () => Promise<string>
  constructor(api: Http, workspace: () => Promise<string>) {
    this.api = api
    this.workspace = workspace
  }
  private async base() {
    const slug = await this.workspace()
    requireThat(/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(slug), "bad-input")
    return "workspaces/" + slug + "/"
  }
  async projects(signal: AbortSignal) {
    const r = await this.api.json((await this.base()) + "projects/", { signal }, paged)
    return r.results.map((p) => ({
      id: p.id as string,
      identifier: p.identifier as string,
      name: str(p.name, 120),
    }))
  }
  // The newest issues of one project, optionally filtered by title words.
  async issues(project: string, query: string | undefined, signal: AbortSignal, limit = 30) {
    const all = await this.projects(signal)
    const p = all.find(
      (x) =>
        x.id === project ||
        x.identifier?.toLowerCase() === project.toLowerCase() ||
        x.name?.toLowerCase() === project.toLowerCase(),
    )
    requireThat(p, "missing-capability", "No such Plane project")
    return this.projectIssues(p, query, signal, limit)
  }
  private async projectIssues(
    p: { id: string; identifier: string },
    query: string | undefined,
    signal: AbortSignal,
    limit: number,
  ) {
    const base = (await this.base()) + "projects/" + p.id + "/"
    const [states, items] = await Promise.all([
      this.api.json(base + "states/", { signal }, paged),
      this.api.json(
        base + "issues/?" + new URLSearchParams({ per_page: "100", order_by: "-updated_at" }),
        { signal },
        paged,
      ),
    ])
    const stateName = new Map(
      states.results.map((s) => [s.id as string, { name: s.name as string, group: s.group as string }]),
    )
    const words = (query ?? "").toLowerCase().split(/\s+/).filter(Boolean)
    const rows = items.results
      .map((i) => ({
        key: p.identifier + "-" + i.sequence_id,
        title: str(i.name, 200) ?? "",
        state: stateName.get(i.state as string)?.name,
        group: stateName.get(i.state as string)?.group,
        priority: i.priority,
        updated: String(i.updated_at ?? ""),
      }))
      .filter((r) => words.every((w) => r.title.toLowerCase().includes(w)))
      .sort((a, b) => b.updated.localeCompare(a.updated))
    return { project: p.identifier, total: rows.length, items: rows.slice(0, limit) }
  }
  // Every project with its few most recently updated issues.
  async overview(signal: AbortSignal) {
    const all = await this.projects(signal)
    return parallel(all, 4, async (p) => {
      // The assistant's key may not be a member of every project.
      const recent = await this.projectIssues(p, undefined, signal, 5).then(
        (r) => r.items,
        () => undefined,
      )
      return { ...p, ...(recent ? { recent } : { readable: false }) }
    })
  }
}

// Beeper Desktop API. Reads only; sends go to the lab sink.
export class BeeperReads {
  api: Http
  constructor(api: Http) {
    this.api = api
  }
  async accounts(signal: AbortSignal) {
    const r = await this.api.json(
      "accounts",
      { signal },
      z.union([z.array(loose), z.object({ items: z.array(loose) }).passthrough()]),
    )
    const rows = Array.isArray(r) ? r : r.items
    return rows.map((a) => ({
      network: a.network ?? (a.user as Record<string, unknown> | undefined)?.network,
      id: a.accountID,
    }))
  }
  async chats(limit: number, unreadOnly: boolean, signal: AbortSignal) {
    const r = await this.api.json(
      "chats?" + new URLSearchParams({ limit: String(Math.min(50, Math.max(1, limit))) }),
      { signal },
      z.object({ items: z.array(loose).max(200), hasMore: z.boolean().optional() }).passthrough(),
    )
    return r.items
      .filter((c) => !c.isArchived && (!unreadOnly || Number(c.unreadCount) > 0))
      .map((c) => ({
        id: c.id as string,
        title: str(c.title, 120),
        network: c.network,
        type: c.type,
        unread: num(c.unreadCount),
        last: c.lastActivity,
        muted: c.isMuted || undefined,
      }))
  }
  // Message text reaches the model and the lab logs, so credentials and one-time codes people
  // send by text are removed first.
  async messages(chat: string, limit: number, signal: AbortSignal) {
    requireThat(chat.length > 0 && chat.length < 300 && ![".", ".."].includes(chat), "bad-input")
    const r = await this.api.json(
      "chats/" + encodeURIComponent(chat) + "/messages",
      { signal },
      z.object({ items: z.array(loose).max(500) }).passthrough(),
    )
    return r.items.slice(0, Math.min(40, limit)).map((m) => ({
      at: m.timestamp,
      from: m.isSender ? "owner" : (str(m.senderName, 80) ?? "them"),
      text: typeof m.text === "string" ? str(privateText(m.text), 600) : undefined,
      type: m.type,
    }))
  }
}
const ONE_TIME_CODE =
  /\b((?:code|otp|passcode|pin|verification|verify|2fa|one[- ]time)\b[^\d\n]{0,30})\d(?:[\d -]{2,8}\d)\b|\b\d{4,8}\b(?=[^\n]{0,30}\b(?:is your|code|otp|passcode|verification)\b)/gi
export function privateText(text: string) {
  return redact(text).replace(ONE_TIME_CODE, (_m, label?: string) => (label ?? "") + "[code removed]")
}
