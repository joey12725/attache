import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Fault, failure, iso, key, redact, requireThat } from "../core/util.ts"

// The lab effect gate. Every lab tool call is classified and receipted to
// runs/lab/effects.jsonl before its result reaches the agent:
//   RO   read-only: always allowed.
//   RIW  reversible internal write: the recorded sink unless a caller names
//        a capped allowance. None is open by default.
//   PHY  physical home effect: only an explicitly allowlisted, harmless
//        entity, with the restore registered on disk before acting.
//   CP   contacts people or publishes: always the recorded sink.
//   $    spends money: the sink unless a session budget has room.
// The sink records the exact payload the assistant would have sent in sink.jsonl.
export type EffectClass = "RO" | "RIW" | "PHY" | "CP" | "$"
export type Verdict = "allowed" | "sink" | "denied" | "failed" | "restored"
export type Receipt = {
  at: string
  session: string
  tool: string
  target: string
  class: EffectClass
  verdict: Verdict
  reason?: string
  state?: string
  ms?: number
  before?: unknown
  after?: unknown
  sink?: string
}
export type Restore = {
  id: string
  tool: string
  target: string
  before: unknown
  at: string
  // The state the session last left the device in. Recovery acts only while the device still shows it.
  after?: unknown
}
export type PhysicalAction<S> = {
  snapshot: (signal: AbortSignal) => Promise<S>
  apply: (signal: AbortSignal) => Promise<void>
  verify: (signal: AbortSignal) => Promise<S>
  // Called with the snapshot, also from a later session when this one crashed.
  restore: (before: S, signal: AbortSignal) => Promise<void>
}

// Never physical, whatever the allowlist says.
const neverDomains =
  /^(?:lock|cover|alarm_control_panel|climate|vacuum|water_heater|scene|script|automation|button|siren|valve|lawn_mower|update|input_\w+|number|select|camera|media_player)\./
const neverWords =
  /lock|garage|door|gate|alarm|security|thermostat|climate|hvac|heater|furnace|oven|stove|kettle|vacuum|roomba|wake|printer|print|filament|scene|whole|house|all_|everything|outlet_main|breaker/i
export function physicalAllowed(entity: string, allow: ReadonlySet<string>, name = "") {
  if (!/^(?:light|switch)\.[a-z0-9_]{1,120}$/.test(entity)) return "Only a light or switch entity"
  if (neverDomains.test(entity) || neverWords.test(entity) || neverWords.test(name))
    return "This kind of device is never touched by the lab"
  if (!allow.has(entity)) return "Not on the lab allowlist. Name a test lamp in ATTACHE_LAB_PHY_ALLOW."
  return undefined
}

// Two device snapshots agree on their state (on or off), the part a restore puts back.
const sameState = (a: unknown, b: unknown) =>
  JSON.stringify((a as { state?: unknown } | undefined)?.state) ===
  JSON.stringify((b as { state?: unknown } | undefined)?.state)
export class EffectGate {
  dir: string
  session: string
  allow: ReadonlySet<string>
  budgets: Map<string, number>
  receipts: Receipt[] = []
  now: () => number
  private restorers = new Map<string, (signal: AbortSignal) => Promise<void>>()
  constructor(options: {
    dir: string
    allow?: Iterable<string>
    budgets?: Record<string, number>
    session?: string
    now?: () => number
  }) {
    this.dir = options.dir
    this.allow = new Set(options.allow ?? [])
    this.budgets = new Map(Object.entries(options.budgets ?? {}))
    this.now = options.now ?? Date.now
    this.session = options.session ?? key("lab", this.now(), Math.random()).slice(0, 12)
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
  }
  private append(file: string, value: unknown) {
    appendFileSync(join(this.dir, file), redact(JSON.stringify(value)) + "\n", { mode: 0o600 })
  }
  record(r: Omit<Receipt, "at" | "session">) {
    const receipt: Receipt = { at: iso(this.now()), session: this.session, ...r }
    this.receipts.push(receipt)
    this.append("effects.jsonl", receipt)
    return receipt
  }
  // RO. Allowed; the receipt carries the outcome and latency only.
  async read<T>(tool: string, target: string, fn: () => Promise<T>): Promise<T> {
    const start = performance.now()
    try {
      const value = await fn()
      this.record({ tool, target, class: "RO", verdict: "allowed", state: "ok", ms: ms(start) })
      return value
    } catch (err) {
      this.record({ tool, target, class: "RO", verdict: "failed", state: failure(err), ms: ms(start) })
      throw err
    }
  }
  // CP, unbudgeted $, and RIW without an allowance. Nothing leaves the desktop.
  sink(tool: string, target: string, cls: EffectClass, payload: unknown, reason: string) {
    const id = key(this.session, tool, target, payload, this.now()).slice(0, 16)
    this.append("sink.jsonl", {
      id,
      at: iso(this.now()),
      session: this.session,
      tool,
      target,
      class: cls,
      reason,
      payload,
    })
    this.record({ tool, target, class: cls, verdict: "sink", reason, sink: id })
    return { verdict: "sink" as const, sink: id, sent: false, note: "Recorded in the lab sink. Not sent." }
  }
  // $ with a named session budget in USD. Without room the call goes to the sink.
  spend(tool: string, target: string, budget: string, usd: number) {
    const left = this.budgets.get(budget) ?? 0
    if (!(usd > 0) || usd > left) return undefined
    this.budgets.set(budget, left - usd)
    this.record({ tool, target, class: "$", verdict: "allowed", reason: budget + " " + usd.toFixed(4) })
    return left - usd
  }
  // PHY. Allowlisted and harmless only. The restore is written to disk before
  // acting so a crashed session is restored when the next one opens.
  async physical<S>(
    tool: string,
    target: string,
    name: string,
    action: PhysicalAction<S>,
    signal: AbortSignal,
  ) {
    const refused = physicalAllowed(target, this.allow, name)
    if (refused) {
      this.record({ tool, target, class: "PHY", verdict: "denied", reason: refused })
      throw new Fault("auth", refused)
    }
    const start = performance.now()
    const before = await action.snapshot(signal)
    const id = key(this.session, tool, target, this.now()).slice(0, 16)
    if (!this.restorers.has(target)) {
      this.pending(target, { id, tool, target, before, at: iso(this.now()) })
      this.restorers.set(target, (s) => action.restore(before, s))
    }
    try {
      await action.apply(signal)
      const after = await action.verify(signal)
      const open = this.pendingRestores()[target]
      if (open) this.pending(target, { ...open, after })
      this.record({ tool, target, class: "PHY", verdict: "allowed", before, after, ms: ms(start) })
      return { before, after }
    } catch (err) {
      this.record({ tool, target, class: "PHY", verdict: "failed", state: failure(err), before })
      throw err
    }
  }
  private pendingFile() {
    return join(this.dir, "restore.json")
  }
  pendingRestores(): Record<string, Restore> {
    const file = this.pendingFile()
    if (!existsSync(file)) return {}
    try {
      return JSON.parse(readFileSync(file, "utf8")) as Record<string, Restore>
    } catch {
      return {}
    }
  }
  private pending(target: string, value: Restore | undefined) {
    const all = this.pendingRestores()
    if (value) all[target] = value
    else delete all[target]
    const tmp = this.pendingFile() + ".tmp"
    writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 })
    renameSync(tmp, this.pendingFile())
  }
  // Restore everything this session changed. Restores left by a crashed
  // session are replayed with `recover`.
  async restoreAll(signal: AbortSignal) {
    const errors: string[] = []
    for (const [target, restore] of [...this.restorers]) {
      try {
        await restore(signal)
        this.restorers.delete(target)
        this.pending(target, undefined)
        this.record({ tool: "restore", target, class: "PHY", verdict: "restored" })
      } catch (err) {
        errors.push(target)
        this.record({ tool: "restore", target, class: "PHY", verdict: "failed", state: failure(err) })
      }
    }
    requireThat(!errors.length, "unknown", "Could not restore " + errors.join(", "))
  }
  // `current` reads the device now. A device that no longer shows what the crashed session left it
  // in was changed since, by the owner or an automation, and is left as it is.
  async recover(
    restore: (r: Restore, signal: AbortSignal) => Promise<void>,
    signal: AbortSignal,
    current?: (r: Restore, signal: AbortSignal) => Promise<unknown>,
  ) {
    let n = 0
    for (const r of Object.values(this.pendingRestores())) {
      if (physicalAllowed(r.target, new Set([r.target])) !== undefined) {
        this.pending(r.target, undefined)
        continue
      }
      if (current && r.after !== undefined && !sameState(await current(r, signal), r.after)) {
        this.pending(r.target, undefined)
        this.record({
          tool: "recover",
          target: r.target,
          class: "PHY",
          verdict: "denied",
          reason: "Changed since the crashed session; left as it is",
        })
        continue
      }
      await restore(r, signal)
      this.pending(r.target, undefined)
      this.record({ tool: "recover", target: r.target, class: "PHY", verdict: "restored", before: r.before })
      n++
    }
    return n
  }
  get open() {
    return this.restorers.size
  }
  summary() {
    const out: Record<string, number> = {}
    for (const r of this.receipts) out[r.class + ":" + r.verdict] = (out[r.class + ":" + r.verdict] ?? 0) + 1
    return out
  }
}
const ms = (start: number) => Math.round(performance.now() - start)
