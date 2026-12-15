import type { Context, Runtime } from "../core/runtime.ts"
import { key, minute, requireThat } from "../core/util.ts"
import type { Committer, Effect } from "./authority.ts"

type Wait = {
  action: "calendar" | "calendar-move" | "calendar-remove" | "message" | "library" | "print"
  effect: string
  progress: string
  next: string
  notice: string
  until?: number
}
// The original intent, target, action and evidence survive a missing response.
// Waking one of these runs reads the original receipt, never a new submission.
export async function waitForReceipt(ctx: Context, q: Wait) {
  const { runtime, fence, signal } = ctx,
    { store } = runtime
  const r = runtime.inbox.current(fence),
    now = store.clock.now()
  requireThat(r && !signal.aborted, "cancelled")
  const notify = !r.payload?.effect
  r.intent = "errand"
  r.state = "waiting"
  r.lease = undefined
  r.deadline ??= Math.min(q.until ?? Infinity, now + 10 * minute)
  r.payload = { ...r.payload, effect: q.effect, errand: q.action }
  r.progress = q.progress
  r.remaining = q.next
  r.due = Math.min(r.deadline, now + Math.min(minute, 2000 * 2 ** Math.min(r.attempt - 1, 5)))
  store.tx(() => {
    runtime.inbox.save(r)
    runtime.plane.stage(r)
  })
  if (notify) await runtime.notice(r, q.notice, "ack")
}
// Cancellation revokes new submissions. Messages already issued still need
// read-only reconciliation after an edit, a stop or a restart.
export async function lateReceipts(
  runtime: Runtime,
  adapters: Map<string, Committer>,
  onSettled?: (effect: Effect) => void,
) {
  const { store } = runtime,
    now = store.clock.now()
  let checked = 0
  for (const { data: e } of ["submitted", "ambiguous"].flatMap((status) =>
    store.rows<Effect>("effect", { status }),
  )) {
    const run = runtime.inbox.get(e.run),
      port = adapters.get(e.scope.action)
    if (
      !port ||
      !run ||
      runtime.active.has(e.run) ||
      (run.revision === e.revision && run.state === "waiting") ||
      (store.get<number>("receipt-check", e.id) ?? 0) > now
    )
      continue
    store.put("receipt-check", e.id, now + 5 * minute)
    const result = await runtime.authority.reconcile(e, port)
    if (!["submitted", "ambiguous"].includes(result.state)) {
      onSettled?.(result)
      store.remove("receipt-check", e.id)
      store.metric(e.run, "late-receipt", { state: result.state })
      for (const row of store.rows<{ op: Effect["scope"]; revision: number }>("errand", { group: e.run })) {
        if (row.data.revision === e.revision && key(row.data.op) === key(e.scope)) {
          const state = result.state === "verified" ? "verified" : "blocked"
          store.put(
            "errand",
            row.id,
            { ...row.data, state, receipt: result.proof?.ref },
            { group: e.run, status: state },
          )
        }
      }
    }
    if (++checked === 4) return
  }
}
