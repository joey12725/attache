import { z } from "zod"
import { projectRow } from "./lenses.ts"
import { bounded, day, hour, iso, key, minute, requireThat, sensitive } from "../core/util.ts"
import type { Store } from "../core/store.ts"
import type { MemoryStore } from "./memory-store.ts"
import type { Coverage } from "../reports/output.ts"
import type { Feed, Story } from "../reports/compiler.ts"
import { headID, type Head } from "../work/commitment-state.ts"
import { isResolved, type Commitment, type Intake, type ResolutionPort } from "../work/intake.ts"

const label = z
  .string()
  .trim()
  .min(1)
  .max(180)
  .refine((s) => !sensitive(s) && !/\p{Cc}/u.test(s))
const time = z.int().positive()
const stamp = z.string().refine((x) => Number.isFinite(Date.parse(x)) && /(Z|[+-]\d\d:\d\d)$/.test(x))
const count = z.int().nonnegative()
const text = z.string().trim().min(1).max(30000)
const line = z
  .object({
    id: label,
    text,
    at: time,
    speaker: label.optional(),
    verified: z.boolean().optional(),
    ignored: z.boolean().optional(),
  })
  .strict()
const recording = z
  .object({
    session: label,
    recorded: time,
    known: time,
    version: time,
    ignored: z.boolean().optional(),
    speaker: label.optional(),
    verified: z.boolean().optional(),
    utterance: label.optional(),
    transcript: z.union([
      text,
      z.array(line).max(4000),
      z.object({ utterances: z.array(line).max(4000) }).strict(),
    ]),
  })
  .strict()
const response = z.object({
  rows: z
    .array(
      z.object({
        session: label,
        ref: label,
        version: time,
        known: stamp,
        recorded: stamp,
        ignored: z.string().nullable(),
        total: count.nullable(),
        turn: label.nullable(),
        turn_id: time.nullable(),
        speaker: z.string().nullish(),
        quote: z.string().nullish(),
        turn_time: stamp.nullable(),
        turn_known: stamp.nullable(),
        turn_version: time.nullable(),
        turn_ignored: z.string().nullable(),
      }),
    )
    .max(2001),
  truncated: z.boolean().optional(),
})
export const waveBinding = z
  .object({ ownerHandle: label, commitments: z.string().regex(/^[a-z][a-z0-9_]*$/) })
  .strict()
type Config = z.output<typeof waveBinding>
type Turn = {
  id: string
  locator?: number
  observed: number
  known: number
  version: number
  owner: boolean
  digest: string
  length: number
  blocked: boolean
}
type Session = {
  recorded: number
  known: number
  version: number
  total: number
  blocked: boolean
  turns: Record<string, Turn>
}
type Attestation = {
  locator?: number
  version: number
  digest: string
  session: string
  at: number
  valid: boolean
  accepted: string
  known?: number
  assessment?: string
}
type Review = { version: number; known: number; rejected: boolean }
type Page = { sessions: Map<string, Session>; partial: boolean }
const quote = (value: string) => key(value.trim().normalize("NFC").replace(/\s+/g, " "))
const bool = z.boolean()
const claim = z
  .object({
    session: label,
    utterance: label,
    version: time,
    known: time,
    action: label,
    acceptance: z
      .string()
      .trim()
      .min(5)
      .max(600)
      .refine((s) => !sensitive(s)),
    counterparty: label,
    topic: label,
    occasion: label,
    waitingOn: label,
    due: time.optional(),
    remind: bool.optional(),
    accepted: bool,
    quoted: bool,
    confidence: z.number().min(0).max(1),
    resolvedIdentity: bool,
    groupSize: time,
  })
  .strict()
const stampID = (session: string) => key("wave-session", session)
const turnID = (session: string, turn: string) => key("wave-turn", session, turn)
function turnRecord(
  id: string,
  observed: number,
  known: number,
  version: number,
  owner: boolean,
  body: string,
  ignored: boolean,
): Turn {
  const blocked = ignored || !body.trim() || body === "[Empty transcript turn]" || sensitive(body)
  return {
    id,
    observed,
    known,
    version,
    owner,
    blocked,
    digest: blocked ? "" : quote(body),
    length: blocked ? 0 : body.trim().length,
  }
}

// Check each candidate against a real attributed utterance. The lens supplies
// interpretation only. Transcripts and speaker labels never enter checkpoints.
export class WaveEvidence {
  config: Config
  memory: MemoryStore
  store: Store
  intake?: Intake
  next = 0
  constructor(store: Store, memory: MemoryStore, config: Config) {
    this.config = waveBinding.parse(config)
    this.store = store
    this.memory = memory
  }
  valid(c: Commitment) {
    if (c.source !== "wave") return true
    const proof = this.store.get<Attestation>("wave-proof", c.ref)
    return !!(
      proof?.valid &&
      proof.version === c.version &&
      proof.digest === quote(c.acceptance) &&
      proof.accepted === key(c)
    )
  }
  // A still-open commitment can outlive the normal transcript and lens
  // windows. Revisit its one original and current interpretation together.
  // Absence, stale coverage or an unlinked classification cannot prove it.
  async recheck(c: Commitment, signal: AbortSignal) {
    if (c.source !== "wave") return true
    const p = this.store.get<Attestation>("wave-proof", c.ref)
    if (!p?.assessment || !this.valid(c)) return false
    const now = this.store.clock.now()
    if (!p.locator) {
      const backup = this.store.get<Session>("wave-backup", p.session)
      const t = backup?.turns[c.ref]
      if (
        !backup ||
        backup.blocked ||
        now - backup.known > 7 * day ||
        !t?.owner ||
        t.blocked ||
        t.version !== p.version ||
        t.digest !== p.digest
      )
        return false
      const page = await this.memory.lens(this.config.commitments, 100, signal)
      if (page.row_count !== page.rows.length) return false
      return this.checkRows(c, p, page.rows, now, signal)
    }
    const locator = time.parse(p.locator)
    const view = waveBinding.parse(this.config).commitments
    const statement =
      "SELECT t.external_id AS utterance,t.thread_external_id AS session,t.content AS words," +
      " t.person_handle AS speaker,t.fields->>'ignore_reason' AS ignored,r.fields->>'ignore_reason' AS session_ignored," +
      " t.happened_at AS spoken,t.ingested_at AS learned,t.version AS original_version," +
      " l.id,l.table_name,l.version,l.row_status,l.superseded_by,l.generated,l.unsupported,l.confidence," +
      " l.source_message_ids,l.created_at,l.updated_at,l.subject,l.record,l.data" +
      " FROM api.messages AS t JOIN api.messages AS r ON r.channel='recordings.wave'" +
      " AND r.external_id=t.thread_external_id JOIN api.lens_" +
      view +
      " AS l ON t.id=ANY(l.source_message_ids)" +
      " WHERE t.channel='transcripts.wave' AND t.id=" +
      locator +
      " LIMIT 13"
    const page = await this.memory.reader.json(
      "v1/sql",
      { signal, body: { statement, row_cap: 13 } },
      z.object({
        rows: z.array(z.record(z.string(), z.unknown())).min(1).max(12),
        truncated: z.literal(false).optional(),
      }),
    )
    for (const raw of page.rows) {
      const r = z
        .object({
          session: label,
          utterance: label,
          words: text,
          ignored: z.null(),
          session_ignored: z.null(),
          speaker: label,
          spoken: stamp,
          learned: stamp,
          original_version: time,
        })
        .parse(raw)
      if (
        stampID(r.session) !== p.session ||
        turnID(r.session, r.utterance) !== c.ref ||
        r.speaker !== this.config.ownerHandle ||
        quote(r.words) !== p.digest ||
        r.original_version !== c.version ||
        Date.parse(r.spoken) !== c.observed ||
        Date.parse(r.learned) > c.known
      )
        return false
    }
    return this.checkRows(c, p, page.rows, now, signal)
  }
  private checkRows(c: Commitment, p: Attestation, rows: unknown[], at: number, signal: AbortSignal) {
    const interpretations = rows
      .flatMap((raw) => {
        const m = projectRow(this.config.commitments, "wave", raw)
        const value = claim.parse(m.value)
        if (turnID(value.session, value.utterance) !== c.ref) return []
        requireThat(!p.locator || m.sources.includes(p.locator), "partial")
        const known = Math.max(value.known, m.available)
        const confidence = Math.min(value.confidence, m.confidence)
        return [{ known, assessment: key({ ...value, confidence, known: undefined }) }]
      })
      .sort((a, b) => b.known - a.known)
    const latest = interpretations[0]
    const review = this.store.get<Review>("wave-review", c.ref)
    if (
      !latest ||
      latest.known < c.known ||
      latest.known > at ||
      p.at > at ||
      signal.aborted ||
      !this.valid(c) ||
      key(this.store.get("wave-proof", c.ref)) !== key(p) ||
      (review &&
        (review.version > c.version ||
          (review.version === c.version && (review.known > latest.known || review.rejected))))
    )
      return false
    const rejected = interpretations.some((i) => i.known === latest.known && i.assessment !== p.assessment)
    // A precise read may see a later withdrawal outside the recent scan.
    // Preserve that observation so an older page cannot revive the reminder.
    this.store.tx(() => {
      this.store.put("wave-review", c.ref, {
        version: c.version,
        known: latest.known,
        rejected,
      } satisfies Review)
      if (rejected) this.withdraw(c.ref, p, at)
    })
    return !rejected
  }
  private withdraw(ref: string, p: Attestation, at: number) {
    this.store.tx(() => {
      this.store.put("wave-proof", ref, { ...p, at, valid: false }, { group: p.session, status: "retracted" })
      const head = this.store.get<Head>("intake-head", headID({ source: "wave", ref }))
      if (head && !head.withdrawn && this.store.get("intake", head.id)) this.intake?.invalidate(head.id)
    })
  }
  private retract(session: string, live: Session, at: number) {
    for (const item of this.store.rows<Attestation>("wave-proof", { group: session })) {
      const p = item.data,
        t = live.turns[item.id]
      if (at < p.at || !p.valid) continue
      if (
        live.blocked ||
        (t && (t.blocked || !t.owner || t.version !== p.version || t.digest !== p.digest)) ||
        (!t && Object.keys(live.turns).length === live.total && live.version >= p.version)
      ) {
        this.withdraw(item.id, p, at)
      }
    }
  }
  fallback(body: unknown) {
    const r = recording.parse(body),
      now = this.store.clock.now(),
      id = stampID(r.session)
    requireThat(r.recorded <= r.known && r.known <= now && now - r.known <= 7 * day, "expired")
    const lines =
      typeof r.transcript === "string"
        ? [
            {
              id: r.utterance ?? r.session + ":0",
              speaker: r.speaker,
              verified: r.verified,
              at: r.recorded,
              text: r.transcript,
              ignored: false,
            },
          ]
        : Array.isArray(r.transcript)
          ? r.transcript
          : r.transcript.utterances
    const snapshot: Session = {
      version: r.version,
      recorded: r.recorded,
      known: r.known,
      total: lines.length,
      blocked: !!r.ignored,
      turns: {},
    }
    for (const l of lines) {
      const ref = turnID(r.session, l.id)
      requireThat(l.at >= r.recorded && l.at <= r.known && !snapshot.turns[ref], "conflict")
      snapshot.turns[ref] = turnRecord(
        ref,
        l.at,
        r.known,
        r.version,
        l.verified === true && l.speaker === this.config.ownerHandle,
        l.text,
        !!l.ignored,
      )
    }
    const old = this.store.get<Session>("wave-backup", id)
    if (old && old.version >= r.version) {
      requireThat(old.version > r.version || key(old) === key(snapshot), "conflict")
      return { accepted: false }
    }
    requireThat(!old || r.known >= old.known, "conflict")
    this.store.tx(() => {
      this.store.put("wave-backup", id, snapshot, { due: now + 7 * day })
      this.retract(id, snapshot, r.known)
    })
    this.next = 0
    return { accepted: true }
  }
  async primary(from: number, through: number, signal: AbortSignal): Promise<Page> {
    const a = iso(from),
      b = iso(through)
    const statement = `WITH current_records AS NOT MATERIALIZED (
      SELECT id,channel,external_id,thread_external_id,version,ingested_at,happened_at,fields,person_handle,content FROM api.message_versions AS m
      WHERE channel IN ('transcripts.wave','recordings.wave') AND ingested_at<='${b}' AND happened_at<='${b}'
      AND NOT EXISTS (SELECT 1 FROM api.message_versions AS n WHERE n.channel=m.channel AND n.external_id=m.external_id
        AND n.version>m.version AND n.ingested_at<='${b}')
    ), sessions AS (
      SELECT r.* FROM current_records r WHERE r.channel='recordings.wave' AND
      (r.happened_at>='${a}' OR r.ingested_at>='${a}' OR EXISTS (
        SELECT 1 FROM current_records t WHERE t.channel='transcripts.wave' AND t.thread_external_id=r.external_id
        AND (t.ingested_at>='${a}' OR t.happened_at>='${a}')))
    ) SELECT r.external_id AS session,r.external_id AS ref,r.happened_at AS recorded,
      r.version,r.ingested_at AS known,r.fields->>'ignore_reason' AS ignored,(r.fields->>'turn_count')::int AS total,
      t.id AS turn_id,t.external_id AS turn,t.happened_at AS turn_time,t.ingested_at AS turn_known,t.version AS turn_version,
      t.person_handle AS speaker,t.content AS quote,t.fields->>'ignore_reason' AS turn_ignored
      FROM sessions r LEFT JOIN current_records t ON t.channel='transcripts.wave' AND t.thread_external_id=r.external_id
      ORDER BY r.happened_at DESC,r.external_id,t.happened_at,t.external_id LIMIT 2001`
    const result = await this.memory.reader.json(
      "v1/sql",
      { signal, body: { statement, row_cap: 2001 } },
      response,
    )
    const sessions = new Map<string, Session>()
    let partial = !!result.truncated || result.rows.length > 2000
    for (const r of result.rows.slice(0, 2000)) {
      const rid = stampID(r.session),
        recorded = Date.parse(r.recorded),
        known = Date.parse(r.known)
      requireThat(recorded <= known && known <= through && r.session === r.ref, "partial")
      const item: Session = sessions.get(rid) ?? {
        recorded,
        known,
        version: r.version,
        total: r.total ?? 0,
        blocked: !!r.ignored,
        turns: {},
      }
      sessions.set(rid, item)
      if (!r.turn) continue
      if (!r.turn_id || !r.turn_time || !r.turn_known || !r.turn_version || !r.quote) {
        partial = true
        continue
      }
      const at = Date.parse(r.turn_time),
        seen = Date.parse(r.turn_known),
        id = turnID(r.session, r.turn)
      requireThat(!item.turns[id] && at <= seen && seen <= through, "partial")
      item.turns[id] = turnRecord(
        id,
        at,
        seen,
        r.turn_version,
        r.speaker === this.config.ownerHandle,
        r.quote,
        !!r.turn_ignored,
      )
      item.turns[id].locator = r.turn_id
    }
    return { sessions, partial }
  }
  async coverage(from: number, through: number, signal: AbortSignal) {
    requireThat(
      Number.isSafeInteger(from) &&
        Number.isSafeInteger(through) &&
        from < through &&
        through <= this.store.clock.now(),
    )
    const primary = await this.primary(from, through, signal).catch(() => undefined)
    const sessions = primary?.sessions ?? new Map<string, Session>()
    let usedBackup = false
    for (const { data, id } of this.store.rows<Session>("wave-backup")) {
      if (data.known > through || data.recorded > through || (data.known < from && data.recorded < from))
        continue
      const live = sessions.get(id)
      if (live?.blocked) continue
      if (!live) {
        sessions.set(id, data)
        usedBackup = true
        continue
      }
      // A stale secondary copy must never overwrite a correction, an
      // ignored utterance or a new attribution in the primary stream.
      if (data.blocked && data.known >= live.known) {
        live.blocked = true
        continue
      }
      if (Object.keys(live.turns).length >= live.total && live.total > 0) continue
      for (const [ref, t] of Object.entries(data.turns)) {
        if (!live.turns[ref] && data.known >= live.known && !data.blocked) {
          live.turns[ref] = t
          usedBackup = true
        }
      }
    }
    const turns = new Map<string, Turn>()
    let missing = false,
      recordings = 0,
      characters = 0
    for (const [ref, item] of sessions) {
      this.retract(ref, item, through)
      if (item.blocked) continue
      recordings++
      if (!Object.keys(item.turns).length || Object.keys(item.turns).length !== item.total) missing = true
      for (const turn of Object.values(item.turns)) {
        if (turn.blocked) continue
        characters += turn.length
        turns.set(turn.id, turn)
      }
    }
    const investigate = recordings > 0 && (characters < 1000 || missing)
    const state =
      !primary && !recordings
        ? "unavailable"
        : investigate || primary?.partial || !primary
          ? "partial"
          : "fresh"
    return { turns, characters, state, investigate, recordings, usedBackup }
  }
  async refresh(from: number, through: number, signal: AbortSignal) {
    const { intake, store } = this
    requireThat(intake, "missing-capability")
    const [coverage, lens] = await Promise.all([
      this.coverage(from, through, signal),
      this.memory.lens(this.config.commitments, 100, signal).catch(() => undefined),
    ])
    requireThat(!signal.aborted, "cancelled")
    const { turns, characters, investigate, recordings, usedBackup } = coverage
    const prior = store.get<{ investigate: boolean }>("wave-status", "last")
    if (investigate && !prior?.investigate)
      store.metric("wave", "transcript-check", { recordings, characters })
    store.put("wave-status", "last", { at: through, investigate, recordings, characters, usedBackup })
    const ids = new Set<string>()
    let partial = !lens || lens.rows.length !== lens.row_count
    // A later attribution review can withdraw a promise even if nobody
    // edited the underlying transcript. Resolve conflicting rows before
    // accepting any work, independently of the order of a lens page.
    const claims = new Map<string, { row: z.output<typeof claim>; source: Turn; conflict: boolean }>()
    for (const row of lens?.rows ?? []) {
      let meta
      try {
        meta = projectRow(this.config.commitments, "wave", row)
      } catch {
        partial = true
        continue
      }
      const parsed = claim.safeParse(meta.value)
      if (!parsed.success) {
        partial = true
        continue
      }
      const c = parsed.data
      c.known = Math.max(meta.available, c.known)
      c.confidence = Math.min(meta.confidence, c.confidence)
      if (c.known > through || c.known < from) continue
      const ref = turnID(c.session, c.utterance),
        source = turns.get(ref)
      if (
        !source ||
        !source.owner ||
        (source.locator !== undefined && !meta.sources.includes(source.locator)) ||
        source.version !== c.version ||
        source.known > c.known ||
        source.digest !== quote(c.acceptance)
      ) {
        partial = true
        continue
      }
      const old = claims.get(ref)
      if (!old || c.known > old.row.known) claims.set(ref, { row: c, source, conflict: false })
      else if (old.row.known === c.known && key(old.row) !== key(c)) old.conflict = true
    }
    for (const [ref, { row: c, source, conflict }] of claims) {
      const prior = store.get<Attestation>("wave-proof", ref)
      const assessment = key({ ...c, known: undefined })
      const review = store.get<Review>("wave-review", ref)
      if (
        (prior &&
          (prior.at > through ||
            prior.version > source.version ||
            (prior.version === source.version && (prior.known ?? 0) > c.known))) ||
        (review &&
          (review.version > source.version ||
            (review.version === source.version &&
              (review.known > c.known || (review.known === c.known && review.rejected)))))
      ) {
        partial = true
        continue
      }
      const same = prior?.version === source.version
      const changed = same && !!prior.assessment && prior.assessment !== assessment
      if (
        conflict ||
        changed ||
        !c.accepted ||
        c.quoted ||
        !c.resolvedIdentity ||
        c.confidence < 0.9 ||
        c.groupSize > 6
      ) {
        store.tx(() => {
          store.put("wave-review", ref, {
            version: source.version,
            known: c.known,
            rejected: true,
          } satisfies Review)
          if (same && prior.valid) this.withdraw(ref, prior, through)
        })
        if (conflict || changed) partial = true
        continue
      }
      const actor = intake.runtime.settings.profile.principalRef
      const accepted: Commitment = {
        ref,
        actor,
        principal: actor,
        source: "wave",
        version: source.version,
        observed: source.observed,
        known: same && prior.assessment === assessment ? (prior.known ?? c.known) : c.known,
        topic: c.topic,
        occasion: c.occasion,
        counterparty: c.counterparty,
        acceptance: c.acceptance,
        action: c.action,
        confidence: c.confidence,
        due: c.due,
        waitingOn: c.waitingOn,
        accepted: true,
        remind: c.remind,
      }
      const id = store.tx(() => {
        if (
          prior &&
          (prior.at > through ||
            prior.version > source.version ||
            (prior.version === source.version && (!prior.valid || prior.accepted !== key(accepted))))
        )
          return
        const id = intake.add(accepted)
        if (id) {
          const session = stampID(c.session)
          const p: Attestation = {
            locator: source.locator,
            accepted: key(accepted),
            known: accepted.known,
            assessment,
            version: source.version,
            digest: source.digest,
            at: through,
            session,
            valid: true,
          }
          store.put("wave-review", ref, {
            version: source.version,
            known: c.known,
            rejected: false,
          } satisfies Review)
          store.put("wave-proof", ref, p, { group: session, status: "verified" })
        }
        return id
      })
      if (id) ids.add(id)
      else partial = true
    }
    return { ids, state: partial ? "partial" : coverage.state, recordings, characters, usedBackup }
  }
  async poll() {
    const now = this.store.clock.now()
    if (now < this.next) return
    this.next = now + 15 * minute
    await bounded(12000, (s) => this.refresh(now - 25 * hour, now, s)).catch(() => {
      this.next = now + minute
      this.store.metric("wave", "unverified")
    })
  }
  async report(q: Coverage, signal: AbortSignal, resolve: ResolutionPort) {
    const { state, ids } = await this.refresh(
      Math.min(q.windows.wave?.through ?? q.uncovered?.wave ?? q.from, q.through - 25 * hour),
      q.through,
      signal,
    )
    const stories: Story[] = []
    const feed: Feed = {
      id: "wave",
      label: "Wave",
      section: "loose-ends",
      checked: q.through,
      asOf: q.through,
      maxAge: day,
      state: state === "fresh" ? "fresh" : state === "unavailable" ? "unavailable" : "partial",
    }
    for (const id of ids) {
      const track = this.store.get<{ item: Commitment; resolution?: unknown; reminded?: boolean }>(
        "intake",
        id,
      )
      if (!track || track.resolution || track.reminded) continue
      const c = track.item
      if (c.source !== "wave" || !this.valid(c) || c.known > q.through || c.observed > q.through) continue
      const check = await resolve(c, signal).catch(() => undefined)
      if (
        !check?.complete ||
        check.through < c.known ||
        check.through > q.through ||
        q.through - check.through > 5 * minute
      ) {
        feed.state = "partial"
        continue
      }
      if (!this.valid(c) || key(this.store.get("intake", id)) !== key(track)) {
        feed.state = "partial"
        continue
      }
      if (isResolved(c, check)) continue
      const card =
        c.counterparty +
        " · " +
        c.action +
        (c.due
          ? " · " +
            new Intl.DateTimeFormat("en-US", {
              timeZone: this.intake!.runtime.settings.profile.timeZone,
              weekday: "short",
              hour: "numeric",
              minute: "2-digit",
            }).format(c.due)
          : "")
      stories.push({
        source: "wave",
        ref: c.ref,
        rev: c.version,
        kind: "promise",
        subject: id,
        facts: { action: c.action, when: c.due ?? 0 },
        deadline: c.due,
        reminder: c.remind,
        card,
        section: "loose-ends",
        priority: 75,
        identityVerified: true,
        known: c.known,
        observed: c.observed,
      })
    }
    return { feed, stories }
  }
}
