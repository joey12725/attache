import { bounded, day, excerpt, key, minute, requireThat, sensitive, zoned } from "../core/util.ts"
import type { Store } from "../core/store.ts"
import { Memory, type MemoryRecord } from "./service.ts"

export type Adjustment = {
  occasion: string | number
  context: string
  settled: string
  actor: string
  once?: boolean
  verified?: boolean
  accidental?: boolean
  at?: number
  knownAt?: number
  ref?: string
  revision?: number
  explicit?: boolean
}
// The default is a proposal. Calling this function cannot cause an effect.
export function adjusted(initial: string, context: string, history: Adjustment[], when = Infinity) {
  const occasions = new Map<string, Adjustment>()
  for (const item of history) {
    if (
      item.context !== context ||
      item.actor !== "owner" ||
      item.once ||
      item.accidental ||
      item.verified === false ||
      !item.settled.trim() ||
      (item.at ?? 0) >= when ||
      (item.knownAt ?? 0) > when
    )
      continue
    const index = String(item.occasion)
    const old = occasions.get(index)
    if (
      !old ||
      (old.at ?? 0) < (item.at ?? 0) ||
      ((old.at ?? 0) === (item.at ?? 0) && (old.revision ?? 0) <= (item.revision ?? 0))
    ) {
      occasions.delete(index)
      occasions.set(index, item)
    }
  }
  const ordered = [...occasions.values()].sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
  const last = ordered.at(-1),
    before = ordered.at(-2)
  const explicit = ordered.findLast((x) => x.explicit)
  const evidence = explicit
    ? [explicit]
    : before && last && before.settled === last.settled
      ? [before, last]
      : []
  return {
    value: evidence[0]?.settled ?? initial,
    changed: !!evidence.length && initial !== evidence[0].settled,
    basis: evidence.map((x) => x.ref ?? String(x.occasion)),
  }
}
export type Pass = {
  ref: string
  subject: string
  scope: string
  actor: string
  observed: number
  known: number
  kind: "stop" | "conditional" | "one-off" | "reversal"
  reason?: string
  blockers: string[]
  occasion?: string
  expires?: number
  reverses?: string
  attributed: boolean
  quoted?: boolean
}
export type Change = {
  condition: string
  ref: string
  cleared: boolean
  observed: number
  known: number
  expires: number
}
export function disposition(
  history: Pass[],
  subject: string,
  scope: string,
  occasion: string,
  changes: Change[],
  now: number,
) {
  const relevant = history
    .filter(
      (p) =>
        p.actor === "owner" &&
        p.attributed &&
        !p.quoted &&
        p.ref &&
        p.subject === subject &&
        (p.scope === scope || p.scope === "*") &&
        p.observed <= now &&
        p.known <= now,
    )
    .sort((a, b) => a.observed - b.observed || a.known - b.known)
  const active = new Map<string, Pass>()
  for (const p of relevant) {
    if (p.kind === "reversal") {
      if (p.reverses && active.get(p.reverses)?.scope === p.scope) active.delete(p.reverses)
    } else if (p.kind === "stop" || (p.expires ?? Infinity) > now) active.set(p.ref, p)
  }
  const passes = [...active.values()]
  if (passes.some((x) => x.kind === "stop")) return { state: "stop" as const, refs: [] }
  if (passes.some((x) => x.kind === "one-off" && x.occasion === occasion))
    return { state: "once" as const, refs: [] }
  const conditional = passes.filter((x) => x.kind === "conditional")
  if (!conditional.length) return { state: "open" as const, refs: [] }
  const refs: string[] = []
  for (const p of conditional) {
    if (!p.blockers.length) return { state: "closed" as const, refs: [] }
    for (const condition of p.blockers) {
      const update = changes
        .filter(
          (x) => x.condition === condition && x.known <= now && x.observed <= now && x.observed > p.observed,
        )
        .sort((a, b) => b.observed - a.observed || b.known - a.known)[0]
      if (!update?.ref || !update.cleared || update.expires <= now)
        return { state: "closed" as const, refs: [] }
      refs.push(update.ref)
    }
  }
  return {
    state: "reconsider" as const,
    decision: key(
      subject,
      scope,
      conditional.map((x) => x.ref),
    ),
    refs,
  }
}
export type Feedback = {
  ref: string
  revision: number
  result: string
  resultVersion: number
  owner: string
  domain: string
  feature: string
  audience: string
  context: string
  entity?: string
  positive: boolean
  explicit: boolean
  confidence: number
  observed: number
  known: number
  expires?: number
  reverses?: string
}
export type Interest = Pick<Feedback, "owner" | "domain" | "audience" | "context" | "entity">
type Rerank = {
  maxMicros: number
  run: (
    interest: Interest,
    rows: Feedback[],
    signal: AbortSignal,
  ) => Promise<{ refs: string[]; micros: number }>
}
export function selectFeedback(rows: Feedback[], query: Interest, now: number) {
  const latest = new Map<string, Feedback>()
  for (const f of rows) {
    if (
      f.owner !== query.owner ||
      f.audience !== query.audience ||
      f.domain !== query.domain ||
      !f.result ||
      !f.resultVersion ||
      f.known > now ||
      f.observed > now ||
      !f.feature.trim() ||
      sensitive(f.feature)
    )
      continue
    if ((latest.get(f.ref)?.revision ?? -1) < f.revision) latest.set(f.ref, f)
  }
  const reversed = new Set([...latest.values()].map((x) => x.reverses))
  const score = (f: Feedback) =>
    Number(f.explicit) * 12 +
    Number(f.context === query.context) * 4 +
    Number(!!query.entity && query.entity === f.entity) * 4 +
    f.confidence +
    Math.exp(-(now - f.observed) / (90 * day))
  return [...latest.values()]
    .filter(
      (f) =>
        !reversed.has(f.ref) &&
        (f.expires ?? Infinity) > now &&
        (!f.entity || f.entity === query.entity) &&
        (f.context === "*" || f.context === query.context),
    )
    .sort((a, b) => score(b) - score(a) || b.observed - a.observed)
    .slice(0, 40)
}
type Meter = { projected: number; realized: number; unsettled: number }
export class Learning {
  memory: Memory
  store: Store
  zone: string
  budget: number
  constructor(memory: Memory, zone: string, monthly = 1) {
    this.memory = memory
    this.store = memory.store
    this.zone = zone
    this.budget = Math.max(0, Math.min(1, monthly)) * 1_000_000
  }
  record(record: MemoryRecord, attrs: Feedback | Pass | Adjustment) {
    requireThat(
      record.id &&
        record.actor &&
        record.visibility === "private" &&
        record.known >= record.observed &&
        record.confidence >= 0.8,
    )
    if ("feature" in attrs)
      requireThat(
        record.kind === "feedback" &&
          record.actor === attrs.owner &&
          attrs.result &&
          attrs.resultVersion &&
          attrs.ref === record.id,
      )
    else if ("blockers" in attrs)
      requireThat(
        record.kind === "decision" &&
          attrs.attributed &&
          !attrs.quoted &&
          attrs.actor === "owner" &&
          attrs.ref === record.id,
      )
    else
      requireThat(
        record.kind === "adjustment" &&
          attrs.actor === "owner" &&
          attrs.verified === true &&
          attrs.ref === record.id &&
          !attrs.accidental &&
          !attrs.once,
      )
    this.memory.invalidate(record.id)
    return this.memory.remember({ ...record, channel: "attache.learning", attributes: { ...attrs } })
  }
  reconsider(history: Pass[], subject: string, scope: string, occasion: string, changes: Change[]) {
    const answer = disposition(history, subject, scope, occasion, changes, this.store.clock.now())
    if (
      answer.state === "reconsider" &&
      !this.store.add("reconsidered", answer.decision, { refs: answer.refs })
    )
      return { state: "considered" as const, refs: [] }
    return answer
  }
  month() {
    return zoned(this.store.clock.now(), this.zone).toPlainDate().toPlainYearMonth().toString()
  }
  meter(month = this.month()): Meter {
    return this.store.get<Meter>("feedback-cost", month) ?? { projected: 0, realized: 0, unsettled: 0 }
  }
  async feedback(query: Interest, rows: Feedback[], rank?: Rerank, signal?: AbortSignal) {
    const now = this.store.clock.now(),
      items = selectFeedback(rows, query, now)
    if (!items.length) return []
    const digest = key(
      query,
      items.map((x) => [x.ref, x.revision]),
    )
    const cache = this.store.get<{ refs: string[]; expires: number }>("projection", digest)
    let refs = cache && cache.expires > now ? cache.refs : undefined
    const contrary = items.find((x) => x.positive !== items[0].positive && x.feature === items[0].feature)
    if (
      !refs &&
      !contrary &&
      rank &&
      !signal?.aborted &&
      Number.isSafeInteger(rank.maxMicros) &&
      rank.maxMicros > 0
    ) {
      const month = this.month()
      const reserved = this.store.tx(() => {
        const m = this.meter(month)
        if (m.realized + m.unsettled + rank.maxMicros > this.budget) return false
        m.projected += rank.maxMicros
        m.unsettled += rank.maxMicros
        this.store.put("feedback-cost", month, m)
        return true
      })
      if (reserved) {
        try {
          const result = await bounded(250, (s) => rank.run(query, items, s), signal)
          requireThat(Number.isSafeInteger(result.micros) && result.micros >= 0)
          const m = this.meter(month)
          m.realized += result.micros
          m.unsettled -= rank.maxMicros
          this.store.put("feedback-cost", month, m)
          refs = result.refs.filter((r) => items.some((x) => x.ref === r))
          const expires = now + 15 * minute
          this.store.put(
            "projection",
            digest,
            { refs, dependencies: items.map((x) => x.ref), expires },
            { due: expires },
          )
        } catch {
          // An unreported bill consumes the reservation until independently reconciled.
          this.store.metric(month, "feedback-fallback")
        }
      }
    }
    const sorted = refs?.flatMap((id) => items.filter((x) => x.ref === id)) ?? []
    const unique = [...new Set([items[0], ...(contrary ? [contrary] : []), ...sorted, ...items])]
    return unique.slice(0, 5).map((x) => ({
      ref: x.ref,
      result: x.result,
      positive: x.positive,
      explicit: x.explicit,
      feature: excerpt(x.feature, 240),
    }))
  }
  predict(domain: string, ref: string, version: number, positive: boolean) {
    const id = key(domain, ref, version)
    this.store.add(
      "taste",
      id,
      { domain, positive, at: this.store.clock.now() },
      { group: domain, status: "predicted", due: this.store.clock.now() + 90 * day },
    )
    return id
  }
  label(
    id: string,
    actor: string,
    response: "like" | "reuse" | "complete" | "dislike" | "skip" | "silent" | "unplayed",
    at: number,
  ) {
    const row = this.store.get<{ domain: string; at: number; positive: boolean; actual?: boolean }>(
      "taste",
      id,
    )
    if (
      !row ||
      actor !== "owner" ||
      at < row.at ||
      at > this.store.clock.now() ||
      row.actual !== undefined ||
      ["skip", "silent", "unplayed"].includes(response)
    )
      return false
    this.store.put(
      "taste",
      id,
      { ...row, actual: response !== "dislike", known: at },
      { group: row.domain, status: "labeled", due: at + 90 * day },
    )
    return true
  }
  calibration(domain: string) {
    const labels = this.store
      .rows<{ positive: boolean; actual: boolean; known: number }>("taste", {
        group: domain,
        status: "labeled",
      })
      .map((x) => x.data)
      .sort((a, b) => b.known - a.known)
      .slice(0, 20)
    const correct = labels.filter((x) => x.positive === x.actual).length
    return { total: labels.length, correct, reduceQuestions: labels.length === 20 && correct >= 17 }
  }
}
