import { z } from "zod"
import { assistantName } from "../core/names.ts"
import { day, iso, key, requireThat } from "../core/util.ts"
import type { Find, MemoryRecord } from "../memory/service.ts"
import type { CalendarItem } from "../surfaces/lookups.ts"
import { MemoryStore } from "../adapters/memory-store.ts"
import type { Http } from "../adapters/http.ts"

// A read-only memory store for the connected lab. Writes are captured by a local
// dry-run sink and never reach the service. Every statement has a constant
// shape. The only substitutions are validated ASCII search words, channel
// names from a fixed pattern, integer IDs and locally formatted instants.
const row = z.object({
  id: z.int(),
  channel: z.string(),
  external_id: z.string(),
  version: z.int(),
  thread_external_id: z.string().nullable(),
  happened_at: z.string(),
  ingested_at: z.string(),
  content: z.string().nullable(),
  author_handle: z.string().nullable().optional(),
  fields: z.record(z.string(), z.unknown()).nullable(),
})
const columns =
  "id, channel, external_id, version, thread_external_id, happened_at, ingested_at, content, author_handle, fields"
const channelName = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/
// Conversation, calendar, transcript and page sources that the generic search
// may read by default; a lab passes its own list as `searchable`. Location,
// money, health and mailbox sources keep their dedicated readers, so they
// never belong here.
export const defaultSearchable = [
  "hermes.messages",
  "chat.discord",
  "chat.sms",
  "chat.instagram",
  "calendar.events",
  "transcripts.wave",
  "pages",
  "pages.people",
  "notion.pages",
  "t3code.messages",
]
const stop = new Set(
  "the and for that this with from have been were will would could should about after before when where what which while who whom why how did does done had has was are not you your yours mine our ours they them their his her she him its any all can just into over than then there here some tell say said know want need like also very much more most did hey please".split(
    " ",
  ),
)
export function searchWords(query: string, limit = 6) {
  const words = (
    query
      .normalize("NFKD")
      .toLowerCase()
      .match(/[a-z0-9]{3,24}/g) ?? []
  ).filter((w) => !stop.has(w) && !selfWords().has(w))
  return [...new Set(words)].slice(0, limit)
}
// The assistant's own name is never a distinctive search word.
const selfWords = () =>
  new Set(
    assistantName()
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .match(/[a-z0-9]{3,24}/g) ?? [],
  )
export type Captured = { at: number; channel: string; id: string; kind: string; idempotency: string }
export type LabRead = { route: string; ms: number; rows: number; state: "ok" | "error" }

export class LabMemory extends MemoryStore {
  owners: Set<string>
  searchable: string[]
  windowBefore: number
  windowAfter: number
  writes: Captured[] = []
  reads: LabRead[] = []
  local = new Map<string, MemoryRecord>()
  now: () => number
  constructor(
    reader: Http,
    options: {
      owners?: string[]
      windowBefore?: number
      windowAfter?: number
      now?: () => number
      searchable?: string[]
    } = {},
  ) {
    super(reader, reader)
    this.owners = new Set(options.owners ?? [])
    this.searchable = options.searchable ?? defaultSearchable
    requireThat(
      this.searchable.every((c) => channelName.test(c)),
      "bad-input",
    )
    this.windowBefore = options.windowBefore ?? 45 * day
    this.windowAfter = options.windowAfter ?? 21 * day
    this.now = options.now ?? Date.now
  }
  private async timed<T>(route: string, count: (v: T) => number, fn: () => Promise<T>) {
    const start = performance.now()
    try {
      const value = await fn()
      this.reads.push({ route, ms: Math.round(performance.now() - start), rows: count(value), state: "ok" })
      return value
    } catch (err) {
      this.reads.push({ route, ms: Math.round(performance.now() - start), rows: 0, state: "error" })
      throw err
    }
  }
  // The service may stop at its response budget and say so. Callers that page
  // by ID continue from the last returned row.
  async sql(statement: string, signal: AbortSignal, maxChars = 200_000) {
    const result = await this.reader.json(
      "v1/sql",
      { signal, body: { statement, row_cap: 100, max_chars: maxChars } },
      z.object({ rows: z.array(z.record(z.string(), z.unknown())), truncated: z.boolean().optional() }),
    )
    return result.rows
  }
  private normalize(raw: unknown): MemoryRecord {
    const r = row.parse(raw)
    const known = Date.parse(r.ingested_at),
      observed = Date.parse(r.happened_at)
    requireThat(Number.isFinite(known) && Number.isFinite(observed), "partial")
    const role = typeof r.fields?.role === "string" ? r.fields.role : undefined
    const owner = !!r.author_handle && this.owners.has(r.author_handle)
    const actor = owner ? "owner" : role === "assistant" ? "assistant" : (r.author_handle ?? "unknown")
    return {
      id: r.external_id,
      locator: r.id,
      channel: r.channel,
      thread: r.thread_external_id ?? String(r.id),
      content: r.content ?? "",
      known,
      observed,
      actor,
      kind: owner ? "owner" : role === "assistant" ? "assistant" : "note",
      visibility: "private",
      confidence: r.author_handle ? 1 : 0.5,
      version: r.version,
      attributes:
        r.channel === "calendar.events" && r.fields
          ? { title: r.fields.title, status: r.fields.status, place: r.fields.place }
          : undefined,
    }
  }
  // Dry run. Records what the assistant would have written and keeps it readable locally.
  async write(r: MemoryRecord, idempotency: string, signal: AbortSignal) {
    signal.throwIfAborted()
    this.writes.push({ at: this.now(), channel: r.channel, id: r.id, kind: r.kind, idempotency })
    this.local.set(key(r.channel, r.id), { ...r, known: this.now() })
    return key("dry-run", r.channel, r.id, r.version)
  }
  async read(channel: string, id: string, signal: AbortSignal) {
    return this.local.get(key(channel, id)) ?? super.read(channel, id, signal)
  }
  // Revision cutoff: the matched rows are re-read from the version history at
  // the cutoff, so later edits never supply the returned text.
  private async asOf(ids: number[], cutoff: number, signal: AbortSignal) {
    requireThat(ids.length <= 40 && ids.every((i) => Number.isSafeInteger(i) && i > 0), "bad-input")
    if (!ids.length) return []
    const at = iso(cutoff)
    const rows = await this.sql(
      `SELECT ${columns} FROM api.message_versions WHERE id IN (${ids.join(",")}) AND ingested_at <= '${at}' ORDER BY id, version DESC LIMIT 100`,
      signal,
    )
    // Keep the newest revision known at the cutoff for each record.
    const latest = new Map<string, MemoryRecord>()
    for (const r of rows.map((x) => this.normalize(x)).filter((x) => x.known <= cutoff)) {
      const k = key(r.channel, r.id),
        old = latest.get(k)
      if (!old || r.version > old.version) latest.set(k, r)
    }
    return [...latest.values()]
  }
  // Lexical search over indexed text. The service's ranked find exceeded its
  // deadline during the lab checks, so the lab reads newest matches first.
  async find(q: Find, signal: AbortSignal) {
    const channels = q.channels?.length ? q.channels : this.searchable
    requireThat(
      channels.every((c) => channelName.test(c) && this.searchable.includes(c)),
      "bad-input",
    )
    const words = searchWords(q.query)
    const local = [...this.local.values()].filter(
      (r) => channels.includes(r.channel) && words.some((w) => r.content.toLowerCase().includes(w)),
    )
    if (!words.length) return local
    const cutoff = q.asOf,
      limit = Math.min(30, Math.max(1, q.limit ?? 12))
    const text = words.join(" or ")
    const ids = await this.timed(
      "find",
      (v: number[]) => v.length,
      async () => {
        const rows = await this.sql(
          `SELECT id FROM api.messages WHERE tsv @@ websearch_to_tsquery('english','${text}') AND happened_at >= '${iso(cutoff - this.windowBefore)}' AND happened_at <= '${iso(cutoff + this.windowAfter)}' AND ingested_at <= '${iso(cutoff)}' AND channel IN (${channels.map((c) => `'${c}'`).join(",")}) AND coalesce(fields->>'role','user') IN ('user','assistant') ORDER BY happened_at DESC LIMIT ${limit}`,
          signal,
        )
        return rows.map((r) => Number(r.id)).filter((n) => Number.isSafeInteger(n) && n > 0)
      },
    )
    return [...local, ...(await this.asOf(ids, cutoff, signal))]
  }
  async original(ref: { locator?: number; asOf: number }, signal: AbortSignal) {
    requireThat(ref.locator, "bad-input")
    const rows = await this.asOf([ref.locator], ref.asOf, signal)
    return rows.length === 1 ? rows[0] : undefined
  }
  async lens(name: string, limit: number, signal: AbortSignal) {
    return this.timed(
      "lens",
      (v: { rows: unknown[] }) => v.rows.length,
      () => super.lens(name, limit, signal),
    )
  }
  async resolve(query: string, signal: AbortSignal) {
    return this.timed(
      "person-search",
      (v: unknown[]) => v.length,
      () => super.resolve(query, signal),
    )
  }
  person(id: number, signal: AbortSignal) {
    return this.timed(
      "person-brief",
      () => 1,
      () => super.person(id, signal),
    )
  }
  // Calendar entries known by the cutoff. Cancelled entries are omitted.
  async calendar(start: number, end: number, cutoff: number, zone: string, signal: AbortSignal) {
    requireThat(start < end && end - start <= 62 * day, "bad-input")
    const rows = await this.timed(
      "calendar",
      (v: unknown[]) => v.length,
      () =>
        this.sql(
          `SELECT id, external_id, happened_at, ended_at, ingested_at, fields FROM api.messages WHERE channel='calendar.events' AND happened_at < '${iso(end)}' AND coalesce(ended_at, happened_at) >= '${iso(start)}' AND ingested_at <= '${iso(cutoff)}' ORDER BY happened_at LIMIT 100`,
          signal,
        ),
    )
    const items: CalendarItem[] = []
    for (const r of rows) {
      const f = (r.fields ?? {}) as Record<string, unknown>
      const startAt = Date.parse(String(r.happened_at))
      const endAt = r.ended_at ? Date.parse(String(r.ended_at)) : startAt + 3600_000
      if (!Number.isFinite(startAt) || f.status === "cancelled") continue
      items.push({
        id: String(r.external_id),
        account: "owner",
        title: typeof f.title === "string" && f.title ? f.title : "Busy",
        confirmed: f.status === "confirmed",
        start: startAt,
        end: Number.isFinite(endAt) && endAt > startAt ? endAt : startAt + 3600_000,
        zone: typeof f.start_time_zone === "string" && f.start_time_zone ? f.start_time_zone : zone,
        place: typeof f.place === "string" && f.place ? f.place : undefined,
        allDay: f.all_day === true,
        transparent: f.transparency === "transparent",
      })
    }
    return items
  }
}
