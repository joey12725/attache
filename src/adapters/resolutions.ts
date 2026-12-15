import { z } from "zod"
import { iso, key, minute, requireThat, sensitive, sha } from "../core/util.ts"
import type { Store } from "../core/store.ts"
import type { Commitment, Intake, Resolution, ResolutionPort } from "../work/intake.ts"
import { headID, type Head, type Tracking, type IntakeRecord } from "../work/commitment-state.ts"
import { readChannels, type channelCatalog } from "./channels.ts"
import type { Http } from "./http.ts"

const name = z
  .string()
  .trim()
  .min(1)
  .max(180)
  .refine((v) => !sensitive(v) && !/[\p{Cc}\p{Cf}]/u.test(v))
const id = z.int().positive()
const hash = z.string().regex(/^[a-f0-9]{32}$/)
const thread = z
  .object({
    plugin: z.string().regex(/^[a-z][a-z0-9_-]{0,60}$/),
    channel: z
      .string()
      .regex(/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*){1,5}$/)
      .max(100),
    thread: z
      .string()
      .min(1)
      .max(320)
      .refine((x) => !sensitive(x) && !/['\\\p{Cc}\p{Cf}]/u.test(x)),
  })
  .strict()
type Feed = z.output<typeof thread>
const contact = z.object({ person: name, handle: name, threads: z.array(thread).min(1).max(12) }).strict()
const distinct = (s: unknown[]) => new Set(s).size === s.length
const feedId = (v: Pick<Feed, "channel" | "thread">) => key(v.channel, v.thread)
export const confirmationBinding = z
  .object({
    ownerHandle: name,
    people: z.array(contact).min(1).max(200),
  })
  .strict()
  .refine(
    (x) =>
      distinct([x.ownerHandle, ...x.people.map((p) => p.handle)]) &&
      distinct(x.people.map((p) => p.person)) &&
      distinct(x.people.flatMap((p) => p.threads.map(feedId))),
  )
type Config = z.output<typeof confirmationBinding>
export function verifyThreads(cfg: Config, catalog: z.output<typeof channelCatalog>) {
  for (const b of cfg.people.flatMap((p) => p.threads)) {
    const matches = catalog.filter((c) => c.name === b.channel)
    requireThat(
      matches.length === 1 && matches[0].plugin === b.plugin && matches[0].record_kind === "life_event",
      "auth",
    )
  }
}
const page = z
  .object({ version: z.literal(1), after: z.int().nonnegative().default(0), limit: id.max(50).default(25) })
  .strict()
const source = z.object({
  id,
  version: id,
  channel: z.string(),
  thread_external_id: z.string(),
  person_handle: name,
  happened_at: z.iso.datetime({ offset: true }),
  ingested_at: z.iso.datetime({ offset: true }),
  content: z
    .string()
    .min(1)
    .max(120000)
    .refine((s) => !!s.trim()),
  conversation: z.enum(["dm", "direct"]).nullable(),
  precision: z.literal("exact").nullable(),
  direction: z.enum(["incoming", "outgoing"]).nullable(),
  ignored: z.null(),
  deleted: z.enum(["false", "0"]).nullable(),
})
const selection = z
  .object({
    id,
    version: id,
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    kind: z.enum(["answered", "cancelled", "fulfilled", "unrelated"]),
    explicit: z.boolean(),
    quoted: z.boolean(),
  })
  .strict()
const check = z
  .object({
    version: z.literal(1),
    request: hash,
    revision: hash,
    through: id,
    coverage: z
      .array(z.object({ feed: hash, from: id, through: id, complete: z.literal(true) }).strict())
      .min(1)
      .max(12),
    rows: z.array(selection).max(200),
  })
  .strict()
type Check = z.output<typeof check>
type Snapshot = { revision: string; through: number; digest: string; rows: Resolution[] }
const absent = () => ({ through: 0, complete: false, rows: [] })
const workId = (c: Commitment) => key("obligation", c.principal, c.counterparty, c.topic, c.occasion)

// A resolver can see the natural keys for specifically configured relationships.
// It supplies interpretations and coverage. Source identity, the latest revision,
// the actual words and the absence of omitted rows are checked independently.
export class ConfirmationChecks {
  store: Store
  reader: Http
  cfg: Config
  binding: string
  client: string
  constructor(store: Store, reader: Http, input: Config, client: string) {
    this.store = store
    this.reader = reader
    this.cfg = confirmationBinding.parse(input)
    this.client = client
    this.binding = key(reader.base.href, this.cfg, client)
  }
  covers(person: string) {
    return this.cfg.people.some((p) => p.person === person)
  }
  private revision(c: Commitment) {
    return key(this.binding, c)
  }
  private valid(id: string, row: Tracking, intake: Intake) {
    const c = row.item
    const h = this.store.get<Head>("intake-head", headID(c))
    return (
      id === workId(c) &&
      this.covers(c.counterparty) &&
      h &&
      !h.withdrawn &&
      h.id === id &&
      h.version === c.version &&
      h.digest === key(c) &&
      intake.current?.(c) !== false
    )
  }
  pending(input: unknown, intake: Intake) {
    const { after, limit } = page.parse(input)
    const batch = this.store.rows<Tracking>("intake", { status: "pending", after, limit: 201 })
    const items = []
    let cursor = after
    for (const row of batch.slice(0, 200)) {
      cursor = row.seq
      const c = row.data.item
      if (!c || !this.valid(row.id, row.data, intake)) continue
      const person = this.cfg.people.find((p) => p.person === c.counterparty)!
      const previous = this.store.get<Snapshot>("confirmation", row.id)
      const revision = this.revision(c)
      items.push({
        request: row.id,
        revision,
        topic: c.topic,
        occasion: c.occasion,
        counterparty: c.counterparty,
        waitingOn: c.waitingOn === c.principal ? "owner" : "contact",
        from: c.observed,
        known: c.known,
        feeds: person.threads.map(feedId),
        checkedThrough: previous?.revision === revision ? previous.through : undefined,
      })
      if (items.length === limit) break
    }
    return { items, after: batch.some((r) => r.seq > cursor) ? cursor : undefined }
  }
  private async originals(c: Commitment, through: number, signal: AbortSignal) {
    const contact = this.cfg.people.find((p) => p.person === c.counterparty)
    requireThat(contact, "auth")
    verifyThreads(this.cfg, await readChannels(this.reader, signal))
    const clauses = contact.threads.map(
      (b) => "(channel='" + b.channel + "' AND thread_external_id='" + b.thread + "')",
    )
    const statement =
      "SELECT id,version,channel,thread_external_id,person_handle,happened_at,ingested_at,content," +
      " fields->>'conversation_kind' AS conversation,fields->>'time_precision' AS precision," +
      " fields->>'direction' AS direction, fields->>'ignore_reason' AS ignored, fields->>'is_deleted' AS deleted" +
      " FROM api.messages WHERE (" +
      clauses.join(" OR ") +
      ") AND happened_at>='" +
      iso(c.observed) +
      "' ORDER BY id LIMIT 201"
    const { rows } = await this.reader.json(
      "v1/sql",
      { body: { statement, row_cap: 201 }, signal },
      z.object({
        rows: z.array(source).max(200),
        truncated: z.literal(false).optional(),
      }),
    )
    requireThat(distinct(rows.map((r) => r.id)), "partial")
    return rows
      .map((r) => {
        const owner = r.person_handle === this.cfg.ownerHandle
        const feed = contact.threads.find((b) => b.channel === r.channel && b.thread === r.thread_external_id)
        const observed = Date.parse(r.happened_at),
          known = Date.parse(r.ingested_at)
        requireThat(
          feed &&
            (owner || r.person_handle === contact.handle) &&
            observed >= c.observed &&
            observed <= known &&
            known <= through &&
            (!r.direction || r.direction === (owner ? "outgoing" : "incoming")) &&
            (feed.plugin !== "beeper" ||
              (r.conversation === "dm" && r.precision === "exact" && !!r.direction)),
          "partial",
        )
        return {
          id: r.id,
          version: r.version,
          digest: sha(r.content),
          feed: feedId(feed),
          observed,
          known,
          actor: owner ? c.principal : c.counterparty,
        }
      })
      .sort((a, b) => a.id - b.id)
  }
  private async verify(c: Commitment, q: Check, signal: AbortSignal) {
    const contact = this.cfg.people.find((p) => p.person === c.counterparty)
    requireThat(
      contact &&
        q.coverage.length === contact.threads.length &&
        distinct(q.coverage.map((r) => r.feed)) &&
        contact.threads.every((b) =>
          q.coverage.some((r) => r.feed === feedId(b) && r.from <= c.observed && r.through === q.through),
        ),
      "partial",
    )
    const original = await this.originals(c, q.through, signal)
    requireThat(original.length === q.rows.length && distinct(q.rows.map((r) => r.id)), "partial")
    const rows: Resolution[] = []
    for (const m of original) {
      const verdict = q.rows.find((r) => r.id === m.id)
      requireThat(verdict && verdict.version === m.version && verdict.digest === m.digest, "conflict")
      if (verdict.kind === "unrelated") continue
      requireThat(
        verdict.explicit &&
          !verdict.quoted &&
          m.observed > c.observed &&
          (verdict.kind !== "answered" || m.actor === c.waitingOn),
        "auth",
      )
      rows.push({
        ref: key("confirmation", q.revision, m),
        actor: m.actor,
        topic: c.topic,
        occasion: c.occasion,
        observed: m.observed,
        known: m.known,
        verified: true,
        kind: verdict.kind,
      })
    }
    return { revision: q.revision, through: q.through, digest: key(original), rows }
  }
  async submit(input: unknown, intake: Intake, signal: AbortSignal) {
    const q = check.parse(input)
    const { store } = this
    const receipt = key(this.binding, q)
    const live = () => {
      const row = store.get<IntakeRecord>("intake", q.request)
      const now = store.clock.now()
      requireThat(
        row &&
          !row.resolution &&
          this.valid(q.request, row, intake) &&
          q.revision === this.revision(row.item),
        "conflict",
      )
      requireThat(q.through >= row.item.known && q.through <= now && now - q.through < 5 * minute, "expired")
      return row.item
    }
    if (store.get("confirmation-receipt", receipt)) return { accepted: true }
    const c = live()
    const verified = await this.verify(c, q, signal)
    requireThat(!signal.aborted, "cancelled")
    return store.tx(() => {
      if (store.get("confirmation-receipt", receipt)) return { accepted: true }
      live()
      const previous = store.get<Snapshot>("confirmation", q.request)
      requireThat(!previous || previous.revision !== q.revision || previous.through < q.through, "conflict")
      const due = q.through + 5 * minute
      store.put("confirmation", q.request, verified, { due })
      store.put("confirmation-receipt", receipt, true, { due })
      intake.invalidate(q.request)
      return { accepted: true }
    })
  }
  read: ResolutionPort = async (c, signal) => {
    const id = workId(c)
    const seen = this.store.get<Snapshot>("confirmation", id)
    const now = this.store.clock.now()
    if (!seen || seen.revision !== this.revision(c) || seen.through > now || now - seen.through >= 5 * minute)
      return absent()
    const originals = await this.originals(c, seen.through, signal)
    const at = this.store.clock.now()
    if (
      signal.aborted ||
      key(originals) !== seen.digest ||
      at < seen.through ||
      at - seen.through >= 5 * minute ||
      key(this.store.get("confirmation", id)) !== key(seen)
    )
      return absent()
    return { through: seen.through, complete: true, rows: seen.rows }
  }
}
