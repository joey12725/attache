import { bounded, key, minute, requireThat } from "../core/util.ts"
import type { Busy, Run } from "../core/types.ts"
import { Authority, type Committer, type Operation } from "./authority.ts"
export type Check = {
  operation: Operation
  ready: boolean
  blocker?: string
  proof: string
  at: number
  expires?: number
}
export type ErrandPort = Committer & {
  prepare: (operation: Operation, signal: AbortSignal) => Promise<Check>
}
export type Errand = {
  id: string
  request: string
  revision: number
  op: Operation
  state: "planned" | "prepared" | "waiting" | "verified" | "blocked" | "uncertain" | "cancelled"
  reason?: string
  preparation?: string
  receipt?: string
  grant?: string
  due?: number
}
export class Errands {
  auth: Authority
  constructor(auth: Authority) {
    this.auth = auth
  }
  plan(run: Run, op: Operation) {
    const id = key("errand", run.id, run.revision, op),
      r: Errand = { id, request: run.id, revision: run.revision, op, state: "planned" }
    this.auth.inbox.store.add("errand", id, r, { group: run.id, status: r.state })
    return id
  }
  async advance(id: string, fence: Busy, port: ErrandPort, grant?: string, delay = 0, signal?: AbortSignal) {
    const store = this.auth.inbox.store,
      r = store.get<Errand>("errand", id)
    requireThat(r && r.request === fence.request && r.revision === fence.revision, "auth")
    if (r.state === "verified" || r.state === "cancelled") return r
    const save = (state: Errand["state"], reason?: string) => {
      r.state = state
      r.reason = reason
      store.put("errand", id, r, { group: r.request, status: state, due: r.due })
      return r
    }
    if (!this.auth.inbox.current(fence)) return save("cancelled")
    if (r.due !== undefined && store.clock.now() < r.due) return r
    const check = await bounded(5000, (s) => port.prepare(r.op, s), signal)
    if (!this.auth.inbox.current(fence)) return save("cancelled")
    r.preparation = check.proof
    if (check.at > store.clock.now() || store.clock.now() - check.at > minute || !check.proof)
      return save("blocked", "A fresh preflight is unavailable.")
    if (key(check.operation) !== key(r.op)) return save("blocked", "The target, amount or terms changed.")
    if (!check.ready || (check.expires !== undefined && check.expires <= store.clock.now()))
      return save("blocked", check.blocker ?? "The downstream confirmation expired.")
    r.grant = grant ?? r.grant
    if (!r.grant) return save("prepared", "One scoped owner decision is needed.")
    this.auth.resolve(fence, r.op, r.grant)
    if (delay > 0 && r.due === undefined) {
      r.due =
        store.clock.now() + Math.min(this.auth.inbox.settings.permissions.maxObjectionSeconds * 1000, delay)
      return save("waiting")
    }
    save("prepared")
    const e = await this.auth.execute(fence, r.op, r.grant, port, signal)
    if (e.state === "verified" && e.proof) {
      r.receipt = e.proof.ref
      return save("verified")
    }
    return save(
      e.state === "ambiguous" ? "uncertain" : "blocked",
      e.reason ?? "Awaiting independent confirmation.",
    )
  }
}
export type PrinterInspection = {
  target: string
  fileSHA: string
  material: string
  idle: boolean
  clearBed: boolean
  bedProof: string
  at: number
  form?: { accepted: boolean; expires: number }
}
export function printCheck(op: Operation, inspection: PrinterInspection, now: number): Check {
  const reason =
    op.action !== "print" || op.target !== inspection.target
      ? "The printer changed."
      : !/^[a-f0-9]{64}$/.test(inspection.fileSHA) || op.args.fileSHA !== inspection.fileSHA
        ? "The slice changed."
        : !inspection.idle
          ? "The printer is busy."
          : op.args.material !== inspection.material
            ? "The material doesn’t match."
            : !inspection.clearBed || !inspection.bedProof
              ? "I can’t verify a clear bed."
              : inspection.form && (!inspection.form.accepted || now >= inspection.form.expires)
                ? "The printer’s confirmation expired. Tap Start on its panel."
                : undefined
  return {
    operation: op,
    ready: !reason,
    blocker: reason,
    at: inspection.at,
    proof: key(inspection),
    expires: inspection.form?.expires,
  }
}
