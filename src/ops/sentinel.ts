import { createHmac } from "node:crypto"
import { z } from "zod"
import type { Store } from "../core/store.ts"
import { bounded, day, hour, key, matches, minute, requireThat } from "../core/util.ts"

export const coreBeats = ["host", "alarm", "evaluator", "egress", "docker", "canary", "drill"] as const
export const safeguards = ["wake-ready", "backup-window", "cache-space"] as const
export type Safeguard = (typeof safeguards)[number]
const incidents = {
  "wake-ready": "imminent-alarm",
  "backup-window": "critical-backups",
  "cache-space": "cache-capacity",
} as const
export const beat = z
  .object({ kind: z.enum([...coreBeats, ...safeguards]), at: z.int().positive(), ok: z.boolean() })
  .strict()
export type Beat = z.infer<typeof beat>
export function sign(b: Beat, secret: string) {
  const visible = beat.parse(b)
  requireThat(secret.length >= 16, "auth")
  return createHmac("sha256", secret).update(JSON.stringify(visible)).digest("hex")
}
export type Guard = {
  at: number
  cachePercent?: number
  previousPercent?: number
  workdayAlarm?: number
  allCriticalBackupsLate?: boolean
}
export class Sentinel {
  store: Store
  started: number
  guards: readonly Safeguard[]
  constructor(store: Store, guards: readonly Safeguard[] = []) {
    this.store = store
    this.guards = guards
    store.add("sentinel", "started", store.clock.now())
    this.started = store.get<number>("sentinel", "started")!
  }
  receive(input: unknown, signature: string, secret: string) {
    const b = beat.parse(input)
    requireThat(this.monitored().includes(b.kind), "auth")
    const now = this.store.clock.now()
    requireThat(b.at <= now + 5000 && now - b.at <= 2 * minute && matches(signature, sign(b, secret)), "auth")
    return this.store.tx(() => {
      const old = this.store.get<Beat>("liveness", b.kind)
      if (old && old.at >= b.at) return false
      this.store.put("liveness", b.kind, b)
      if (b.ok) this.store.put("live-success", b.kind, Math.min(b.at, now))
      return true
    })
  }
  monitored(): Beat["kind"][] {
    return [...coreBeats, ...this.guards]
  }
  readiness() {
    const now = this.store.clock.now()
    const pending = this.monitored().filter((kind) => !this.store.get("live-success", kind))
    const negative = this.monitored().filter((kind) => this.store.get<Beat>("liveness", kind)?.ok === false)
    const check = this.store.get<{ at: number; pager: boolean; maintenance: boolean }>(
      "sentinel",
      "last-check",
    )
    const evaluator = !!check && check.at <= now && now - check.at < minute
    const pager = check?.pager === true
    const { faults } = this.status()
    const maintenance = check?.maintenance === true
    return {
      ok: evaluator && pager && maintenance && !pending.length && !negative.length && !faults.length,
      evaluator,
      pager,
      maintenance,
      pending,
      negative,
      faults,
    }
  }
  private guard(kind: Safeguard) {
    const current = this.store.get<Beat>("liveness", kind),
      now = this.store.clock.now()
    if (current && current.at <= now + 5000 && now - current.at < 3 * minute) return current.ok
  }
  status(input?: Guard) {
    const now = this.store.clock.now()
    const age = (kind: Beat["kind"]) => now - (this.store.get<number>("live-success", kind) ?? this.started)
    const missing = (kind: Beat["kind"], ms: number) => age(kind) < 0 || age(kind) >= ms
    const impaired = (kind: Beat["kind"], ms: number) =>
      missing(kind, ms) || this.store.get<Beat>("liveness", kind)?.ok === false
    const host = impaired("host", 3 * minute),
      docker = impaired("docker", 3 * minute)
    const faults: string[] = [],
      urgent: string[] = []
    if (host) faults.push("host")
    else {
      if (docker) faults.push("docker")
      if (impaired("evaluator", 3 * minute)) faults.push("evaluator")
    }
    if (impaired("egress", 15 * minute)) faults.push("egress")
    if (impaired("canary", hour + 5 * minute)) faults.push("canary")
    if (impaired("drill", day + hour)) faults.push("drill")
    if (impaired("alarm", 3 * minute)) faults.push("alarm")
    if (missing("host", 30 * minute) || missing("docker", 30 * minute)) urgent.push("host-or-runtime")
    if (input && input.at <= now && now - input.at < 5 * minute) {
      if (
        input.workdayAlarm &&
        input.workdayAlarm > now &&
        input.workdayAlarm - now <= 30 * minute &&
        missing("alarm", 3 * minute)
      )
        urgent.push("imminent-alarm")
      if (input.allCriticalBackupsLate) urgent.push("critical-backups")
      if ((input.cachePercent ?? 0) >= 95 && input.cachePercent! > (input.previousPercent ?? Infinity))
        urgent.push("cache-capacity")
    }
    for (const name of this.guards) {
      const value = this.guard(name)
      if (value === undefined) {
        if (now - this.started >= 3 * minute) faults.push(name)
      } else if (!value && !urgent.includes(incidents[name])) urgent.push(incidents[name])
    }
    return { faults, urgent }
  }
  // Notify the independent maintenance route once per fault episode. A
  // failure of that route never marks the owner delivery as successful.
  async maintain(remote: (id: string, cause: string, signal: AbortSignal) => Promise<string>) {
    const { faults } = this.status()
    const impaired = faults.some((name) =>
      ["evaluator", "egress", "canary", "drill", "alarm", ...this.guards].includes(name),
    )
    const delivery = this.store.rows<{ posted?: boolean }>("alarm-notice").some((row) => !row.data.posted)
    if (!impaired && !delivery) {
      this.store.remove("monitor-notice", "watcher")
      return
    }
    const cause = "monitor-impaired"
    this.store.add("monitor-notice", "watcher", { id: key(cause, this.store.clock.now()) })
    const active = this.store.get<{ id: string; posted?: boolean }>("monitor-notice", "watcher")!
    if (active.posted) return
    const proof = await bounded(3000, (s) => remote(active.id, cause, s)).catch(() => "")
    if (proof === active.id) this.store.put("monitor-notice", "watcher", { ...active, posted: true })
  }
  async deliver(
    input: Guard | undefined,
    remote: (id: string, cause: string, signal: AbortSignal) => Promise<string>,
  ) {
    const status = this.status(input)
    for (const row of this.store.rows<{ id: string; posted?: boolean }>("alarm-notice")) {
      const guard = this.guards.find((kind) => incidents[kind] === row.id)
      const clear = guard
        ? this.guard(guard) === true
        : !["cache-capacity", "critical-backups", "imminent-alarm"].includes(row.id) ||
          (input && input.at <= this.store.clock.now() && this.store.clock.now() - input.at < 5 * minute)
      if (!status.urgent.includes(row.id) && clear) this.store.remove("alarm-notice", row.id)
    }
    for (const cause of status.urgent) {
      this.store.add("alarm-notice", cause, { id: key(cause, this.store.clock.now()) })
      const row = this.store.get<{ id: string; posted?: boolean }>("alarm-notice", cause)!
      if (row.posted) continue
      const proof = await bounded(3000, (s) => remote(row.id, cause, s)).catch(() => "")
      if (proof === row.id) this.store.put("alarm-notice", cause, { ...row, posted: true })
    }
    return status
  }
}
