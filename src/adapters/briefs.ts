import { z } from "zod"
import { readProjection } from "./lenses.ts"
import { wellness, wellnessID } from "./wellness.ts"
import type { PersonalRecords } from "./personal.ts"
import {
  bounded,
  dateAt,
  day,
  hour,
  instant,
  iso,
  key,
  offsetDate,
  parallel,
  requireThat,
  safeURL,
  sensitive,
  zoned,
} from "../core/util.ts"
import type { ReportPorts, Coverage } from "../reports/output.ts"
import { reportLink, type Section, type Feed, type Story } from "../reports/compiler.ts"
import type { Contact } from "../reports/contacts.ts"
import type { Composio } from "./communication.ts"
import type { MemoryStore } from "./memory-store.ts"
import type { Monitor } from "../ops/monitor.ts"
import type { Fetcher } from "./http.ts"

const date = z.string().regex(/^\d{4}-\d\d-\d\d$/)
const text = z
  .string()
  .trim()
  .min(1)
  .max(800)
  .refine((x) => !sensitive(x))
const ts = z.string().refine((x) => Number.isFinite(Date.parse(x)) && /(?:Z|[+-]\d\d:\d\d)$/.test(x))
const link = z
  .string()
  .max(1536)
  .refine((x) => safeURL(x) && !!reportLink(x))
  .transform((x) => reportLink(x)!)
const snapshot = z.object({
  channel: text,
  external_id: text,
  version: z.int().positive(),
  ingested_at: ts,
  fields: z.object({
    source_name: text,
    status: z.string(),
    report_date: date,
    collected_at: ts,
    normalized: z.unknown(),
  }),
})
type Snapshot = z.infer<typeof snapshot>
const weather = z.object({
  current: z.object({ temperature_c: z.number(), summary: text }),
  daily: z.array(z.object({ date, high_c: z.number(), low_c: z.number(), summary: text.optional() })),
})
const story = z.object({
  title: text,
  url: link,
  summary: text.optional(),
  published_at: ts,
  desk: z.enum(["national", "world", "stack", "local", "hobby"]),
  contributors: z.int().positive().optional(),
  impact: text.optional(),
  daily_ground: z.boolean().optional(),
  feed_characters: z.int().nonnegative().optional(),
})
const listing = z.object({
  title: text,
  occurrence_start: ts,
  occurrence_end: ts.optional(),
  doors_at: ts.optional(),
  liked_set: z
    .object({ name: text.max(100), at: ts, interest_verified: z.literal(true), confirmed: z.literal(true) })
    .optional(),
  cancelled: z.boolean().optional(),
  sold_out: z.boolean().optional(),
  status: z
    .enum(["scheduled", "confirmed", "available", "cancelled", "canceled", "postponed", "sold_out"])
    .optional(),
  venue: text,
  canonical_url: link,
  price: text,
  fit: text,
  city: text,
  radar_checked_at: ts.optional(),
  liked_artist: z.boolean().optional(),
  already_planned: z.boolean().optional(),
})
const headline = z.object({ summary: text, subject: text, source_id: text, changed_at: ts })
export const contextSource = z
  .object({
    id: z
      .string()
      .regex(/^[A-Za-z][\w.-]{0,99}$/)
      .refine((x) => !Object.hasOwn(Object.prototype, x)),
    label: text,
    channel: z.enum([
      "morning.weather",
      "morning.events",
      "morning.news",
      "morning.activity",
      "morning.media",
      "morning.tasks",
      "morning.email",
      "morning.health",
    ]),
    name: z.string().regex(/^[a-z][a-z0-9_]+$/),
    kind: z.enum(["weather", "events", "news", "headline", "ask", "promise", "made", "video", "health"]),
    maxAge: z
      .int()
      .positive()
      .max(7 * day),
  })
  .strict()
type Source = z.infer<typeof contextSource>
const section: Record<Source["kind"], Section> = {
  weather: "today",
  events: "events",
  news: "news",
  headline: "headline",
  ask: "loose-ends",
  promise: "loose-ends",
  made: "made",
  video: "odds",
  health: "today",
}
const sources: Source[] = [
  {
    id: "weather",
    label: "Weather",
    channel: "morning.weather",
    name: "weather",
    kind: "weather",
    maxAge: 3 * hour,
  },
  { id: "news", label: "News", channel: "morning.news", name: "news_xml", kind: "news", maxAge: 6 * hour },
  {
    id: "events",
    label: "Local events",
    channel: "morning.events",
    name: "event_discovery",
    kind: "events",
    maxAge: 7 * day,
  },
  {
    id: "chat",
    label: "Small chats",
    channel: "morning.activity",
    name: "message_history_activity",
    kind: "ask",
    maxAge: day,
  },
  { id: "mail", label: "Mail", channel: "morning.email", name: "email", kind: "ask", maxAge: hour },
  { id: "wave", label: "Wave", channel: "morning.activity", name: "wave_25h", kind: "promise", maxAge: day },
  {
    id: "made",
    label: "Deliverables",
    channel: "morning.activity",
    name: "background_work_results",
    kind: "made",
    maxAge: day,
  },
  {
    id: "videos",
    label: "Watch Later",
    channel: "morning.media",
    name: "youtube_watchlist",
    kind: "video",
    maxAge: day,
  },
]
type Part = { feed: Feed; stories: Story[] }
const deg = (c: number) => Math.round(c * 1.8 + 32) + "°F"
const evidence = z.object({
  ref: text,
  summary: text,
  observed: ts,
  identity_verified: z.boolean().optional(),
  resolved: z.boolean().optional(),
  group_size: z.int().positive().optional(),
  attributed: z.boolean().optional(),
  url: link.optional(),
  live_delivery: z.boolean().optional(),
})
const health = z.object({
  summary: text,
  sleep_at: ts,
  readiness_at: ts,
  latest_weight_at: ts,
  trend_days: z.literal(7),
})
const resolvedContact = z.object({
  id: text,
  label: text,
  circle: text,
  tier: z.enum(["family", "close", "community", "unknown"]),
  resolved: z.boolean(),
  checked: z.int().positive(),
  draft: text.max(280),
  reason: text.max(240),
  ref: text,
  work: z.boolean(),
  dating: z.boolean(),
  hold: z.boolean(),
  conflict: z.boolean(),
  space: z.boolean(),
  knownSilence: z.boolean(),
  strongerEvidence: z.boolean().optional(),
  feedback: z.number().min(0).max(2).optional(),
  exchanges: z
    .array(
      z.object({
        at: z.int().positive(),
        direction: z.enum(["sent", "received", "together"]),
        groupSize: z.int().positive(),
        blast: z.boolean().optional(),
        reply: z.boolean().optional(),
        ref: text,
      }),
    )
    .max(10000),
})
// A verified people lens can supply projected exchanges and a private draft.
// This reader never relaxes the independent relationship hold in the profile.
export function readContacts(
  memory: MemoryStore,
  lens: string,
  allow: boolean,
): NonNullable<BriefSources["contacts"]> {
  return async (q, s) => {
    requireThat(allow, "auth")
    const res = await readProjection(memory, lens, "contact", s)
    requireThat(res.length > 0 && res.every((r) => r.available <= q.through), "partial")
    const pool = res.map((r) => resolvedContact.parse(r.value))
    requireThat(
      pool.every(
        (c) =>
          c.checked <= q.through &&
          q.through - c.checked <= 48 * hour &&
          c.exchanges.every((e) => e.at <= c.checked) &&
          new Set(c.exchanges.map((e) => e.ref)).size === c.exchanges.length,
      ),
      "partial",
    )
    requireThat(new Set(pool.map((c) => c.id)).size === pool.length, "partial")
    return { contacts: pool, holdsReconciled: true }
  }
}
function materialize(
  row: Snapshot,
  source: Source,
  q: Coverage,
  zone: string,
  counts = { retired: 0 },
): Story[] {
  const f = row.fields,
    known = Date.parse(row.ingested_at),
    observed = Date.parse(f.collected_at)
  requireThat(
    row.channel === source.channel &&
      f.source_name === source.name &&
      observed <= known &&
      known <= q.through &&
      f.report_date <= q.date &&
      f.status === "ok" &&
      q.through - observed <= source.maxAge,
    "partial",
  )
  const sectionName = section[source.kind],
    base = { source: source.id, section: sectionName, known, observed, rev: row.version, priority: 60 }
  const identify = (id: string) => ({ ref: key(row.external_id, id), subject: id })
  const data = f.normalized
  if (source.kind === "weather") {
    const { daily, current } = weather.parse(data),
      day = daily.find((d) => d.date === q.date)
    requireThat(day && day.high_c >= day.low_c && f.report_date === q.date, "partial")
    const card =
      current.summary +
      ". " +
      deg(current.temperature_c) +
      " now, a high of " +
      deg(day.high_c) +
      " and a low of " +
      deg(day.low_c) +
      "."
    return [{ ...base, ...identify("weather-" + q.date), kind: "weather", card, facts: { card } }]
  }
  if (source.kind === "health") {
    const a = health.parse(data)
    return [
      {
        ...base,
        ...identify("health-" + q.date),
        card: a.summary,
        facts: { summary: a.summary },
        kind: "health",
        health: {
          sleepAt: Date.parse(a.sleep_at),
          readinessAt: Date.parse(a.readiness_at),
          latestWeight: Date.parse(a.latest_weight_at),
          trendDays: a.trend_days,
        },
      },
    ]
  }
  if (source.kind === "headline") {
    const a = headline.parse(data)
    return [
      {
        ...base,
        ...identify(a.subject),
        ref: a.source_id,
        card: a.summary,
        observed: Date.parse(a.changed_at),
        facts: { summary: a.summary },
      },
    ]
  }
  const rows = z
    .array(z.unknown())
    .max(500)
    .parse(
      Array.isArray(data)
        ? data
        : z
            .union([
              z.object({ items: z.array(z.unknown()) }).transform((x) => x.items),
              z.object({ messages: z.array(z.unknown()) }).transform((x) => x.messages),
            ])
            .parse(data),
    )
  requireThat(rows.length, "partial")
  const items: Story[] = []
  for (const item of rows) {
    if (source.kind === "events") {
      const parsed = listing.safeParse(item)
      if (!parsed.success) continue
      const a = parsed.data,
        at = Date.parse(a.occurrence_start),
        end = a.occurrence_end ? Date.parse(a.occurrence_end) : undefined
      const doors = a.doors_at ? Date.parse(a.doors_at) : undefined
      const likedSet = a.liked_set ? { name: a.liked_set.name, at: Date.parse(a.liked_set.at) } : undefined
      if (
        (end !== undefined && end <= at) ||
        (doors !== undefined && (doors > at || at - doors > 6 * hour)) ||
        (likedSet && (!end || likedSet.at < at || likedSet.at >= end))
      )
        continue
      if (
        a.cancelled ||
        a.sold_out ||
        (a.status && !["scheduled", "confirmed", "available"].includes(a.status))
      ) {
        counts.retired++
        continue
      }
      const when = new Intl.DateTimeFormat("en-US", {
        timeZone: zone,
        weekday: "short",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      }).format(at)
      const short = a.title + " · " + when + " · " + a.venue + " · " + a.price
      const radar = a.radar_checked_at
        ? Date.parse(a.radar_checked_at)
        : source.name === "instagram_venue_radar"
          ? observed
          : undefined
      if (radar === undefined || radar > known) continue
      items.push({
        ...base,
        ...identify(a.canonical_url),
        facts: { at, price: a.price, venue: a.venue },
        short,
        card: short + ". " + a.fit,
        links: [a.canonical_url],
        kind: a.liked_artist ? "artist" : "event",
        existingPlan: a.already_planned,
        event: {
          at,
          end,
          doors,
          likedSet,
          title: a.title,
          venue: a.venue,
          price: a.price,
          fit: a.fit,
          checked: observed,
          radar,
          city: a.city,
        },
      })
    } else if (source.kind === "news") {
      const parsed = story.safeParse(item)
      if (!parsed.success) continue
      const a = parsed.data
      if (Date.parse(a.published_at) > observed) continue
      const title = a.summary ?? a.title,
        card = a.impact && !title.includes(a.impact) ? title + " " + a.impact : title
      items.push({
        ...base,
        ...identify(a.url),
        observed: Date.parse(a.published_at),
        facts: { title: a.title, card },
        short: a.title,
        card,
        links: [a.url],
        kind: a.daily_ground ? "ground" : undefined,
        news: {
          desk: a.desk,
          verified: observed,
          impact: a.impact,
          contributors: a.contributors,
          thinWeekend:
            a.daily_ground && zoned(q.through, zone).dayOfWeek > 5 && (a.feed_characters ?? Infinity) < 5000,
        },
      })
    } else {
      const parsed = evidence.safeParse(item)
      if (!parsed.success) continue
      const a = parsed.data
      if (Date.parse(a.observed) > observed) continue
      if (source.kind === "promise" && !a.attributed) continue
      if (["video", "made"].includes(source.kind) && !a.url) continue
      if (source.kind === "made" && a.live_delivery !== false) continue
      items.push({
        ...base,
        ...identify(a.ref),
        observed: Date.parse(a.observed),
        facts: { summary: a.summary },
        card: a.summary,
        identityVerified: a.identity_verified,
        groupSize: a.group_size,
        resolved: a.resolved,
        links: a.url ? [a.url] : [],
        liveDelivery: a.live_delivery,
        kind: source.kind === "made" ? undefined : source.kind,
      })
    }
  }
  requireThat(items.length || counts.retired === rows.length, "partial")
  return items
}
export class BriefSources {
  memory: MemoryStore
  accounts: Composio
  zone: string
  monitor?: Monitor
  inputs: Source[]
  health?: PersonalRecords
  wave?: (q: Coverage, signal: AbortSignal) => Promise<Part>
  contacts?: (q: Coverage, s: AbortSignal) => Promise<{ contacts: Contact[]; holdsReconciled: boolean }>
  constructor(
    memory: MemoryStore,
    accounts: Composio,
    zone: string,
    options: {
      wave?: BriefSources["wave"]
      health?: PersonalRecords
      monitor?: Monitor
      inputs?: Source[]
      contacts?: BriefSources["contacts"]
    } = {},
  ) {
    this.wave = options.wave
    this.health = options.health
    this.memory = memory
    this.accounts = accounts
    this.zone = zone
    this.monitor = options.monitor
    this.contacts = options.contacts
    this.inputs = (options.inputs ?? sources.filter((i) => !this.wave || i.id !== "wave")).map((i) =>
      contextSource.parse(i),
    )
    requireThat(
      new Set(this.inputs.map((i) => i.id)).size === this.inputs.length &&
        !this.inputs.some(
          (i) =>
            ["calendar", "contacts", wellnessID].includes(i.id) ||
            (this.health && i.kind === "health") ||
            (this.wave && i.id === "wave"),
        ),
    )
  }
  async read(source: Source, q: Coverage, signal: AbortSignal): Promise<Part> {
    requireThat(date.safeParse(q.date).success && Number.isFinite(q.from) && q.from <= q.through, "bad-input")
    source = contextSource.parse(source)
    const incremental = ["ask", "promise", "made"].includes(source.kind)
    const boundary = q.windows[source.id]?.through ?? q.uncovered?.[source.id] ?? q.from
    const horizon = source.kind === "events" ? source.maxAge : source.kind === "news" ? 48 * hour : day
    const through = iso(q.through),
      from = iso(Math.min(q.through - horizon, incremental ? boundary : q.through - horizon))
    // Select just the normalized fields. No envelopes, raw payloads or connection data.
    const query = `SELECT channel, external_id, version, ingested_at,
      jsonb_build_object('source_name',fields->'source_name','status',fields->'status','report_date',fields->'report_date',
        'collected_at',fields->'collected_at','normalized',fields->'normalized') AS fields
      FROM api.message_versions AS v WHERE channel='${source.channel}' AND fields->>'source_name'='${source.name}'
      AND ingested_at<='${through}' AND (happened_at>'${from}' OR ingested_at>'${from}')
      AND NOT EXISTS (SELECT 1 FROM api.message_versions AS m WHERE m.channel=v.channel
        AND m.external_id=v.external_id AND m.version>v.version AND m.ingested_at<='${through}')
      AND fields->>'report_date'<='${q.date}'
      ORDER BY fields->>'report_date' DESC, ingested_at DESC, version DESC, external_id DESC LIMIT 32`
    const records: Snapshot[] = []
    for (let page = 0; page < (incremental ? 4 : 1); page++) {
      const statement = query + " OFFSET " + 32 * page
      const response = await this.memory.reader.json(
        "v1/sql",
        { signal, body: { statement, row_cap: 32 } },
        z.object({ rows: z.array(snapshot).max(32), truncated: z.literal(false).optional() }),
      )
      records.push(...response.rows)
      if (response.rows.length < 32) break
    }
    const latest = new Map<string, Snapshot>()
    for (const row of records) {
      if (Date.parse(row.ingested_at) > q.through) continue
      const old = latest.get(row.external_id)
      if (!old || old.version < row.version) latest.set(row.external_id, row)
    }
    const all = [...latest.values()]
      .filter((r) => r.fields.report_date <= q.date)
      .sort(
        (a, b) =>
          b.fields.report_date.localeCompare(a.fields.report_date) ||
          Date.parse(b.ingested_at) - Date.parse(a.ingested_at),
      )
    requireThat(all.length > 0, "unavailable")
    const current = all[0],
      feed: Feed = {
        id: source.id,
        label: source.label,
        section: section[source.kind],
        checked: q.through,
        asOf: Date.parse(current.fields.collected_at),
        maxAge: source.maxAge,
        state: "fresh",
        cursor: key(current.external_id, current.version),
      }
    const counts = { retired: 0 }
    const stories = materialize(current, source, q, this.zone, counts)
    if (!stories.length && counts.retired) {
      feed.state = "empty"
      feed.canary = true
      feed.reason = "All current listings were withdrawn or sold out"
    }
    const normalized = current.fields.normalized
    const rawRows = Array.isArray(normalized)
      ? normalized
      : ((normalized as { items?: unknown[]; messages?: unknown[] })?.items ??
        (normalized as { messages?: unknown[] })?.messages)
    if (
      (incremental && records.length === 128) ||
      (rawRows && rawRows.length > stories.length + counts.retired)
    )
      feed.state = "partial"
    if (incremental)
      for (const row of all.slice(1)) {
        try {
          const prior = materialize(row, { ...source, maxAge: 7 * day }, q, this.zone)
          const raw = row.fields.normalized as { items?: unknown[]; messages?: unknown[] }
          if (prior.length !== (Array.isArray(raw) ? raw : (raw?.items ?? raw?.messages))?.length)
            feed.state = "partial"
          stories.push(...prior)
        } catch {
          feed.state = "partial"
        }
      }
    return { feed, stories }
  }
  async listings(at: number, signal: AbortSignal) {
    const inputs = this.inputs.filter((s) => s.kind === "events" && s.channel === "morning.events")
    requireThat(inputs.length, "missing-capability")
    const q = { date: dateAt(at, this.zone), from: at - 7 * day, through: at, windows: {} }
    const pages = await parallel(inputs, 3, (source) => this.read(source, q, signal).catch(() => undefined))
    requireThat(pages.some(Boolean), "unavailable")
    return {
      complete: pages.every(
        (x) => x?.feed.state === "fresh" || (x?.feed.state === "empty" && x.feed.canary === true),
      ),
      stories: pages.flatMap((x) => x?.stories ?? []),
    }
  }
  async calendar(q: Coverage, signal: AbortSignal): Promise<Part> {
    const end = instant(offsetDate(q.date, 1), "00:00", this.zone)
    const read = await this.accounts.calendar(q.through, end, signal)
    requireThat(
      read.complete && read.checked >= q.through && read.checked <= this.accounts.clock.now(),
      "partial",
    )
    const uniq = new Map(
      read.events.filter((e) => e.confirmed).map((e) => [key(e.id, e.start, e.end, e.title), e]),
    )
    const events = [...uniq.values()]
    const stories = events.map((e): Story => {
      const conflict =
        !e.allDay && events.some((x) => x !== e && !x.allDay && e.start < x.end && x.start < e.end)
      const fmt = new Intl.DateTimeFormat("en-US", {
        timeZone: this.zone,
        hour: "numeric",
        minute: "2-digit",
      })
      const when = e.allDay ? "All day" : fmt.format(e.start) + " – " + fmt.format(e.end)
      return {
        source: "calendar",
        section: "today",
        kind: "calendar",
        subject: key(e.account, e.id),
        ref: key(e.account, e.id),
        rev: 1,
        observed: read.checked,
        known: read.checked,
        priority: conflict ? 100 : 90,
        card: e.title + " · " + when + ".",
        facts: { start: e.start, end: e.end, title: e.title, conflict, allDay: !!e.allDay },
      }
    })
    return {
      stories,
      feed: {
        id: "calendar",
        section: "today",
        label: "Calendar",
        checked: read.checked,
        asOf: read.checked,
        maxAge: 300000,
        state: stories.length ? "fresh" : "empty",
        canary: true,
      },
    }
  }
  gather: ReportPorts["gather"] = async (q, signal) => {
    const dark = (id: string, label: string, section: Section): Part => ({
      feed: { id, label, section, state: "unavailable", checked: q.through, asOf: NaN, maxAge: 0 },
      stories: [],
    })
    const [calendar, parts, contacts, wave, health] = await Promise.all([
      bounded(12000, (s) => this.calendar(q, s), signal).catch(() => dark("calendar", "Calendar", "today")),
      parallel(this.inputs, 4, (i) =>
        bounded(8000, (s) => this.read(i, q, s), signal).catch(() => dark(i.id, i.label, section[i.kind])),
      ),
      this.contacts ? bounded(8000, (s) => this.contacts!(q, s), signal).catch(() => undefined) : undefined,
      this.wave
        ? bounded(12000, (s) => this.wave!(q, s), signal).catch(() => dark("wave", "Wave", "loose-ends"))
        : undefined,
      this.health
        ? bounded(8000, (s) => wellness(this.health!, q, this.zone, s), signal).catch(() => undefined)
        : undefined,
    ])
    const all = [calendar, ...parts]
    if (wave) all.push(wave)
    if (this.health)
      all.push(
        health
          ? {
              feed: {
                id: wellnessID,
                label: "Sleep and weight",
                section: "today",
                state: "fresh",
                checked: q.through,
                asOf: health.observed,
                maxAge: 36 * hour,
                cursor: health.ref,
              },
              stories: [health],
            }
          : dark(wellnessID, "Sleep and weight", "today"),
      )
    if (!contacts?.holdsReconciled) all.push(dark("contacts", "Relationships", "reach-out"))
    return {
      feeds: all.map((x) => x.feed),
      entries: all.flatMap((x) => x.stories),
      ...contacts,
      watcher: this.monitor?.snapshot(),
      sampledAt: Math.max(calendar.feed.checked, q.through),
    }
  }
}
export function checkPublicLink(origins: string[], fetcher: Fetcher = fetch): ReportPorts["checkLink"] {
  const allowed = new Set(
    origins.map((value) => {
      requireThat(safeURL(value) && new URL(value).origin === value)
      return value
    }),
  )
  return async (url, signal) => {
    if (!safeURL(url) || reportLink(url) !== url) return false
    const target = new URL(url)
    if (!allowed.has(target.origin)) return false
    const response = await fetcher(target, {
      signal,
      headers: { Range: "bytes=0-1023" },
      redirect: "error",
      credentials: "omit",
      referrerPolicy: "no-referrer",
    })
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      return false
    }
    const reader = response.body.getReader()
    try {
      const { value } = await reader.read()
      return !!value?.length
    } finally {
      await reader.cancel().catch(() => {})
    }
  }
}
