import { z } from "zod"
import { iso, key, requireThat } from "../core/util.ts"
import type { Find, MemoryPort, MemoryRecord, SourceReference } from "../memory/service.ts"
import { Http } from "./http.ts"
import { acceptsKind, channelPlan, envelopeVersion, readChannels, memoryChannels } from "./channels.ts"
export { memoryChannels } from "./channels.ts"

const channelName = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/
const row = z.object({
  id: z.int(),
  channel: z.string(),
  external_id: z.string(),
  version: z.int(),
  thread_external_id: z.string().nullable(),
  happened_at: z.string(),
  ingested_at: z.string(),
  content: z.string(),
  author_handle: z.string().nullable().optional(),
  fields: z.object({ attache: z.unknown().optional() }).nullable(),
})
const provenance = z.object({
  schema: z.literal(envelopeVersion),
  revision: z.int().positive(),
  actor: z.string().min(1),
  kind: z.enum([
    "owner",
    "assistant",
    "note",
    "correction",
    "feedback",
    "decision",
    "obligation",
    "adjustment",
    "postmortem",
    "report",
    "transcript",
  ]),
  confidence: z.number().min(0).max(1),
  visibility: z.enum(["private", "owner-renderable", "shareable-in-scope"]),
  effective: z.number().optional(),
  expires: z.number().optional(),
  deleted: z.boolean().optional(),
  attributes: z.record(z.string(), z.unknown()).optional(),
})
function normalize(r: z.infer<typeof row>, trusted: Set<string>): MemoryRecord {
  // A field on another plugin’s record must never promote its author to owner.
  const a = trusted.has(r.channel) ? provenance.parse(r.fields?.attache) : undefined,
    known = Date.parse(r.ingested_at),
    observed = Date.parse(r.happened_at)
  requireThat(
    Number.isFinite(known) && Number.isFinite(observed) && (!a || acceptsKind(r.channel, a.kind)),
    "partial",
  )
  return {
    id: r.external_id,
    locator: r.id,
    channel: r.channel,
    thread: r.thread_external_id ?? String(r.id),
    content: r.content,
    known,
    observed,
    actor: a?.actor ?? r.author_handle ?? "unknown",
    kind: a?.kind ?? "note",
    visibility: a?.visibility ?? "private",
    confidence: a?.confidence ?? (r.author_handle?.length ? 1 : 0),
    effective: a?.effective,
    version: a?.revision ?? r.version,
    expires: a?.expires,
    attributes: a?.attributes,
    deleted: a?.deleted,
  }
}
const columns =
  "id, channel, external_id, version, thread_external_id, happened_at, ingested_at, content, author_handle, fields"
/** A cutoff this close to now cannot exclude anything the store knows. */
const currentSkew = 5 * 60_000

// HTTP client for a channel-based record store. Records live in named
// channels, each a versioned message with a JSON `fields` column; the store
// exposes:
//   POST v1/sql                    constant-shape read-only SQL (row_cap)
//   POST v1/find                   ranked episodes with message ids
//   POST v1/ingest/messages        idempotent writes with receipts
//   GET  v1/channels, POST v1/channels   channel catalog and registration
//   GET  v1/lenses/:name/rows      named projections
//   GET  v1/person?q=, v1/people/:id/brief   people lookup
// Attaché writes its own provenance envelope into fields.attache.
export class MemoryStore implements MemoryPort {
  reader: Http
  ingest: Http
  plugin: string
  channels: Set<string>
  now: () => number
  constructor(
    reader: Http,
    ingest: Http,
    plugin = "attache",
    channels = memoryChannels,
    now: () => number = Date.now,
  ) {
    this.now = now
    this.reader = reader
    this.ingest = ingest
    this.plugin = plugin
    this.channels = new Set(channels)
    requireThat(channels.every((c) => memoryChannels.includes(c)))
  }
  async capabilities(signal: AbortSignal) {
    const catalog = await readChannels(this.reader, signal)
    return channelPlan(catalog, "", [...this.channels], this.plugin)
      .channels.filter((c) => c.state !== "ready")
      .map((c) => c.name)
  }
  async write(r: MemoryRecord, idempotency: string, signal: AbortSignal) {
    requireThat(this.channels.has(r.channel) && acceptsKind(r.channel, r.kind), "auth")
    const fields = {
      attache: provenance.parse({
        schema: envelopeVersion,
        revision: r.version,
        kind: r.kind,
        actor: r.actor,
        confidence: r.confidence,
        visibility: r.visibility,
        expires: r.expires,
        effective: r.effective,
        attributes: r.attributes,
        deleted: r.deleted,
      }),
    }
    const message = {
      channel: r.channel,
      external_id: r.id,
      thread: { external_id: r.thread },
      happened_at: iso(r.observed),
      content: r.content,
      author: { system: this.plugin, kind: "account", value: r.actor },
      fields,
      payload: { ...fields, sourceKnownAt: iso(r.known) },
    }
    const response = await this.ingest.json(
      "v1/ingest/messages",
      {
        signal,
        headers: { "Idempotency-Key": idempotency },
        body: { plugin: this.plugin, receipts: true, messages: [message] },
      },
      z.object({
        received: z.literal(1),
        rejected: z.array(z.unknown()).length(0),
        receipts: z
          .array(
            z.object({
              kind: z.literal("message"),
              id: z.union([z.string(), z.number()]),
              version: z.int(),
              stored_hash: z.string().min(1),
            }),
          )
          .length(1),
      }),
    )
    return key(response.receipts[0])
  }
  // All query shapes are constants. The only substitutions are validated
  // identifiers, integer IDs from find or a locally formatted cutoff.
  private async records(statement: string, signal: AbortSignal) {
    const result = await this.reader.json(
      "v1/sql",
      { signal, body: { statement, row_cap: 100 } },
      z.object({ rows: z.array(row), truncated: z.literal(false).optional() }),
    )
    return result.rows.map((r) => normalize(r, this.channels))
  }
  async read(channel: string, id: string, signal: AbortSignal) {
    requireThat(this.channels.has(channel) && /^[a-zA-Z0-9._:-]{1,160}$/.test(id), "auth")
    const records = await this.records(
      `SELECT ${columns} FROM api.messages WHERE channel='${channel}' AND external_id='${id}' LIMIT 1`,
      signal,
    )
    requireThat(
      !records.length || (records.length === 1 && records[0].id === id && records[0].channel === channel),
      "conflict",
    )
    return records[0]
  }
  private async versions(ids: number[], asOf: number, signal: AbortSignal) {
    requireThat(ids.length <= 40 && ids.every((i) => Number.isSafeInteger(i) && i > 0), "bad-input")
    const cutoff = iso(asOf)
    const rows = await this.records(
      `SELECT ${columns} FROM api.message_versions AS v WHERE id IN (${ids.join(",")}) AND ingested_at <= '${cutoff}' AND NOT EXISTS (SELECT 1 FROM api.message_versions AS m WHERE m.channel=v.channel AND m.external_id=v.external_id AND m.version>v.version AND m.ingested_at<='${cutoff}')`,
      signal,
    )
    requireThat(
      rows.every((r) => r.locator && ids.includes(r.locator)),
      "conflict",
    )
    return rows
      .filter((r) => r.known <= asOf)
      .sort((a, b) => ids.indexOf(a.locator!) - ids.indexOf(b.locator!))
  }
  async original(ref: SourceReference, signal: AbortSignal) {
    requireThat(ref.locator, "bad-input")
    const rows = await this.versions([ref.locator], ref.asOf, signal)
    return rows.length === 1 ? rows[0] : undefined
  }
  async find(q: Find, signal: AbortSignal) {
    requireThat(!q.channels || q.channels.every((c) => channelName.test(c)), "bad-input")
    const limit = Math.min(40, Math.max(1, q.limit ?? 12))
    const hit = z.object({ message_id: z.int().positive().nullable().optional() })
    const result = await this.reader.json(
      "v1/find",
      {
        signal,
        body: {
          query: q.query,
          k: limit,
          window: 0,
          max_chars: 12000,
          // A historical scope takes the store's slower version-history
          // path. Current reads skip it; versions() below still enforces asOf.
          scope: {
            known_by: this.now() - q.asOf > currentSkew ? iso(q.asOf) : undefined,
            channels: q.channels,
          },
        },
      },
      z.object({ episodes: z.array(hit.extend({ messages: z.array(hit).optional() })) }),
    )
    const ids = [
      ...new Set(
        result.episodes
          .flatMap((e) => [e, ...(e.messages ?? [])])
          .map((m) => m.message_id)
          .filter((i): i is number => !!i),
      ),
    ].slice(0, limit)
    if (!ids.length) return []
    const rows = await this.versions(ids, q.asOf, signal)
    return rows.filter((r) => !q.channels || q.channels.includes(r.channel))
  }
  async lens(name: string, limit: number, signal: AbortSignal) {
    requireThat(/^[a-z][a-z0-9_]*$/.test(name) && Number.isSafeInteger(limit) && limit >= 1 && limit <= 100)
    // The service counts rows after applying LIMIT. One extra row tells
    // callers when an exact-looking count is actually only a lower bound.
    const page = await this.reader.json(
      "v1/lenses/" + name + "/rows?limit=" + (limit + 1),
      { signal },
      z.object({
        lens: z.literal(name).optional(),
        view: z.literal("api.lens_" + name).optional(),
        rows: z.array(z.record(z.string(), z.unknown())).max(limit + 1),
        row_count: z.int().nonnegative(),
        truncated: z.literal(false).optional(),
      }),
    )
    requireThat(page.row_count >= page.rows.length, "partial")
    return { rows: page.rows.slice(0, limit), row_count: page.row_count }
  }
  async resolve(query: string, signal: AbortSignal) {
    requireThat(query.trim().length >= 2 && query.length <= 150, "bad-input")
    const result = await this.reader.json(
      "v1/person?q=" + encodeURIComponent(query),
      { signal },
      z.object({
        rows: z.array(
          z.object({
            id: z.int().positive(),
            display_name: z.string().nullable(),
            handle: z.string().nullable(),
          }),
        ),
        truncated: z.literal(false).optional(),
      }),
    )
    requireThat(result.rows.length <= 40, "partial")
    return result.rows
  }
  person(id: number, signal: AbortSignal) {
    requireThat(Number.isSafeInteger(id) && id > 0)
    return this.reader.json("v1/people/" + id + "/brief", { signal }, z.record(z.string(), z.unknown()))
  }
}
