import type { Store } from "./store.ts"
import { failure } from "./util.ts"

// One outstanding pass per activity. An unrelated slow read or render must
// never stop checking for alarms, delivery retries, reactions or reminders.
export class Lanes {
  active = new Map<string, Promise<void>>()
  closed = false
  store: Store
  constructor(store: Store) {
    this.store = store
  }
  start(name: string, run: () => Promise<unknown>) {
    if (this.closed || this.active.has(name)) return
    const started = this.store.clock.now()
    const pending = Promise.resolve()
      .then(() => (this.closed ? undefined : run()))
      .then(() => {})
      .catch((e) => {
        this.store.metric("maintenance", "lane-error", {
          lane: name,
          error: failure(e),
          ms: this.store.clock.now() - started,
        })
      })
      .finally(() => this.active.delete(name))
    this.active.set(name, pending)
  }
  async drain() {
    this.closed = true
    await Promise.allSettled(this.active.values())
  }
}
