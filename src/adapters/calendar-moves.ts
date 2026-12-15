import { rememberVersion, privateEvent, checkOwnedEvent, stamp, releaseSlot } from "./calendar-entry.ts"
import type { Composio } from "./communication.ts"
import type { Store } from "../core/store.ts"
import { day, key, minute, requireThat } from "../core/util.ts"
import { operationDigest, type Committer } from "../work/authority.ts"
import { moveScope } from "../work/moves.ts"
import { expireCalendar } from "../discovery/versions.ts"

type Change = ReturnType<typeof moveScope>
type Receipt = {
  stamp: string
  scope: string
  version: string
  at: number
  rejected?: boolean
  response?: string
}
export function moves(client: Composio, store: Store): Committer | undefined {
  if (!client.accounts.conditionalMoves) return
  const { proxy, target } = privateEvent(client)
  const get = async (q: Change, signal: AbortSignal, to: "previous" | "next") => {
    const r = await proxy(q.event, signal)
    requireThat(r.status === 200, "unavailable")
    return checkOwnedEvent(r.data, q.event, { ...q.previous, ...q[to] })
  }
  const epoch = () => store.get<{ revision: number }>("read-epoch", "calendar")?.revision
  return {
    commit: async (id, op, grant, signal, eligible) => {
      const q = moveScope(store, op, target.name)
      const scope = operationDigest(op),
        identity = stamp(client, target, q.event)
      requireThat(
        grant.basis === "explicit" && grant.resource === target.name && grant.argumentsDigest === scope,
        "auth",
      )
      const initial = store.get<{ stamp: string; version: string }>("calendar-owned", q.parent)
      requireThat(initial?.stamp === identity, "conflict")
      const before = epoch()
      const tag = await get(q, signal, "previous")
      requireThat(key(tag) === initial.version, "conflict")
      const schedule = await client.calendar(q.next.start, q.next.end, signal)
      requireThat(
        schedule.complete &&
          !schedule.events.some((e) =>
            e.account !== target.name || e.id !== q.event
              ? !e.transparent
              : e.start !== q.previous.start ||
                e.end !== q.previous.end ||
                !e.confirmed ||
                e.title !== q.previous.title ||
                e.place !== q.previous.place,
          ),
        "conflict",
      )
      const prior = key(tag)
      let record: Receipt | undefined
      const reserve = () =>
        store.tx(() => {
          const now = store.clock.now()
          requireThat(
            !signal.aborted &&
              eligible?.() === true &&
              !grant.revokedAt &&
              !!grant.expiresAt &&
              Date.parse(grant.expiresAt) > now &&
              grant.source.ref === q.ref &&
              before === epoch() &&
              now >= schedule.checked &&
              now - schedule.checked < minute &&
              now < Math.min(q.next.start, q.previous.start) &&
              key(initial) === key(store.get("calendar-owned", q.parent)),
            "expired",
          )
          // One upstream version permits only one attempt, even on another
          // turn while the first response is still missing.
          requireThat(store.remove("calendar-owned", q.parent), "conflict")
          record = { stamp: identity, scope, version: prior, at: now }
          requireThat(store.add("calendar-submit", id, record, { due: q.next.end + day }), "conflict")
          expireCalendar(store)
          return true
        })
      const response = await proxy(q.event, signal, { method: "PATCH", next: q.next, tag, eligible: reserve })
      requireThat(record, "unknown")
      expireCalendar(store)
      if (response.status === 412) {
        store.put("calendar-submit", id, { ...record, rejected: true }, { due: q.next.end + day })
        return
      }
      requireThat(response.status === 200, "unknown")
      const after = checkOwnedEvent(response.data, q.event, { ...q.previous, ...q.next })
      requireThat(after !== tag, "unknown")
      store.put("calendar-submit", id, { ...record, response: key(after) }, { due: q.next.end + day })
    },
    reconcile: async (id, op, signal) => {
      const receipt = store.get<Receipt>("calendar-submit", id)
      if (!receipt || receipt.rejected) return "absent"
      const q = moveScope(store, op, target.name)
      requireThat(
        receipt.scope === operationDigest(op) && receipt.stamp === stamp(client, target, q.event),
        "conflict",
      )
      const tag = await get(q, signal, "next")
      if (key(tag) === receipt.version || (receipt.response && key(tag) !== receipt.response))
        return "unknown"
      const at = store.clock.now()
      rememberVersion(store, client, target, id, q.event, tag)
      if (q.previous.start !== q.next.start || q.previous.end !== q.next.end)
        releaseSlot(store, target, q.previous, q.parent)
      expireCalendar(store)
      return { key: id, target: target.name, state: "applied", ref: q.event, at }
    },
  }
}
