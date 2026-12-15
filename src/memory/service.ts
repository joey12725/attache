import {
  bounded,
  day,
  excerpt,
  failure,
  iso,
  key,
  minute,
  Mutex,
  redact,
  requireThat,
  sensitive,
} from "../core/util.ts"
import type { Evidence, Run, Turn } from "../core/types.ts"
import type { Store } from "../core/store.ts"
import { isVoice, revisionOf } from "../core/inbox.ts"

export type RecordKind =
  | "owner"
  | "assistant"
  | "note"
  | "correction"
  | "feedback"
  | "decision"
  | "obligation"
  | "adjustment"
  | "postmortem"
  | "report"
  | "transcript"
export type MemoryRecord = {
  id: string
  channel: string
  kind: RecordKind
  thread: string
  actor: string
  content: string
  observed: number
  known: number
  version: number
  confidence: number
  visibility: Evidence["visibility"]
  expires?: number
  effective?: number
  deleted?: boolean
  attributes?: Record<string, unknown>
  locator?: number
}
export type Find = {
  query: string
  asOf: number
  historical?: boolean
  channels?: string[]
  limit?: number
  maxAge?: number
  actor?: string
}
export type Reading = {
  state: "fresh" | "empty" | "stale" | "partial" | "unavailable" | "contradicted"
  rows: MemoryRecord[]
  proof: Evidence[]
}
export interface MemoryPort {
  write(record: MemoryRecord, idempotency: string, signal: AbortSignal): Promise<string>
  read(channel: string, id: string, signal: AbortSignal): Promise<MemoryRecord | undefined>
  find(query: Find, signal: AbortSignal): Promise<MemoryRecord[]>
  original?(reference: SourceReference, signal: AbortSignal): Promise<MemoryRecord | undefined>
}
export type SourceReference = {
  session: string
  channel: string
  id: string
  locator?: number
  asOf: number
  historical: boolean
  digest: string
  expires: number
}
export function contentDigest(r: MemoryRecord) {
  // The server assigns its own ingestion time. Match every field we actually
  // sent, including deletion, ownership and scope, before clearing a retry.
  const { known: _known, locator: _locator, ...record } = r
  return key(record)
}
export function evidence(r: MemoryRecord): Evidence {
  return {
    ref: r.id,
    source: r.channel,
    revision: String(r.version),
    observedAt: iso(r.observed),
    knownAt: iso(r.known),
    actor: r.actor,
    visibility: r.visibility,
    validUntil: r.expires ? iso(r.expires) : undefined,
  }
}
export function asOf(all: MemoryRecord[], q: Find): Reading {
  const latest = new Map<string, MemoryRecord>()
  for (const row of all) {
    if (
      !Number.isFinite(row.known) ||
      row.known > q.asOf ||
      !Number.isFinite(row.observed) ||
      (q.channels && !q.channels.includes(row.channel))
    )
      continue
    const k = key(row.channel, row.id),
      old = latest.get(k)
    if (!old || row.version > old.version || (row.version === old.version && row.known > old.known))
      latest.set(k, row)
  }
  const visible = [...latest.values()].filter((x) => !x.deleted && (!q.actor || x.actor === q.actor))
  const rows = visible
    .filter((x) => (x.expires ?? Infinity) > q.asOf && q.asOf - x.observed <= (q.maxAge ?? Infinity))
    .slice(0, q.limit ?? 40)
  const contradicted = rows.some(
    (x) => x.attributes?.contradicts && rows.some((y) => y.id === x.attributes?.contradicts),
  )
  const state = contradicted
    ? "contradicted"
    : rows.length
      ? rows.length < Math.min(visible.length, q.limit ?? 40)
        ? "partial"
        : "fresh"
      : visible.length
        ? "stale"
        : "empty"
  return { rows, state, proof: (rows.length ? rows : visible.slice(0, 1)).map(evidence) }
}
export class Memory {
  store: Store
  remote: MemoryPort
  lock = new Mutex()
  constructor(store: Store, port: MemoryPort) {
    this.store = store
    this.remote = port
  }
  queue(r: MemoryRecord) {
    requireThat(
      !sensitive(JSON.stringify(r)) && r.content.trim() && r.confidence >= 0 && r.confidence <= 1,
      "bad-input",
    )
    const id = key(r.channel, r.id, r.version)
    const complete = this.store.get<{ digest: string }>("memory-receipt", id)
    if (complete) {
      requireThat(complete.digest === contentDigest(r), "conflict")
      return id
    }
    const existing = this.store.get<MemoryRecord>("memory-pending", id)
    requireThat(!existing || contentDigest(existing) === contentDigest(r), "conflict")
    this.store.add("memory-pending", id, r, {
      status: "pending",
      group: r.thread,
      due: this.store.clock.now(),
    })
    return id
  }
  currentNote(r: MemoryRecord) {
    if (r.channel !== "attache.notes" || r.kind !== "note") return true
    const head = this.store.get<{ version: number; digest: string }>("note-head", r.id)
    return (
      !head || r.version > head.version || (r.version === head.version && contentDigest(r) === head.digest)
    )
  }
  private currentRecord(row: MemoryRecord) {
    if (row.channel !== "attache.turns") return this.currentNote(row)
    const request =
      row.kind === "owner" || row.kind === "correction"
        ? row.id
        : row.kind === "assistant"
          ? row.attributes?.request
          : undefined
    if (typeof request !== "string") return true
    const local = this.store.get<Run>("run", request)
    if (!local) return true
    if (row.version !== local.revision) return false
    return row.kind === "assistant"
      ? !!local.proof && row.attributes?.receipt === local.proof && row.id === key(revisionOf(local), "reply")
      : local.origin.principal === row.actor
  }
  revised(request: string, revision: number) {
    if (revision <= 1) return
    this.invalidate(request)
    this.invalidate(key(revisionOf({ id: request, revision: revision - 1 }), "reply"))
  }
  record(run: Run, t: Turn) {
    if (isVoice(t.source) && !t.consent) return
    const attributes = run.payload?.privateNote ? { schema: "note-turn.v1" } : undefined
    const base = {
      attributes,
      thread: run.session,
      known: this.store.clock.now(),
      version: run.revision,
      confidence: 1,
      visibility: "private" as const,
      channel: "attache.turns",
    }
    if (t.text)
      this.queue({
        ...base,
        actor: t.actor,
        kind: run.revision > 1 ? "correction" : "owner",
        id: run.id,
        observed: t.at,
        content: excerpt(redact(t.text), 8000),
      })
    if (run.outcome?.text && run.proof && !run.payload?.verbatimFile)
      this.queue({
        ...base,
        id: key(revisionOf(run), "reply"),
        kind: "assistant",
        actor: "assistant",
        observed: run.updated,
        content: excerpt(redact(run.outcome.text), 8000),
        attributes: { ...attributes, request: run.id, receipt: run.proof },
      })
    if (run.state === "failed")
      this.queue({
        ...base,
        channel: "attache.lessons",
        id: key(revisionOf(run), "failure"),
        kind: "postmortem",
        actor: "assistant",
        observed: run.updated,
        content: excerpt(redact(run.progress), 1200),
        attributes: {
          requested: run.id,
          impact: "Unverified outcome",
          cause: run.error ?? "unresolved",
          proof: run.proof ?? null,
          recovery: "Check the failed destination",
          test: "Repeat with a matching receipt",
        },
      })
  }
  // The queue is ordered. Later rows may have arrived while the head was
  // being retried, so their deadlines cannot bring a blocked write forward.
  nextWrite() {
    return this.store.rows("memory-pending", { limit: 1 })[0]?.due
  }
  async flushDue(limit = 50) {
    const due = this.nextWrite()
    if (due === null || due === undefined || due > this.store.clock.now()) return 0
    return this.flush(limit, true)
  }
  async flush(limit = 50, scheduled = false) {
    return this.lock.with("writes", async () => {
      let sent = 0
      for (const row of this.store.rows<MemoryRecord>("memory-pending", { limit })) {
        if (scheduled && row.due !== null && row.due > this.store.clock.now()) break
        const r = row.data
        try {
          const digest = contentDigest(r)
          const lookup = () => bounded(4000, (s) => this.remote.read(r.channel, r.id, s))
          const previous = this.store.get<string>("memory-submitted", row.id)
          requireThat(!previous || previous === digest, "conflict")
          // An interrupted call may already have reached the memory service. Inspect
          // the exact record first and refuse to overwrite a newer revision.
          let read = previous || r.version > 1 ? await lookup() : undefined
          let receipt: string | undefined
          if (!read || read.version < r.version) {
            this.store.put("memory-submitted", row.id, digest)
            try {
              receipt = await bounded(4000, (s) => this.remote.write(r, row.id, s))
            } catch (error) {
              if (!["unknown", "unavailable", "partial"].includes(failure(error))) throw error
            }
            read = await lookup()
          }
          requireThat(
            read && contentDigest(read) === digest && read.known <= this.store.clock.now(),
            "unknown",
          )
          const proof = receipt || key("memory-readback", row.id, digest, read.locator, read.known)
          this.store.tx(() => {
            this.store.put(
              "memory-receipt",
              row.id,
              { receipt: proof, digest, observed: !receipt },
              { due: this.store.clock.now() + 30 * day },
            )
            this.store.remove("memory-retry", row.id)
            this.store.remove("memory-submitted", row.id)
            this.store.remove("memory-pending", row.id)
          })
          sent++
        } catch (error) {
          this.store.tx(() => {
            const prior = this.store.get<{ attempt: number }>("memory-retry", row.id)
            const attempt = Math.min(20, (prior?.attempt ?? 0) + 1)
            const delay = Math.min(5 * minute, 5000 * 2 ** (attempt - 1))
            const jitter = Number.parseInt(key(row.id, attempt).slice(0, 4), 16) % Math.floor(delay / 8)
            const due = this.store.clock.now() + delay - jitter
            this.store.put("memory-retry", row.id, { attempt, reason: failure(error) }, { due })
            this.store.put("memory-pending", row.id, r, { status: "pending", group: r.thread, due })
            this.store.metric(row.id, "memory-write-pending", { attempt })
          })
          break
        }
      }
      return sent
    })
  }
  async remember(r: MemoryRecord) {
    const id = this.queue(r)
    await this.flush()
    return this.store.get("memory-receipt", id) ? "verified" : "pending"
  }
  async find(q: Find, signal?: AbortSignal, timeout = 1600): Promise<Reading> {
    if (
      !Number.isSafeInteger(q.asOf) ||
      q.asOf > this.store.clock.now() ||
      sensitive(q.query) ||
      /\b(?:api key|passphrase|password|access token|private key)\b/i.test(q.query)
    )
      return { state: "unavailable", rows: [], proof: [] }
    try {
      const records = await bounded(timeout, (s) => this.remote.find(q, s), signal)
      // Apply the revision cutoff and tombstones first. Filtering a newer
      // protected version out of the raw list could resurrect an older one.
      const reading = asOf(records, q)
      const safe = reading.rows.filter(
        (r) =>
          !sensitive(JSON.stringify(r)) &&
          r.attributes?.schema !== "note-turn.v1" &&
          (q.historical === true || this.currentRecord(r)),
      )
      if (safe.length < reading.rows.length) {
        reading.state = safe.length ? "partial" : "unavailable"
        reading.rows = safe
        reading.proof = safe.map(evidence)
      } else reading.proof = reading.proof.filter((p) => !sensitive(JSON.stringify(p)))
      return reading
    } catch {
      return { state: "unavailable", rows: [], proof: [] }
    }
  }
  reference(row: MemoryRecord, session: string, asOf: number, historical = false) {
    const now = this.store.clock.now()
    requireThat(
      asOf <= now &&
        row.known <= asOf &&
        !row.deleted &&
        row.attributes?.schema !== "note-turn.v1" &&
        (historical || this.currentRecord(row)) &&
        !sensitive(JSON.stringify(row)),
      "auth",
    )
    const expires = Math.min(now + 5 * minute, historical ? Infinity : (row.expires ?? Infinity))
    requireThat(expires > now, "expired")
    const value: SourceReference = {
      session,
      channel: row.channel,
      id: row.id,
      locator: row.locator,
      asOf,
      historical,
      digest: key(row),
      expires,
    }
    const handle = key("original", session, asOf, historical, value.digest)
    this.store.put("source-view", handle, value, { due: expires })
    return handle
  }
  async original(handle: string, session: string, signal: AbortSignal) {
    const ref = this.store.get<SourceReference>("source-view", handle)
    const now = () => this.store.clock.now()
    requireThat(ref && ref.session === session && ref.expires > now(), "auth")
    const row = await bounded(
      2000,
      (s) =>
        this.remote.original
          ? this.remote.original({ ...ref, asOf: ref.historical ? ref.asOf : now() }, s)
          : this.remote.read(ref.channel, ref.id, s),
      signal,
    )
    requireThat(
      !signal.aborted &&
        key(this.store.get("source-view", handle)) === key(ref) &&
        row &&
        row.id === ref.id &&
        row.channel === ref.channel &&
        key(row) === ref.digest &&
        row.known <= ref.asOf &&
        !row.deleted &&
        (ref.historical || this.currentRecord(row)) &&
        ref.expires > now() &&
        (row.expires ?? Infinity) > (ref.historical ? ref.asOf : now()) &&
        !sensitive(JSON.stringify(row)),
      "conflict",
    )
    return row
  }
  invalidate(ref: string) {
    for (const row of this.store.rows<SourceReference>("source-view"))
      if (row.data.id === ref) this.store.remove("source-view", row.id)
    for (const b of ["prepared", "draft", "hypothesis", "projection"]) {
      for (const row of this.store.rows<{ dependencies?: string[] }>(b))
        if (row.data.dependencies?.includes(ref)) this.store.remove(b, row.id)
    }
  }
  note(run: Run, content: string, kind: RecordKind = "note"): MemoryRecord {
    return {
      id: key(run.id, kind),
      channel: "attache.notes",
      kind,
      content,
      thread: run.session,
      actor: run.origin.principal,
      confidence: 1,
      visibility: "private",
      observed: run.created,
      known: this.store.clock.now(),
      version: run.revision,
    }
  }
}
export class FixtureMemory implements MemoryPort {
  db: Store
  offline = false
  loseAck = false
  reads = 0
  constructor(db: Store) {
    this.db = db
  }
  async write(r: MemoryRecord, id: string) {
    requireThat(!this.offline, "unavailable")
    this.db.add("memory", id, r, { group: key(r.channel, r.id) })
    if (this.loseAck) {
      this.loseAck = false
      throw new Error("Disconnected")
    }
    return key(id, r.content)
  }
  async read(channel: string, id: string): Promise<MemoryRecord | undefined> {
    requireThat(!this.offline, "unavailable")
    return this.db.rows<MemoryRecord>("memory", { group: key(channel, id), newest: true, limit: 1 })[0]?.data
  }
  async original(ref: SourceReference) {
    requireThat(!this.offline, "unavailable")
    return this.db
      .rows<MemoryRecord>("memory", { group: key(ref.channel, ref.id), newest: true })
      .find((r) => r.data.known <= ref.asOf)?.data
  }
  async find(q: Find) {
    this.reads++
    requireThat(!this.offline, "unavailable")
    const words = q.query.toLowerCase().match(/[\p{Letter}\d]{2,}/gu) ?? []
    const records = this.db.rows<MemoryRecord>("memory", { newest: true }).map((r) => r.data)
    const candidates = asOf(records, { ...q, limit: Number.MAX_SAFE_INTEGER, maxAge: undefined }).rows
    return candidates.filter((r) => !words.length || words.some((w) => r.content.toLowerCase().includes(w)))
  }
}
export const sourceMap = {
  location: ["location_now", "visits", "places"],
  memory: ["find", "original", "delivery"],
  people: ["person", "find"],
  commitments: ["lens", "live"],
  plans: ["calendar-owner", "calendar-secondary", "calendar-assistant", "commitments"],
  mail: ["find", "composio"],
  chat: ["beeper", "find"],
  work: ["plane", "t3"],
  finance: ["simplefin", "statements"],
  health: ["oura", "scale"],
  home: ["home", "music"],
  media: ["taste_card", "history", "library"],
  secret: ["infisical"],
}
export const freshness = {
  location: 5 * minute,
  mail: 60 * minute,
  contacts: 2 * day,
  chat: day,
  health: 36 * 60 * minute,
}
