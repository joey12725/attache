import { z } from "zod"
import { bounded, failure, key, minute, requireThat } from "../core/util.ts"
import { projection, type Radar } from "../discovery/radar.ts"
import { sourceAvailable, type SourceHealth } from "../discovery/source-health.ts"
import type { Http } from "./http.ts"
import { readChannels, type channelCatalog } from "./channels.ts"

const source = z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/)
const plugin = z.string().regex(/^[a-z][a-z0-9_-]{0,60}$/)
const binding = z
  .object({
    source,
    plugin,
    channel: z
      .string()
      .max(100)
      .regex(/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/),
    seconds: z.int().min(15).max(900).default(60),
    maxAgeMinutes: z.int().min(1).max(60).default(5),
  })
  .strict()
  .refine((x) => x.maxAgeMinutes * 60 >= x.seconds)
export const opportunityFeeds = z
  .array(binding)
  .max(12)
  .refine(
    (rows) =>
      new Set(rows.map((x) => x.source)).size === rows.length &&
      new Set(rows.map((x) => x.channel)).size === rows.length,
  )
type Binding = z.output<typeof binding>
const snapshot = z
  .object({
    schema: z.literal(1),
    owner: z.string().min(1).max(256),
    source,
    through: z.int().positive(),
    complete: z.literal(true),
    count: z.int().min(0).max(80),
    entries: z.array(projection).max(80),
  })
  .strict()
const stamp = z.string().refine((x) => Number.isFinite(Date.parse(x)) && /(Z|[+-]\d\d:\d\d)$/.test(x))
const response = z.object({
  rows: z
    .array(
      z.object({
        channel: z.string(),
        external_id: z.literal("current"),
        version: z.int().positive(),
        ingested_at: stamp,
        happened_at: stamp,
        snapshot,
      }),
    )
    .length(1),
  truncated: z.literal(false).optional(),
})
const field = z.array(z.object({ name: z.literal("opportunities"), type: z.literal("json") })).length(1)
type Catalog = z.output<typeof channelCatalog>
type Reading = z.output<typeof response>["rows"][0]

export function verifyFeed(b: Binding, catalog: Catalog) {
  const channels = catalog.filter((c) => c.name === b.channel),
    [c] = channels
  requireThat(
    channels.length === 1 &&
      c.plugin === b.plugin &&
      c.record_kind === "derived" &&
      c.is_outside === false &&
      field.safeParse(c.fields).success,
    "auth",
  )
}

// Only the exact private projection is read. No message body, raw payload,
// transcript, unbounded SQL or mutation is part of this adapter.
async function current(reader: Http, b: Binding, owner: string, signal: AbortSignal) {
  const statement = `SELECT channel,external_id,version,ingested_at,happened_at,fields->'opportunities' AS snapshot
    FROM api.messages WHERE channel='${b.channel}' AND external_id='current' LIMIT 2`
  const result = await reader.json("v1/sql", { body: { statement, row_cap: 2 }, signal }, response)
  const [row] = result.rows,
    s = row.snapshot
  requireThat(row.channel === b.channel && s.owner === owner && s.source === b.source, "auth")
  requireThat(
    s.entries.length === s.count && new Set(s.entries.map((e) => e.ref)).size === s.count,
    "partial",
  )
  requireThat(
    s.through === Date.parse(row.happened_at) &&
      s.through <= Date.parse(row.ingested_at) &&
      s.entries.every((e) => e.observed <= e.known && e.known <= s.through),
    "conflict",
  )
  return row
}

const identity = (b: Binding, reader: Http) => key(reader.base.href, b.source, b.plugin, b.channel)
export class OpportunityReader {
  reader: Http
  radar: Radar
  bindings: Binding[]
  next = new Map<string, number>()
  pending?: Promise<void>
  constructor(radar: Radar, reader: Http, config: unknown) {
    this.reader = reader
    this.radar = radar
    this.bindings = opportunityFeeds.parse(config)
    const { store } = radar
    // Reboot, retirement or a changed address cannot reactivate cached rows.
    // A different producer needs its own reconciled identity and cursor.
    store.tx(() => {
      for (const { id, data } of store.rows<SourceHealth>("radar-link")) {
        store.put("radar-link", id, { ...data, until: 0, failure: "inactive" })
      }
      for (const b of this.bindings) {
        const old = store.get<SourceHealth>("radar-link", b.source)
        const id = identity(b, reader)
        requireThat(
          old ? old.binding === id : !store.get("discovery-cursor", "radar." + b.source),
          "conflict",
        )
        if (!old)
          store.add("radar-link", b.source, { binding: id, until: 0, checked: 0, failure: "unverified" })
      }
    })
  }
  private ingest(b: Binding, row: Reading) {
    const { store } = this.radar,
      now = store.clock.now(),
      s = row.snapshot
    const until = Math.min(s.through + b.maxAgeMinutes * minute, now + 2 * b.seconds * 1000)
    requireThat(Date.parse(row.ingested_at) <= now && until > now, "expired")
    const digest = key(row),
      version = row.version
    store.tx(() => {
      const old = store.get<SourceHealth>("radar-link", b.source)
      requireThat(old && old.binding === identity(b, this.reader), "auth")
      requireThat(
        (old.version ?? 0) <= version &&
          s.through >= (old.through ?? 0) &&
          (old.version !== version || old.digest === digest),
        "conflict",
      )
      const head = store.get<{ cursor: string }>("discovery-cursor", "radar." + b.source)
      requireThat(old.cursor === head?.cursor, "conflict")
      const available = sourceAvailable(store, b.source)
      let cursor = old.cursor
      if (version !== old.version) {
        // Omission alone is never evidence of withdrawal. Without a higher
        // revision tombstone the entire source remains unavailable.
        const refs = new Set(s.entries.map((e) => e.ref))
        for (const { data } of store.rows<{ source: string; item: { ref: string; expires: number } }>(
          "radar-fact",
        )) {
          if (data.source === b.source && data.item.expires > now)
            requireThat(refs.has(data.item.ref), "partial")
        }
        if (s.entries.length) {
          cursor = "tl-" + key(old.binding, version, digest)
          this.radar.update(b.source, { previous: old.cursor, cursor, entries: s.entries })
        }
      }
      store.put("radar-link", b.source, {
        binding: old.binding,
        checked: now,
        until,
        cursor,
        through: s.through,
        version,
        digest,
      } satisfies SourceHealth)
      if (!available) {
        this.radar.stop()
        store.put("radar", "due", now)
      }
    })
  }
  private failed(b: Binding, e: unknown) {
    const { store } = this.radar,
      receipt = store.get<SourceHealth>("radar-link", b.source)
    if (!receipt) return
    const reason = failure(e)
    store.tx(() => {
      store.put("radar-link", b.source, { ...receipt, until: 0, failure: reason })
      if (receipt.failure !== reason) {
        store.metric("discovery", "projection-unavailable", { source: b.source, error: reason })
        this.radar.stop()
        store.put("radar", "due", store.clock.now())
      }
    })
  }
  poll() {
    if (this.pending) return this.pending
    const now = this.radar.store.clock.now(),
      due = this.bindings.filter((b) => (this.next.get(b.source) ?? 0) <= now)
    if (!due.length) return
    for (const b of due) this.next.set(b.source, now + b.seconds * 1000)
    this.pending = this.check(due).finally(() => {
      this.pending = undefined
    })
    return this.pending
  }
  private async check(due: Binding[]) {
    let catalog: Catalog
    try {
      catalog = await bounded(4500, (s) => readChannels(this.reader, s))
    } catch (e) {
      for (const b of due) this.failed(b, e)
      return
    }
    // Bound simultaneous reads. One unavailable source cannot invalidate
    // an independent source with its own current verification.
    for (let i = 0; i < due.length; i += 3) {
      await Promise.all(
        due.slice(i, i + 3).map(async (b) => {
          try {
            verifyFeed(b, catalog)
            const data = await bounded(4500, (s) => current(this.reader, b, this.radar.owner, s))
            this.ingest(b, data)
          } catch (e) {
            this.failed(b, e)
          }
        }),
      )
    }
  }
}
