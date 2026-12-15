import type { Fetcher, SecretSource } from "../adapters/http.ts"
import { key, minute, requireThat } from "../core/util.ts"
import { expireList, expireListings } from "../discovery/versions.ts"
import { discardTaskIndex } from "../work/commitment-state.ts"
import type { Gate } from "./gate.ts"
import { operational, type probes, retryChecks, type Site } from "./site.ts"

// Only services behind these named HTTP boundaries can be isolated. Client
// identity, secret resolution, Discord access and launcher probes stay fatal.
const isolation = new Map<string, string[]>([
  ["memory", ["memory", "ingest"]],
  ["plane", ["plane"]],
  ["models", ["provider"]],
  ["home", ["home"]],
  ["directions", ["directions"]],
  ["libraries", ["seerr", "books"]],
  ["research", ["herenow", "brave"]],
])
const boundaries = new Map(
  [...isolation].flatMap(([name, endpoints]) => endpoints.map((id) => [id, name] as const)),
)
type Report = Awaited<ReturnType<typeof probes>>

// This checkpoint contains no tokens or probe output. It cannot restore a
// lease, bypass review or authorize a first launch with incomplete checks.
export class ServiceReadiness {
  readonly gate: Gate
  private boot: string
  private missing: Set<string>
  private started = false
  private controller = new AbortController()
  private delay = 15000
  private next = 0
  private busy = false

  constructor(gate: Gate, report: Report) {
    requireThat(
      gate.transfer &&
        gate.permit &&
        operational(gate).ok &&
        report.site === gate.site &&
        report.mode === "live" &&
        report.ok === !report.gaps.length &&
        report.gaps.every((name) => isolation.has(name)),
      "auth",
    )
    this.gate = gate
    this.boot = key("verified-service-v1", gate.site, gate.transfer, gate.permit)
    this.missing = new Set(report.gaps)
    if (this.missing.size) {
      gate.store.tx(() => {
        requireThat(gate.store.get("service", "verified-boot") === this.boot, "unavailable")
        this.invalidate(this.missing)
      })
    }
  }
  private invalidate(names: Set<string>) {
    const { store } = this.gate
    if (names.has("plane")) discardTaskIndex(store)
    if (names.has("plane") || names.has("memory")) expireList(store)
    if (names.has("memory")) expireListings(store)
  }
  private valid() {
    return (
      !this.controller.signal.aborted &&
      this.boot === key("verified-service-v1", this.gate.site, this.gate.transfer, this.gate.permit)
    )
  }
  opened() {
    const { store } = this.gate
    store.tx(() => {
      requireThat(!this.started && this.valid() && operational(this.gate).ok, "expired")
      if (!this.missing.size) store.put("service", "verified-boot", this.boot)
      else store.metric("service", "limited-start", { gaps: [...this.missing].join(",") })
    })
    this.next = store.clock.now() + this.delay
    this.started = true
  }
  admit() {
    requireThat(this.started && !this.controller.signal.aborted, "unavailable")
  }
  status() {
    const core = operational(this.gate)
    const accepting = core.ok && this.started && this.valid()
    return {
      ok: accepting && !this.missing.size,
      accepting,
      mode: core.mode,
      degraded: accepting && !!this.missing.size,
      gaps: [...new Set([...core.gaps, ...this.missing, ...(!this.started ? ["startup"] : [])])].sort(),
    }
  }
  protect(name: string, delegate: Fetcher): Fetcher {
    const boundary = boundaries.get(name)
    if (!boundary) return delegate
    const check = () => {
      requireThat(!this.missing.has(boundary) && !this.controller.signal.aborted, "unavailable")
      delegate.assertReady?.()
    }
    const guarded: Fetcher = async (url, init) => {
      check()
      return delegate(url, init)
    }
    guarded.assertReady = check
    return guarded
  }
  get due() {
    return (
      this.started &&
      this.missing.size > 0 &&
      !this.busy &&
      !this.controller.signal.aborted &&
      this.gate.store.clock.now() >= this.next
    )
  }
  async retry(site: Site, resolve: SecretSource, delegate: Fetcher = fetch) {
    if (!this.due) return
    const { gate } = this,
      { store } = gate
    const checked = () => {
      this.admit()
      requireThat(this.valid() && operational(gate).ok, "expired")
    }
    checked()
    requireThat(key(site) === gate.site, "auth")
    this.busy = true
    try {
      const stillMissing = new Set(
        await retryChecks(
          site,
          (name, signal) => {
            checked()
            return resolve(name, signal)
          },
          async (url, init) => {
            checked()
            // The optional account directory uses the fixed SELECT in Deposits.verify.
            const directory =
              site.personal?.cash &&
              init.method === "POST" &&
              url.href === new URL("v1/sql", site.settings.bindings.memory.replace(/\/?$/, "/")).href
            requireThat(init.method === "GET" || directory, "auth")
            delegate.assertReady?.()
            return delegate(url, init)
          },
          [...this.missing],
          this.controller.signal,
          store,
        ),
      )
      store.tx(() => {
        checked()
        const recovered = new Set([...this.missing].filter((name) => !stillMissing.has(name)))
        if (recovered.size) {
          this.invalidate(recovered)
          store.metric("service", "checks-restored", { services: [...recovered].join(",") })
        }
      })
      this.missing = stillMissing
    } finally {
      this.busy = false
      this.delay = Math.min(this.delay * 2, 5 * minute)
      this.next = store.clock.now() + this.delay
    }
  }
  close() {
    this.started = false
    this.controller.abort()
  }
}
