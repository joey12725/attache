import { revisionOf } from "../core/inbox.ts"
import { excerpt, key, sensitive } from "../core/util.ts"
import type { Store } from "../core/store.ts"
import type { Run } from "../core/types.ts"
import type { Wake } from "../core/time-request.ts"
import { describe, type MediaSearch } from "../work/library.ts"

export type Notice = {
  id: string
  run: string
  kind: "timer" | "reminder"
  subject: "timer" | "timed" | "departure" | "calendar" | "list" | "event" | "library" | "outing" | "reply"
  when?: number
  label: string
  revision: string
}
const clean = (value: string) => {
  const safe = value
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .trim()
    .replace(/\s+/g, " ")
  return !safe || sensitive(safe) || /<[@#]|@everyone|@here|https?:/i.test(safe)
    ? "Private reminder"
    : excerpt(safe, 162)
}

// Project the live owner request, never the next internal polling deadline.
// A projected reminder is still owned by its original run and revision.
export function pendingNotice(store: Store, r: Run): Notice | undefined {
  if (r.state !== "waiting" || r.intent !== "reminder" || r.payload?.retired) return
  const id = revisionOf(r),
    now = store.clock.now()
  const notice = (subject: Notice["subject"], text: string, when?: number, proof?: unknown): Notice => {
    const label = clean(text)
    return {
      id,
      run: r.id,
      kind: subject === "timer" ? "timer" : "reminder",
      subject,
      label,
      when,
      revision: key(id, r.current, subject, label, when, proof),
    }
  }
  const wake = store.get<Wake>("wake", id)
  if (wake) {
    if (wake.run !== r.id || wake.revision !== r.revision || wake.at <= now || wake.kind === "alarm") return
    return notice(wake.kind === "timer" ? "timer" : "timed", wake.text, wake.at)
  }
  if (!r.deadline || r.deadline <= now) return
  const reply = r.payload?.replyCheck as { due: number; person: string; mine: { id: string } } | undefined
  if (reply && reply.due === r.deadline)
    return notice("reply", r.text, reply.due, [reply.person, reply.mine.id])
  const trip = r.payload?.departure as
    { checkAt: number; event: string; fingerprint: string; listTarget?: string } | undefined
  if (trip) {
    const type = trip.listTarget
      ? "list"
      : /\b(?:leave|head out|start getting ready)\b/i.test(r.text)
        ? "departure"
        : "calendar"
    return notice(type, r.text, trip.checkAt, [trip.event, trip.fingerprint, trip.listTarget])
  }
  if (r.payload?.eventRule === id) {
    const rule = store.get<{ enabled: boolean; expires: number }>("rule", id)
    const event = store.get<{ run: string; revision: number; expires: number }>("event-watch", id)
    if (
      rule?.enabled &&
      rule.expires > now &&
      event?.run === r.id &&
      event.revision === r.revision &&
      event.expires === rule.expires
    )
      return notice("event", r.text, undefined, rule.expires)
  }
  if (r.payload?.outingWatch) {
    const wait = store.get<{ request: string; revision: number }>("outing-wait", id)
    if (wait?.request === r.id && wait.revision === r.revision)
      return notice("outing", r.text, undefined, r.deadline)
  }
  if (r.payload?.libraryWatch) {
    const ref = r.payload.libraryReference as
      { item: { query: MediaSearch; target: string }; owner: string; revision: number } | undefined
    if (!ref) return
    const owner = store.get<Run>("run", ref.owner)
    if (owner?.state === "done" && owner.revision === ref.revision && !owner.payload?.retired)
      return notice("library", "When " + describe(ref.item.query) + " is ready", undefined, ref.item.target)
  }
}
