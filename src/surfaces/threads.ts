import type { Context } from "../core/runtime.ts"
import { focusKey, type SourceRecord } from "../core/inbox.ts"
import type { Focus, Input, Origin, Outcome } from "../core/types.ts"
import { excerpt, key, redact, requireThat, safeURL } from "../core/util.ts"
import { Sessions } from "../providers/context.ts"
export type Thread = { id: string; venue: string; name: string; url: string; parent: string }
export interface ThreadPort {
  create(origin: Origin, topic: string, ref: string, signal: AbortSignal): Promise<Thread>
  rename?(id: string, title: string, signal: AbortSignal): Promise<void>
}
export async function branch(ctx: Context, port: ThreadPort): Promise<Outcome | undefined> {
  const { turn, run, runtime, signal } = ctx
  const match = turn.text.match(
    /^(?:\/(thread|branch|fork)(?:\s+(--full))?|take this to a thread|thread this)\s*(.*)$/is,
  )
  if (!match) return
  const full = !!match[2] || (!!match[1] && match[1] !== "thread")
  const store = runtime.store,
    session = key(run.id, "session"),
    sessions = new Sessions(store)
  const anchor = turn.reply
  const id = anchor && key(turn.actor, turn.source, anchor.venue, anchor.thread, anchor.message)
  const reply = id && store.get<{ event: string }>("message", id)
  const source = reply ? store.get<SourceRecord>("inbox", reply.event)?.turn : undefined
  const old = runtime.inbox.focus(run.focus)
  const parent = old?.last ? runtime.inbox.get(old.last) : undefined
  const topic = match[3].trim()
  const title = excerpt(
    (topic || source?.text || parent?.text || "Side conversation").replace(/\s+/g, " "),
    90,
  )
  const prior = store.get<Thread>("branch", run.id)
  const thread =
    prior ??
    (await port.create({ ...run.origin, message: anchor?.message ?? turn.message }, title, run.id, signal))
  requireThat(
    safeURL(thread.url, true) &&
      thread.venue === turn.venue &&
      thread.parent === (anchor?.message ?? turn.message),
    "conflict",
  )
  requireThat(runtime.inbox.current(ctx.fence), "cancelled")
  let first: string | undefined
  store.tx(() => {
    store.put("branch", run.id, thread)
    const focus: Focus = { session, latestAt: 0, parent: run.focus }
    const newKey = focusKey({ ...turn, thread: thread.id })
    store.add("focus", newKey, focus)
    const history = sessions.tail(run.session, full ? 100 : 5)
    const notes = history.map((x) => excerpt(redact(x.content.replace(/\s+/g, " ")), full ? 900 : 360))
    if (!full && source?.text) notes.unshift(excerpt(redact(source.text), 360))
    store.put("handoff", session, {
      parent: run.origin,
      summary: excerpt([title, ...notes.slice(0, full ? 100 : 5)].join("\n"), full ? 22_000 : 2200),
    })
    if (topic) {
      const event = key(run.id, "topic")
      const input: Input = {
        ...turn,
        event,
        message: event,
        thread: thread.id,
        text: topic,
        reply: undefined,
        revision: 1,
      }
      first = runtime.accept(input).request
    }
  })
  if (first) void runtime.process(first).catch(() => store.metric(run.id, "branch-needs-recovery"))
  return { text: "[" + thread.name + "](" + thread.url + ")" }
}
