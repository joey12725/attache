import type { Store } from "../core/store.ts"
import type { Run } from "../core/types.ts"
import { day } from "../core/util.ts"
import { subscriptionModel } from "./catalog.ts"

// A setting is not conversation content. An explicit one-turn request such
// as "/model sol Write a draft" remains a normal turn.
export const modelControl = (text: string) =>
  /^\/(?:models|model(?:\s+(?:last|auto|astra|sol|luna|fallback))?)$/i.test(text.trim())

type Use = {
  name: "model-request"
  role: "builder" | "chat"
  revision: number
  selected: string
  reported: boolean
  mismatch?: boolean
}

export function modelRequest(
  store: Store,
  request: string,
  revision: number,
  role: Use["role"],
  selected?: string,
  upstream?: string,
  mismatch = false,
) {
  if (!subscriptionModel.safeParse(selected).success || !selected) return
  store.metric(request, "model-request", {
    revision,
    role,
    selected,
    reported: !mismatch && upstream === selected,
    ...(mismatch ? { mismatch: true } : {}),
  })
}

type RouteUse = {
  name: "route"
  route: string
  reason: string
  effort: string
  priority: boolean
  revision?: number
  router?: string
}
const routeLine = (r: RouteUse) =>
  "\nRoute · " +
  r.route +
  " · effort " +
  r.effort +
  " · " +
  (r.priority ? "fast" : "normal") +
  " · " +
  (r.router ?? r.reason)

// Use the actual attempts belonging to this private conversation. Today's
// inventory, a sticky family, or the previous revision cannot prove a label.
export function lastModels(store: Store, run: Run) {
  const found = new Map<Use["role"], { text: string; seq: number }>()
  const now = store.clock.now()
  for (const { data: r } of store.rows<Run>("run", { group: run.focus, newest: true, limit: 64 })) {
    if (
      r.session !== run.session ||
      r.id === run.id ||
      r.origin.audience !== "owner" ||
      r.payload?.privateReading ||
      r.payload?.retired ||
      r.state === "cancelled"
    )
      continue
    const metrics = store.rows<Use | RouteUse>("metric", { group: r.id, newest: true, limit: 80 })
    // The route this revision ran on: family, effort, speed and, when Jev decided, its reason.
    const routed = metrics
      .map((x) => x.data)
      .find((m): m is RouteUse => m.name === "route" && (m as RouteUse).revision === r.revision)
    for (const { data, seq, updated } of metrics) {
      const m = data as Use
      if (
        m.name !== "model-request" ||
        m.revision !== r.revision ||
        updated > now ||
        now - updated > 14 * day ||
        !subscriptionModel.safeParse(m.selected).success
      )
        continue
      if (m.role === "chat" && (!r.proof || r.state !== "done")) continue
      if (m.role !== "builder" && m.role !== "chat") continue
      if ((found.get(m.role)?.seq ?? 0) >= seq) continue
      const title = m.role === "builder" ? "Last builder" : "Last chat completion"
      found.set(m.role, {
        seq,
        text:
          title +
          " · " +
          m.selected +
          (m.mismatch
            ? " requested · provider mismatch · held"
            : m.reported
              ? " · provider reported this release"
              : " requested · upstream unreported") +
          (m.role === "chat" && routed ? routeLine(routed) : ""),
      })
    }
  }
  return (
    [...found.values()]
      .sort((a, b) => b.seq - a.seq)
      .map((x) => x.text)
      .join("\n") || "I don’t have a recent Codex chat or builder request recorded in this conversation."
  )
}
