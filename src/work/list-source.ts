import { z } from "zod"
import type { Store } from "../core/store.ts"
import type { Observed } from "../core/types.ts"
import { day, key, minute, requireThat, sensitive } from "../core/util.ts"
import { expireList } from "../discovery/versions.ts"
import { operationDigest, type Committer, type Operation, type Proof } from "./authority.ts"

const label = z
  .string()
  .trim()
  .min(1)
  .max(110)
  .refine((x) => !sensitive(x) && !/[\p{C}<>@[\]`*_~|\\]|(?:https?|file):/iu.test(x))
const id = z.string().min(1).max(180)
const row = z.object({ id, label, done: z.boolean(), version: id, createdBy: id.optional() }).strict()
const snapshot = z.object({ target: id, rows: z.array(row).max(2000) }).strict()
export type CheckedList = z.output<typeof snapshot>
const args = z.discriminatedUnion("change", [
  z.object({ list: id, change: z.literal("add"), label }).strict(),
  z.object({ list: id, change: z.literal("done"), label, item: id, version: id }).strict(),
])
export type ListChange = z.output<typeof args>
type Dispatch = { beforeDispatch: (signal: AbortSignal) => Promise<void>; eligible: () => boolean }
export type ListBackend = {
  bound: (name: string) => boolean
  read: (name: string, signal: AbortSignal) => Promise<CheckedList>
  write: (id: string, item: ListChange, signal: AbortSignal, guards: Dispatch) => Promise<void>
}
export const folded = (s: string) =>
  s.normalize("NFKC").replace(/[’‘]/g, "'").replace(/\s+/g, " ").trim().toLowerCase()
export const safeLabel = (s: string) => label.safeParse(s).success
export function listOperation(target: string, change: ListChange): Operation {
  return { action: "list", capability: "internal-write", target, args: args.parse(change) }
}
export function listMatches(data: CheckedList, name: string) {
  return data.rows.filter((row) => folded(row.label) === folded(name))
}

// A separate read of the actual list is the only completion receipt. An
// unknown response blocks additional submissions for that item across turns.
export class Lists implements Committer {
  store: Store
  backend: ListBackend
  constructor(store: Store, backend: ListBackend) {
    this.store = store
    this.backend = backend
  }
  bound = (name: string) => this.backend.bound(name)
  read = async (name: string, signal: AbortSignal) => {
    requireThat(this.bound(name), "missing-capability")
    const data = snapshot.parse(await this.backend.read(name, signal))
    requireThat(
      data.rows.every((x) => x.label.trim().length) &&
        new Set(data.rows.map((x) => x.id)).size === data.rows.length,
      "partial",
    )
    return data
  }
  rows = async (name: string, signal: AbortSignal) => (await this.read(name, signal)).rows
  private inspect(op: Operation) {
    requireThat(op.capability === "internal-write" && op.action === "list", "auth")
    const change = args.parse(op.args)
    requireThat(
      this.bound(change.list) && operationDigest(listOperation(op.target, change)) === operationDigest(op),
      "auth",
    )
    return { change, lock: key(op.target, folded(change.label)) }
  }
  private invalidate() {
    expireList(this.store)
    this.store.remove("task-cache", "index")
    this.store.remove("task-cache", "next")
    this.store.remove("task-cache", "loading")
  }
  commit: Committer["commit"] = async (id, op, grant, signal, eligible) => {
    const { change, lock } = this.inspect(op),
      scope = operationDigest(op),
      store = this.store
    requireThat(
      grant.resource === op.target &&
        grant.basis === "explicit" &&
        grant.operation === "internal-write" &&
        grant.argumentsDigest === scope,
      "auth",
    )
    let checked: number | undefined
    const guards: Dispatch = {
      beforeDispatch: async (s) => {
        const at = store.clock.now(),
          data = await this.read(change.list, s)
        const open = listMatches(data, change.label).filter((r) => !r.done)
        requireThat(
          data.target === op.target &&
            (change.change === "add"
              ? open.length === 0
              : open.length === 1 &&
                open[0].id === change.item &&
                open[0].version === change.version &&
                open[0].label === change.label),
          "conflict",
        )
        checked = at
      },
      eligible: () => {
        const now = store.clock.now()
        requireThat(
          !signal.aborted &&
            checked !== undefined &&
            checked <= now &&
            now - checked < minute &&
            eligible?.() !== false &&
            !grant.revokedAt &&
            grant.expiresAt &&
            Date.parse(grant.expiresAt) > now,
          "expired",
        )
        store.tx(() => {
          requireThat(store.add("list-pending", lock, { id, scope }), "unknown")
          requireThat(store.add("list-submit", id, { lock, scope, at: now }), "unknown")
          this.invalidate()
        })
        return true
      },
    }
    await this.backend.write(id, change, signal, guards)
  }
  async reconcile(id: string, op: Operation, signal: AbortSignal): Promise<Observed<Proof>> {
    const store = this.store,
      sent = store.get<{ lock: string; scope: string; at: number; proof?: Proof }>("list-submit", id)
    if (!sent) return "absent"
    const { change, lock } = this.inspect(op)
    requireThat(sent.lock === lock && sent.scope === operationDigest(op), "conflict")
    if (sent.proof) return sent.proof
    const data = await this.read(change.list, signal)
    if (data.target !== op.target) return "unknown"
    const found = data.rows.filter((r) =>
      change.change === "add" ? r.createdBy === id : r.id === change.item,
    )
    const item = found[0]
    if (
      found.length !== 1 ||
      item.label !== change.label ||
      item.done !== (change.change === "done") ||
      (change.change === "add" && listMatches(data, change.label).filter((x) => !x.done).length !== 1)
    )
      return "unknown"
    const at = store.clock.now()
    const proof: Proof = {
      key: id,
      target: data.target,
      state: "applied",
      at,
      ref: key(item.id, item.version, item.done),
    }
    return store.tx(() => {
      const latest = store.get<typeof sent>("list-submit", id)
      if (latest?.proof) return latest.proof
      requireThat(store.get<{ id: string }>("list-pending", lock)?.id === id, "conflict")
      store.put("list-submit", id, { ...sent, proof }, { due: at + 14 * day })
      store.remove("list-pending", lock)
      this.invalidate()
      return proof
    })
  }
}
