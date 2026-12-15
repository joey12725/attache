import { z } from "zod"
import type { Store } from "../core/store.ts"
import type { Run } from "../core/types.ts"
import { minute, requireThat } from "../core/util.ts"

type Cursor = { sequence: number; at: number }
type Scheduled = { request: string; revision: number; checked: number }
const change = z.object({ sequence: z.int().positive(), at: z.int().positive() }).strict()
export const outingEpoch = (db: Store) => db.get<number>("outing-epoch", "inputs") ?? 0

// A change is a prompt to look again. It supplies no listing or calendar
// contents, confers no authority and cannot qualify a match on its own.
export function wakeOutings(db: Store) {
  db.tx(() => {
    const now = db.clock.now()
    db.put("outing-epoch", "inputs", outingEpoch(db) + 1)
    for (const { id, data: w } of db.rows<Scheduled>("outing-wait")) {
      const r = db.get<Run>("run", w.request)
      if (
        !r?.payload?.outingWatch ||
        r.revision !== w.revision ||
        !["waiting", "running"].includes(r.state)
      ) {
        db.remove("outing-wait", id)
        continue
      }
      if (r.state !== "waiting") continue
      const due = Math.max(now, w.checked + 30_000)
      if (due >= (r.due ?? Infinity)) continue
      r.due = due
      db.put("run", r.id, r, { status: r.state, group: r.focus, due })
    }
  })
}
export function listingsChanged(db: Store, raw: unknown) {
  const row = change.parse(raw),
    now = db.clock.now()
  requireThat(row.at <= now && now - row.at < 5 * minute, "expired")
  return db.tx(() => {
    const prior = db.get<Cursor>("outing-epoch", "publisher")
    if (prior?.sequence === row.sequence) {
      requireThat(prior.at === row.at, "conflict")
      return { accepted: false }
    }
    requireThat(!prior || (row.sequence > prior.sequence && row.at >= prior.at), "conflict")
    db.put("outing-epoch", "publisher", row)
    db.put("read-epoch", "events", { at: now, revision: row.sequence })
    wakeOutings(db)
    return { accepted: true }
  })
}
