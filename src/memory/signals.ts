import { z } from "zod"
import { day, key, requireThat, sensitive } from "../core/util.ts"
import { adjusted, type Adjustment, type Pass, type Learning } from "./learning.ts"
import type { MemoryRecord } from "./service.ts"

const ref = z
  .string()
  .trim()
  .min(1)
  .max(110)
  .refine((s) => !sensitive(s) && !/\p{Cc}/u.test(s))
const time = z.int().nonnegative()
export const condition = z.string().regex(/^[a-z][a-z0-9_-]{0,39}:[a-z0-9._-]{1,65}$/)
const dates = { observed: time, known: time }
const base = { event: ref, ...dates }
const pass = z
  .object({
    ...base,
    subject: ref,
    scope: ref,
    kind: z.enum(["stop", "conditional", "one-off", "reversal"]),
    blockers: z.array(condition).max(12).default([]),
    reason: ref.optional(),
    occasion: ref.optional(),
    expires: time.optional(),
    reverses: ref.optional(),
  })
  .strict()
const adjustment = z
  .object({
    ...base,
    context: ref,
    occasion: ref,
    settled: ref,
    actor: ref,
    revision: z.int().positive(),
    action: z.enum(["manual", "explicit", "sync", "automatic", "temporary", "accidental"]),
    verified: z.boolean(),
  })
  .strict()

// Attributable decisions and observations come from separate authenticated
// paths. An observed preference cannot grant permission to act on it.
export class Signals {
  learning: Learning
  owner: string
  constructor(learning: Learning, owner: string) {
    this.learning = learning
    this.owner = owner
  }
  get store() {
    return this.learning.store
  }
  valid(input: { observed: number; known: number }) {
    requireThat(input.observed <= input.known && input.known <= this.store.clock.now(), "expired")
  }
  private save(record: MemoryRecord, attrs: Pass | Adjustment, commit: () => void) {
    const id = this.store.tx(() => {
      const pending = this.learning.memory.queue({ ...record, attributes: { ...attrs } })
      commit()
      return pending
    })
    return this.learning.memory.flush().then(() => ({
      reference: record.id,
      status: this.store.get("memory-receipt", id) ? "verified" : "pending",
    }))
  }
  private result(record: string, version: number) {
    return {
      reference: record,
      status: this.store.get("memory-receipt", key("attache.learning", record, version))
        ? "verified"
        : "pending",
    }
  }
  async decision(input: unknown) {
    const p = pass.parse(input)
    this.valid(p)
    const { subject, scope, kind } = p
    requireThat(
      (kind === "conditional") === p.blockers.length > 0 &&
        (kind === "reversal") === !!p.reverses &&
        (kind !== "one-off" || p.occasion) &&
        (kind !== "stop" || !p.expires) &&
        (p.expires === undefined || p.expires > p.observed),
      "bad-input",
    )
    const ref = key(this.owner, "decision", p.event)
    const prior = this.store.get<{ digest: string; pass: Pass }>("owner-pass", ref)
    if (prior) {
      requireThat(prior.digest === key(p), "conflict")
      return this.result(ref, 1)
    }
    if (p.reverses) {
      const original = this.store.get<{ pass: Pass }>("owner-pass", p.reverses)?.pass
      requireThat(
        original &&
          original.kind !== "reversal" &&
          original.subject === subject &&
          original.scope === scope &&
          original.observed <= p.observed &&
          original.known <= p.known,
        "conflict",
      )
    }
    const attrs: Pass = {
      ref,
      subject,
      scope,
      kind,
      observed: p.observed,
      known: p.known,
      occasion: p.occasion,
      blockers: p.blockers,
      actor: "owner",
      attributed: true,
      expires: p.expires,
      reverses: p.reverses,
      reason: p.reason,
    }
    const record: MemoryRecord = {
      id: ref,
      thread: key(this.owner, subject, scope),
      channel: "attache.learning",
      actor: this.owner,
      version: 1,
      confidence: 1,
      visibility: "private",
      observed: p.observed,
      known: p.known,
      kind: "decision",
      content: kind + " · " + subject + " · " + scope + (p.reason ? " · " + p.reason : ""),
    }
    return this.save(record, attrs, () => {
      const { reason: _, ...minimal } = attrs
      this.store.put("owner-pass", ref, { digest: key(p), pass: minimal }, { group: subject, due: p.expires })
    })
  }
  history(subject: string) {
    return this.store.rows<{ pass: Pass }>("owner-pass", { group: subject }).map((r) => r.data.pass)
  }
  async observe(source: string, input: unknown) {
    const a = adjustment.parse(input)
    this.valid(a)
    requireThat(a.context.startsWith(source + ":") && source && a.context.length > source.length + 1, "auth")
    const ref = key(this.owner, "adjustment", source, a.event)
    const eligible = a.verified && a.actor === this.owner && ["manual", "explicit"].includes(a.action)
    const prior = this.store.get<{ revision: number; digest: string; known: number; eligible: boolean }>(
      "adjustment-version",
      ref,
    )
    if (prior) {
      if (prior.revision === a.revision) {
        requireThat(prior.digest === key(a), "conflict")
        return prior.eligible ? this.result(ref, a.revision) : { status: "excluded" }
      }
      requireThat(a.revision > prior.revision && a.known >= prior.known, "conflict")
    }
    const due = a.known + 180 * day
    const commit = () => {
      this.store.put(
        "adjustment-version",
        ref,
        { revision: a.revision, digest: key(a), known: a.known, eligible },
        { due: due + day },
      )
      this.store.remove("adjustment", ref)
      this.learning.memory.invalidate(ref)
    }
    if (!eligible && !prior?.eligible) {
      this.store.tx(commit)
      return { status: "excluded" }
    }
    const attrs: Adjustment = {
      ref,
      revision: a.revision,
      actor: "owner",
      occasion: a.occasion,
      context: a.context,
      at: a.observed,
      knownAt: a.known,
      settled: eligible ? a.settled : "",
      verified: eligible,
      explicit: a.action === "explicit",
    }
    const record: MemoryRecord = {
      id: ref,
      thread: key(this.owner, a.context),
      channel: "attache.learning",
      actor: this.owner,
      version: a.revision,
      confidence: 1,
      visibility: "private",
      observed: a.observed,
      known: a.known,
      kind: "adjustment",
      deleted: !eligible,
      content: eligible ? a.context + " · " + a.settled : "Retracted observation",
    }
    const result = await this.save(record, attrs, () => {
      commit()
      if (eligible) this.store.put("adjustment", ref, attrs, { group: a.context, due })
    })
    return eligible ? result : { status: "excluded" }
  }
  recommend(context: string, initial: string) {
    const now = this.store.clock.now()
    const items = this.store
      .rows<Adjustment>("adjustment", { group: context })
      .filter((x) => x.due !== null && x.due > now)
      .map((x) => x.data)
    return adjusted(initial, context, items, now)
  }
  retract(ref: string) {
    this.store.remove("adjustment", ref)
    this.learning.memory.invalidate(ref)
  }
}
