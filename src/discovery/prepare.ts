import type { Run } from "../core/types.ts"
import type { Context, Runtime } from "../core/runtime.ts"
import { isVoice, revisionOf } from "../core/inbox.ts"
import type { Store } from "../core/store.ts"
import { bounded, key, requireThat, sensitive, token } from "../core/util.ts"

export type Scope = {
  principal: string
  audience: string
  subject: string
  revision: number
  place: string
  calendar: string
  source: string
}
export type Forecast = {
  question: string
  subject: string
  confidence: number
  refs: string[]
  expires: number
  dependencies: string[]
  cost: "cache" | "lookup" | "expensive"
  estimatedWait: number
  intent: string
}
type Result = { value: string; refs: string[]; validUntil: number; sourceVersion: string }
type Hit = { id: string; readyAt: number; askedAt: number; slot: number; prepareMs: number; expires: number }
type Receipt = Hit & { request: string; digest: string }
type Entry = {
  sample?: string
  scope: Scope
  answer: Result
  dependencies: string[]
  at: number
  slot: number
  elapsed: number
}
export type ReadOnly = {
  capability: "passive-read"
  read: (need: Forecast, signal: AbortSignal) => Promise<Result>
  fresh: (scope: Scope, answer: Result) => boolean
}
export function rankNeeds(scope: Scope, needs: Forecast[], now: number) {
  if (!["owner", "private"].includes(scope.audience) || !scope.principal || !scope.subject || !scope.source)
    return []
  const seen = new Set<string>()
  const score = (x: Forecast) =>
    x.confidence * Math.min(5000, x.estimatedWait) - (x.cost === "cache" ? 0 : 90)
  return needs
    .filter(
      (n) =>
        n.expires > now &&
        n.subject === scope.subject &&
        n.intent &&
        n.question.trim() &&
        n.refs.length &&
        n.dependencies.length &&
        ["cache", "lookup"].includes(n.cost) &&
        Number.isFinite(n.estimatedWait) &&
        n.estimatedWait > 0 &&
        Number.isSafeInteger(n.expires) &&
        n.confidence >= 0.62 &&
        n.confidence <= 1 &&
        score(n) > 0 &&
        !sensitive(JSON.stringify(n)),
    )
    .sort((a, b) => score(b) - score(a))
    .filter((n) => {
      if (seen.has(n.intent) || (seen.size && score(n) < 120)) return false
      seen.add(n.intent)
      return true
    })
    .slice(0, 2)
}
export class Preparation {
  store: Store
  controller?: AbortController
  constructor(store: Store) {
    this.store = store
  }
  stop() {
    this.controller?.abort()
    this.controller = undefined
  }
  invalidate(ref: string) {
    this.stop()
    for (const r of this.store.rows<Entry>("prepared"))
      if (r.data.dependencies.includes(ref)) this.store.remove("prepared", r.id)
  }
  async prepare(group: string, scope: Scope, needs: Forecast[], reader: ReadOnly, foreground: () => boolean) {
    this.stop()
    requireThat(reader.capability === "passive-read", "auth")
    const controller = new AbortController()
    this.controller = controller
    const now = () => this.store.clock.now(),
      active = () => !controller.signal.aborted && !foreground()
    const picks = rankNeeds(scope, needs, now())
    let count = 0
    for (const [slot, need] of picks.entries()) {
      if (!active()) break
      const id = key(scope, need.intent)
      const start = now()
      try {
        const result = await bounded(
          Math.min(2000, need.expires - start),
          (s) => reader.read(need, s),
          controller.signal,
        )
        const due = Math.min(result.validUntil, need.expires)
        if (!active()) break
        if (
          !Number.isSafeInteger(due) ||
          due <= now() ||
          !result.refs.length ||
          !result.sourceVersion ||
          !result.value.trim() ||
          Buffer.byteLength(result.value) > 2500 ||
          !reader.fresh(scope, result) ||
          sensitive(JSON.stringify(result))
        ) {
          this.store.metric(group, "forecast-dropped", { slot })
          continue
        }
        const answer = { ...result, validUntil: due }
        const dependencies = [...new Set([...need.refs, ...result.refs, ...need.dependencies])]
        const elapsed = now() - start
        // One opaque sample joins preparation, lookup and verified receipt.
        // Never record the question, answer, source IDs or confidence prompt.
        const sample = key(token()),
          readyAt = now()
        this.store.tx(() => {
          this.store.put(
            "prepared",
            id,
            { sample, scope, answer, dependencies, at: readyAt, slot, elapsed },
            { due, group },
          )
          this.store.add(
            "metric",
            sample,
            { name: "forecast-ready", slot, elapsed, until: due, cost: need.cost, measured: readyAt },
            { group },
          )
        })
        count++
      } catch {
        if (this.store.db.isOpen) this.store.metric(group, "forecast-dropped", { slot })
      }
    }
    if (this.controller === controller) this.controller = undefined
    return count
  }
  discard(scope: Scope, intent: string) {
    this.store.remove("prepared", key(scope, intent))
  }
  take(scope: Scope, intent: string, reader: ReadOnly, askedAt = this.store.clock.now()) {
    const id = key(scope, intent),
      row = this.store.get<Entry>("prepared", id)
    if (!row) return
    this.store.remove("prepared", id)
    const now = this.store.clock.now(),
      sample = row.sample ?? key(id, row.at)
    const fresh =
      row.at <= askedAt && askedAt <= now && row.answer.validUntil > now && reader.fresh(scope, row.answer)
    this.store.metric(id, fresh ? "forecast-hit" : "forecast-stale", {
      sample,
      slot: row.slot,
      prepareMs: row.elapsed,
      measured: now,
    })
    if (!fresh) return
    const hit: Hit = {
      id: sample,
      readyAt: row.at,
      askedAt,
      slot: row.slot,
      prepareMs: row.elapsed,
      expires: row.answer.validUntil,
    }
    return { ...row.answer, hit }
  }
  // Reading from a warm cache does not establish that anyone received a
  // useful answer. Bind the exact revision and evidence after final checks.
  bind(ctx: Context, hit: Hit, text: string, refs: string[]) {
    const live = ctx.runtime.inbox.current(ctx.fence)
    requireThat(live && !ctx.signal.aborted, "cancelled")
    if (live.revision !== 1 || ctx.turn.audience !== "owner") return
    const receipt: Receipt = { ...hit, request: revisionOf(live), digest: key(text, refs) }
    live.payload = { ...live.payload, forecastReceipt: receipt }
    ctx.runtime.inbox.save(live)
  }
  delivered(runtime: Runtime, run: Run) {
    const original = runtime.inbox.source(run)
    if (
      !run.proof ||
      run.state !== "done" ||
      !run.outcome ||
      run.outcome.failed ||
      run.intent !== "turn" ||
      run.revision !== 1 ||
      run.origin.audience !== "owner" ||
      !original?.direct ||
      run.payload?.privateReading ||
      run.payload?.retired ||
      (isVoice(original.source) && !original.consent) ||
      runtime.inbox.get(run.id)?.proof !== run.proof
    )
      return
    const anchor = revisionOf(run)
    this.store.add(
      "metric",
      key("forecast-origin", anchor),
      {
        name: "forecast-origin",
        budget: runtime.settings.memory.maxPreparations,
        waitMs: Math.max(0, run.updated - run.created),
      },
      { group: anchor },
    )
    const receipt = run.payload?.forecastReceipt as Receipt | undefined
    if (
      !receipt ||
      receipt.request !== anchor ||
      receipt.readyAt > receipt.askedAt ||
      receipt.digest !== key(run.outcome.text, run.outcome.evidence)
    )
      return
    const group = String(run.payload?.group)
    const parts = runtime.outbox.letters(group)
    if (
      !runtime.outbox.verified(group) ||
      parts.some(
        (p) =>
          p.message.revision !== run.revision ||
          p.message.ref !== run.id ||
          p.message.origin.audience !== "owner" ||
          !p.receipt ||
          p.receipt.at < receipt.askedAt ||
          p.receipt.at >= receipt.expires,
      )
    )
      return
    this.store.tx(() => {
      const fields = {
        name: "forecast-used",
        sample: receipt.id,
        slot: receipt.slot,
        prepareMs: receipt.prepareMs,
        leadMs: receipt.askedAt - receipt.readyAt,
      }
      if (!this.store.add("metric", key("forecast-used", receipt.id), fields, { group: receipt.request }))
        return
      if (run.payload?.eventPrepared) this.store.metric(receipt.request, "event-forecast-delivered")
    })
  }
}
