import type { Inbox, SourceRecord } from "./inbox.ts"
import { revisionOf } from "./inbox.ts"
import { key, minute } from "./util.ts"
import { terminal, type Run } from "./types.ts"
import type { Letter } from "../delivery/outbox.ts"
import type { Projection } from "./types.ts"
import { operationDigest, type Effect } from "../work/authority.ts"

type Expiry = { request: string; revision: number; immediate: boolean }

// Operational detail can expire independently of a deduplication key, a
// receipt, the memory service write queue and the external task it proves.
export class Retention {
  inbox: Inbox
  constructor(inbox: Inbox) {
    this.inbox = inbox
  }
  finish(r: Run) {
    const { store } = this.inbox
    const id = revisionOf(r)
    if (store.get<Expiry>("retire", id)?.immediate) this.purge(id)
  }
  purge(id: string) {
    const { store } = this.inbox,
      expiry = store.get<Expiry>("retire", id)
    if (!expiry) return
    const r = this.inbox.get(expiry.request)
    if (!r || r.revision !== expiry.revision) {
      store.remove("retire", id)
      return
    }
    const effects = store.rows<Effect>("effect", { group: r.id })
    const pending =
      store.get("after-delivery", id) ||
      effects.some((x) => ["submitted", "ambiguous"].includes(x.status)) ||
      store.rows("worker-control", { group: r.id }).length ||
      store.rows("plane-sync", { status: "pending", group: r.id }).length
    if (!terminal.has(r.state) || pending) {
      store.put("retire", id, expiry, { due: store.clock.now() + minute })
      return
    }
    store.tx(() => {
      const previous = store.rows<Run>("superseded", { group: r.id })
      const sources = new Set([
        r.source,
        r.current,
        ...previous.flatMap((p) => [p.data.source, p.data.current]),
      ])
      for (const k of sources) {
        const row = store.get<SourceRecord>("inbox", k)
        if (row?.request === r.id)
          store.put(
            "inbox",
            k,
            { ...row, turn: { ...row.turn, text: "", media: [] } },
            { group: r.focus, status: "retired" },
          )
      }
      for (const run of [r, ...previous.map((row) => row.data)]) {
        if (run.worker && !store.get("worker-control", run.worker)) {
          store.remove("worker-start", run.worker)
          store.remove("child", run.worker)
        }
      }
      for (const old of previous) {
        if (!old.data.worker || !store.get("worker-control", old.data.worker))
          store.remove("superseded", old.id)
      }
      // The effect key is derived from the original scope. Keep a compact
      // receipt and the original digest to fence replay and later edits.
      // Never retain a second copy of a chat body, event notes or print plan.
      for (const { id: effectId, data: e } of effects) {
        if (!e.retired) {
          const retired = operationDigest(e.scope)
          const target = key("target", e.scope.target)
          const proof = e.proof ? { ...e.proof, target, ref: key("proof", e.proof.ref) } : undefined
          const compact: Effect = {
            ...e,
            state: e.state === "reserved" ? "cancelled" : e.state,
            retired,
            scope: { ...e.scope, args: {}, target },
            proof,
            reason: undefined,
          }
          store.put("effect", effectId, compact, { group: r.id, status: compact.state })
        }
        for (const bucket of [
          "receipt-check",
          "chat-submission",
          "ha-submit",
          "print-job",
          "task-submit",
          "list-submit",
          "calendar-submit",
          "calendar-owned",
          "library-submitted",
        ])
          store.remove(bucket, effectId)
      }
      for (const row of store.rows("errand", { group: r.id })) store.remove("errand", row.id)
      if (r.payload?.privateReading)
        for (const row of store.rows<{ request: string }>("spill", { group: r.session })) {
          if (row.data.request === r.id) store.remove("spill", row.id)
        }
      let waiting = false
      for (const { id: ref } of store.rows("letter-index", { group: r.id })) {
        const l = store.get<Letter>("outbox", ref)
        if (!l || l.message.ref !== r.id) continue
        if (["ready", "unknown", "sending"].includes(l.state)) {
          waiting = true
          continue
        }
        store.put(
          "outbox",
          ref,
          { ...l, trimmed: true, message: { ...l.message, text: "", media: [] } },
          { group: store.get<string>("letter-index", ref), status: l.state },
        )
        store.remove("letter-index", ref)
      }
      for (const rev of [r, ...previous.map((row) => row.data)]) {
        for (const role of ["user", "assistant"])
          store.remove("history", key(rev.session, rev.id, rev.revision, role))
        for (const bucket of ["result-event", "grant", "decision", "prepared"]) {
          for (const row of store.rows(bucket, { group: revisionOf(rev) })) store.remove(bucket, row.id)
        }
      }
      const p = store.get<Projection>("plane-sync", r.id)
      if (p?.revision === r.revision) store.remove("plane-sync", r.id)
      this.inbox.save({
        ...r,
        text: "",
        media: [],
        remaining: "",
        progress:
          r.state === "done" ? "Delivered" : r.state === "cancelled" ? "Stopped" : "Ended with an error",
        outcome: undefined,
        payload: { retired: true },
        lastFailure: undefined,
      })
      if (waiting) store.put("retire", id, expiry, { due: store.clock.now() + minute })
      else store.remove("retire", id)
    })
  }
  sweep(limit = 100) {
    const store = this.inbox.store
    for (const row of store.rows("retire", { due: store.clock.now(), limit })) this.purge(row.id)
  }
}
