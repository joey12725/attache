import { bounded, day, failure, key, minute, Mutex, requireThat } from "../core/util.ts"
import type { Store } from "../core/store.ts"

export type SourceRecord<T> = { id: string; rev: number; known: number; observed: number; value: T }
export type Page<T> = {
  items: SourceRecord<T>[]
  next?: string
  through: number
  emptyReason?: string
  canary: boolean
}
type Watermark = {
  through: number
  next?: string
  errors: number
  from?: number
  end?: number
  window?: boolean
}
export type Connector<T> = {
  page: (
    q: { from: number; through: number; cursor?: string; window: boolean },
    s: AbortSignal,
  ) => Promise<Page<T>>
  valid: (x: T) => boolean
  write: (item: SourceRecord<T>, idempotency: string, s: AbortSignal) => Promise<string>
  verify: (item: SourceRecord<T>, receipt: string, s: AbortSignal) => Promise<boolean>
  interval: (from: number, through: number, s: AbortSignal) => Promise<{ complete: boolean; ref: string }>
}
export class Backfill {
  store: Store
  lock = new Mutex()
  constructor(store: Store) {
    this.store = store
  }
  async sync<T>(source: string, initial: number, api: Connector<T>, maxPages = 20, signal?: AbortSignal) {
    return this.lock.with(source, async () => {
      const { store } = this
      const state = store.get<Watermark>("watermark", source) ?? { through: initial, errors: 0 }
      const now = store.clock.now(),
        window = state.window || state.errors >= 3
      const from = window ? Math.max(0, state.through - 15 * minute) : (state.from ?? state.through)
      const through = state.end ?? Math.min(now, state.through + day)
      requireThat(initial <= now && from <= through && through <= now && maxPages > 0)
      const seen = new Set<string>()
      let count = 0
      try {
        for (let i = 0; i < maxPages; i++) {
          const cursor = state.next
          if (cursor) {
            requireThat(!seen.has(cursor), "conflict")
            seen.add(cursor)
          }
          const page = await bounded(8000, (s) => api.page({ from, through, cursor, window }, s), signal)
          requireThat(
            page.through === through &&
              Array.isArray(page.items) &&
              page.items.length <= 1000 &&
              (page.items.length || (page.emptyReason === "unchanged" && page.canary)) &&
              (!page.next || page.next !== cursor),
            "partial",
          )
          for (const item of page.items) {
            requireThat(
              item.id &&
                Number.isInteger(item.rev) &&
                item.rev > 0 &&
                item.known >= item.observed &&
                item.known <= now &&
                item.known >= from &&
                item.known <= through &&
                api.valid(item.value),
              "partial",
            )
            const id = key(source, item.id, item.rev)
            const old = store.get<{ digest: string }>("source-receipt", id)
            const digest = key(item)
            if (old) {
              requireThat(old.digest === digest, "conflict")
              continue
            }
            const receipt = await bounded(5000, (s) => api.write(item, id, s), signal)
            requireThat(
              receipt && (await bounded(5000, (s) => api.verify(item, receipt, s), signal)),
              "partial",
            )
            store.put(
              "source-receipt",
              id,
              { digest, proof: key(receipt) },
              { group: source, due: now + 60 * day },
            )
            count++
          }
          if (page.next) {
            Object.assign(state, { next: page.next, errors: 0, from, end: through, window })
            store.put("watermark", source, state)
            continue
          }
          const interval = await bounded(5000, (s) => api.interval(state.through, through, s), signal)
          requireThat(interval.complete && interval.ref, "partial")
          store.put("watermark", source, { through, errors: 0, proof: key(interval.ref) })
          return { state: through === now ? "verified" : "catch-up", count, through }
        }
        return { state: "pending", count, through: state.through }
      } catch (e) {
        if (failure(e) === "conflict" || failure(e) === "bad-input") {
          state.errors++
          if (state.errors >= 3) {
            state.window = true
            state.next = undefined
            state.from = undefined
          }
        }
        store.put("watermark", source, state)
        return { state: failure(e), count, through: state.through }
      }
    })
  }
}
