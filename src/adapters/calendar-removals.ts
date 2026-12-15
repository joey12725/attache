import { z } from "zod"
import type { Composio } from "./communication.ts"
import type { Store } from "../core/store.ts"
import { day, Fault, key, minute, requireThat } from "../core/util.ts"
import { expireCalendar } from "../discovery/versions.ts"
import { operationDigest, type Committer } from "../work/authority.ts"
import { removalScope } from "../work/moves.ts"
import { privateEvent, stamp, checkOwnedEvent, releaseSlot } from "./calendar-entry.ts"

type RecordOfDispatch = { identity: string; scope: string; version: string; at: number; rejected?: boolean }
const deleted = z.object({
  id: z.string(),
  status: z.literal("cancelled"),
  recurringEventId: z.never().optional(),
  recurrence: z.never().optional(),
  etag: z.string().optional(),
})
// Neither an empty 204 nor inability to read the calendar proves removal.
// Read the non-recurring tombstone by ID and verify the live interval too.
export function removals(client: Composio, store: Store): Committer | undefined {
  if (!client.accounts.conditionalRemovals) return
  const { target, proxy } = privateEvent(client)
  const epoch = () => store.get<{ revision: number }>("read-epoch", "calendar")?.revision
  return {
    commit: async (id, op, grant, signal, eligible) => {
      const q = removalScope(store, op, target.name)
      const scope = operationDigest(op),
        identity = stamp(client, target, q.event)
      requireThat(
        grant.basis === "explicit" &&
          grant.operation === "delete" &&
          grant.resource === target.name &&
          grant.source.ref === q.ref &&
          grant.argumentsDigest === scope,
        "auth",
      )
      const initial = store.get<{ stamp: string; version: string }>("calendar-owned", q.parent)
      requireThat(initial?.stamp === identity, "conflict")
      const before = epoch(),
        checked = store.clock.now()
      const r = await proxy(q.event, signal)
      requireThat(r.status === 200, "unavailable")
      const tag = checkOwnedEvent(r.data, q.event, q.previous)
      requireThat(initial.version === key(tag), "conflict")
      let reserved: RecordOfDispatch | undefined
      const due = q.previous.end + day
      const reserve = () =>
        store.tx(() => {
          const now = store.clock.now()
          requireThat(
            !signal.aborted &&
              eligible?.() === true &&
              !grant.revokedAt &&
              grant.expiresAt &&
              Date.parse(grant.expiresAt) > now &&
              now >= checked &&
              now - checked < minute &&
              now < q.previous.start &&
              before === epoch() &&
              key(initial) === key(store.get("calendar-owned", q.parent)),
            "expired",
          )
          requireThat(store.remove("calendar-owned", q.parent), "conflict")
          const receipt = { identity, scope, version: initial.version, at: now }
          requireThat(store.add("calendar-submit", id, receipt, { due }), "conflict")
          expireCalendar(store)
          reserved = receipt
          return true
        })
      try {
        const response = await proxy(q.event, signal, { method: "DELETE", tag, eligible: reserve })
        requireThat(reserved, "unknown")
        expireCalendar(store)
        if (response.status === 412) {
          store.put("calendar-submit", id, { ...reserved, rejected: true }, { due })
          return
        }
        requireThat(response.status === 204, "unknown")
      } catch (error) {
        if (reserved) throw new Fault("unknown")
        throw error
      }
    },
    reconcile: async (id, op, signal) => {
      const sent = store.get<RecordOfDispatch>("calendar-submit", id)
      if (!sent || sent.rejected) return "absent"
      const q = removalScope(store, op, target.name)
      requireThat(
        sent.scope === operationDigest(op) && sent.identity === stamp(client, target, q.event),
        "conflict",
      )
      const r = await proxy(q.event, signal)
      if (r.status !== 200) return "unknown"
      const proof = deleted.safeParse(r.data)
      if (
        !proof.success ||
        proof.data.id !== q.event ||
        (proof.data.etag && key(proof.data.etag) === sent.version)
      )
        return "unknown"
      const entries = await client.events(target, q.previous.start, q.previous.end, signal)
      if (entries.some((e) => e.id === q.event)) return "unknown"
      store.tx(() => {
        releaseSlot(store, target, q.previous, q.parent)
        store.remove("calendar-owned", q.parent)
        expireCalendar(store)
      })
      return { key: id, target: target.name, state: "applied", ref: q.event, at: store.clock.now() }
    },
  }
}
