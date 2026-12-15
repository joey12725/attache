import { key } from "./util.ts"
import type { Context } from "./runtime.ts"
import type { Run } from "./types.ts"
import type { SourceRecord } from "./inbox.ts"

// Resolve a verified answer at admission. Only a direct reply may reach
// past another turn. A guessed ID, different device or stale edit is no anchor.
export function previousAnswer(ctx: Pick<Context, "run" | "turn" | "runtime">) {
  const { turn, run, runtime } = ctx,
    { store, inbox } = runtime
  const reply = turn.reply
  let old: Run | undefined
  if (reply) {
    if (reply.thread !== turn.thread || reply.venue !== turn.venue) return
    const ref = key(turn.actor, turn.source, reply.venue, reply.thread, reply.message)
    const sent = store.get<{ run: string; revision: number; kind: string }>("sent-detail", ref)
    const original = store.get<{ request: string; revision: number; event: string }>("message", ref)
    if (!!sent === !!original) return
    old = inbox.get(sent?.run ?? original!.request)
    if (
      !old ||
      (sent && (sent.kind !== "answer" || sent.revision !== old.revision)) ||
      (original && original.event !== old.current) ||
      (reply.revision !== undefined && reply.revision !== (sent?.revision ?? original?.revision))
    )
      return
  } else {
    // Only the immediately preceding request may supply an implicit subject.
    // A late reply, edit or second device cannot silently retarget a write.
    const [current, prior] = store.rows<SourceRecord>("inbox", { group: run.focus, newest: true, limit: 2 })
    if (current?.id !== run.current || !prior || prior.status === "superseded" || run.revision !== 1) return
    old = inbox.get(prior.data.request)
    if (old?.current !== prior.id) return
  }
  if (
    !old ||
    old.id === run.id ||
    old.state !== "done" ||
    !old.proof ||
    old.session !== run.session ||
    old.focus !== run.focus ||
    old.payload?.retired ||
    old.updated > turn.at
  )
    return
  const prior = inbox.source(old)
  if (
    !prior ||
    prior.at > turn.at ||
    prior.device !== turn.device ||
    prior.room !== turn.room ||
    prior.actor !== turn.actor
  )
    return

  return old
}
