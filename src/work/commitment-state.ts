import type { Store } from "../core/store.ts"
import type { Projection, Run } from "../core/types.ts"
import type { Commitment, Resolution } from "./intake.ts"
import { key } from "../core/util.ts"

export type Tracking = {
  item: Commitment
  refs: string[]
  resolution?: undefined
  reminded?: boolean
  revision?: number
  generation?: number
  afterResolution?: number
}
export type Closed = {
  generation: number
  resolution: { observed: number; kind: Resolution["kind"]; receipt: string }
}
export type IntakeRecord = Tracking | Closed
export type Head = { id: string; version: number; digest: string; withdrawn?: boolean }
export function headID(c: Pick<Commitment, "source" | "ref">) {
  return key(c.source, c.ref)
}
// The Plane row can outlive a corrected source or a reply in a different
// channel. A waiting projection alone cannot prove that the request is open.
export function activeCommitment(store: Store, r: Run) {
  if (r.intent !== "obligation" || r.state !== "waiting") return
  const data = store.get<IntakeRecord>("intake", r.id)
  if (!data || data.resolution || data.revision !== r.revision || data.item.ref !== r.current) return
  const head = store.get<Head>("intake-head", headID(data.item))
  if (
    !head ||
    head.withdrawn ||
    head.id !== r.id ||
    head.version !== data.item.version ||
    head.digest !== key(data.item)
  )
    return
  return data
}
export type PlaneVersion = Pick<Projection, "version" | "revision">
export function taskCommitment(
  store: Store,
  id: string,
  item: string,
  code: string,
  projection?: PlaneVersion,
) {
  const r = store.get<Run>("run", id)
  if (!r || r.plane?.id !== item || r.plane.key !== code || !activeCommitment(store, r)) return
  const p = store.get<Projection>("plane-sync", id)
  if (
    !p ||
    p.revision !== r.revision ||
    projection?.version !== p.version ||
    projection.revision !== r.revision
  )
    return
  return r
}
export function discardTaskIndex(store: Store) {
  store.remove("task-cache", "index")
  store.remove("task-cache", "next")
  store.remove("task-cache", "loading")
}
