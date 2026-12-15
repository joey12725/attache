import type { Context } from "../core/runtime.ts"
import { terminal, type Outcome, type Run } from "../core/types.ts"
import { isVoice, revisionOf } from "../core/inbox.ts"
import { day, hour, key, minute, requireThat } from "../core/util.ts"
import { outingEpoch } from "./outing-signals.ts"

export type OutingWindow = { start: number; end: number; free: boolean; artist: boolean; maxCents?: number }
export type Watch = {
  scope: string
  window: OutingWindow
  checks: number
  misses: number
  lastGood?: number
  lastReceipt?: string
  lastEpoch?: number
  next: number
  missed?: boolean
}
export const watchOf = (r: Run) => r.payload?.outingWatch as Watch | undefined

// Explicit, finite requests from the principal. Reuse the same date parser
// and filtering as an interactive outing search. A second instruction, a
// recipient or an unsupported constraint must not be silently discarded.
export function alertQuery(text: string) {
  const body = text
    .trim()
    .normalize("NFKC")
    .toLowerCase()
    .replaceAll("’", "'")
    .replace(/\s+/g, " ")
    .replace(/[?!.]+$/, "")
  const match =
    /^(?:please )?(?:let me know|notify me|ping me|tell me) (?:if|when|once|as soon as) (.+?) (today|tonight|tomorrow|this weekend|next week|in the next (?:7|seven) days)(?: (morning|afternoon|evening|night))?(?: (?:that )?(?:i can (?:make|attend)|(?:fits|works with) my calendar))?$/.exec(
      body,
    )
  if (!match) return
  const subject = match[1]
    .replace(/^(?:there(?:'s| is| are)|you (?:see|find|spot)) /, "")
    .replace(/^(?:a|an|any|something) /, "")
    .replace(/ (?:comes up|opens up|that i can make|i can make|that fits my calendar)$/, "")
  const artist =
    /^(?:free )?(?:shows? by (?:an artist|artists) i like|artist i like (?:plays|is playing)|one of my favorite artists is playing)$/.test(
      subject,
    )
  if (!artist && !/^(?:free(?: to do)?|(?:free |local )?events?)$/.test(subject)) return
  return [
    "Any",
    subject.startsWith("free") ? "free" : "",
    artist ? "shows by artists I like" : "events",
    match[2],
    match[3],
  ]
    .filter(Boolean)
    .join(" ")
}
export function watchScope(ctx: Context, window: OutingWindow, target: string) {
  return key(
    ctx.turn.actor,
    ctx.turn.venue,
    ctx.turn.thread,
    ctx.runtime.settings.profile.timeZone,
    target,
    window.start <= ctx.turn.at ? 0 : window.start,
    window.end,
    window.artist,
    window.free,
  )
}
// Reserve the requested window before either network read. A repeated
// request during a change or a lost acknowledgement must not create another
// answer just because the listing is now a match.
export function claimWatch(ctx: Context, scope: string, end: number): Outcome | undefined {
  const { runtime, run } = ctx,
    db = runtime.store
  return db.tx(() => {
    requireThat(runtime.inbox.current(ctx.fence) && !ctx.signal.aborted, "cancelled")
    const previous = db.get<{ request: string; revision: number }>("outing-owner", scope)
    const owner = previous && runtime.inbox.get(previous.request)
    if (owner && owner.id !== run.id && owner.revision === previous!.revision && !terminal.has(owner.state)) {
      if (owner.state === "waiting" && watchOf(owner)) {
        owner.due = Math.min(owner.due ?? Infinity, db.clock.now())
        runtime.inbox.save(owner)
      }
      return {
        text:
          owner.state === "delivering"
            ? "I’m checking delivery of the first match."
            : "I’m already checking that window.",
        private: true,
        evidence: [owner.id],
      }
    }
    db.put("outing-owner", scope, { request: run.id, revision: run.revision }, { due: end + day })
  })
}
export async function keepLooking(
  ctx: Context,
  window: OutingWindow,
  scope: string,
  started: number,
  epoch: number,
  receipt?: string,
): Promise<Outcome | undefined> {
  const { run, runtime: app, turn } = ctx,
    db = app.store,
    now = db.clock.now()
  const prior = watchOf(run),
    live = app.inbox.current(ctx.fence)
  requireThat(live?.state === "running" && !ctx.signal.aborted, "cancelled")
  if (window.end <= now)
    return {
      text: "The requested window closed before I could confirm a match.",
      failed: true,
      private: true,
    }
  const fresh = receipt && epoch === outingEpoch(db) ? receipt : undefined
  const remaining = window.end - now,
    misses = fresh ? 0 : (prior?.misses ?? 0) + 1
  const cadence = remaining > day ? hour : remaining > 4 * hour ? 30 * minute : 10 * minute
  const retry =
    epoch !== outingEpoch(db)
      ? 30_000
      : misses
        ? Math.min(cadence, 2 ** Math.min(4, misses) * minute)
        : cadence
  const limit = remaining > minute ? window.end - minute : window.end
  const next = Math.min(now + retry, limit)
  const missed =
    !!prior &&
    (!!prior.missed ||
      started - prior.next > 15 * minute ||
      started - (prior.lastGood ?? run.created) > 2 * hour)
  const watch: Watch = {
    scope,
    window,
    missed,
    checks: (prior?.checks ?? 0) + 1,
    misses,
    lastGood: fresh ? now : prior?.lastGood,
    lastReceipt: fresh ?? prior?.lastReceipt,
    lastEpoch: fresh ? epoch : prior?.lastEpoch,
    next,
  }
  db.tx(() => {
    live.payload = {
      ...live.payload,
      outingWatch: watch,
      listing: undefined,
      privateDelivery: isVoice(turn.source),
    }
    live.intent = "reminder"
    live.state = "waiting"
    live.lease = undefined
    live.due = next
    live.deadline = window.end
    live.progress = fresh ? "No verified match yet" : "Waiting for a complete listing and calendar check"
    live.remaining = "Recheck the requested dates and notify once if a match is verified"
    if (!prior || !!prior.misses !== !!misses) live.updated = now
    app.inbox.save(live)
    if (!prior || !!prior.misses !== !!misses || now >= prior.next) app.plane.stage(live)
    db.put(
      "outing-wait",
      revisionOf(live),
      { request: live.id, revision: live.revision, checked: started },
      { due: window.end + day },
    )
    const focus = app.inbox.focus(live.focus)
    if (
      !prior &&
      focus?.last === live.id &&
      (!focus.active || terminal.has(app.inbox.get(focus.active)?.state ?? ""))
    )
      db.put("focus", live.focus, { ...focus, active: live.id })
  })
  if (!prior) {
    const end = new Intl.DateTimeFormat("en-US", {
      timeZone: app.settings.profile.timeZone,
      weekday: "short",
      month: "short",
      day: "numeric",
    }).format(window.end - 1)
    const prefix = fresh ? "" : "I couldn’t verify everything yet. "
    const what =
      (window.free ? "a free " : "a ") + (window.artist ? "show by an artist you like" : "local event")
    await app.notice(
      live,
      prefix +
        "I’ll check through " +
        end +
        " and let you know once" +
        (isVoice(turn.source) ? " privately" : "") +
        " if " +
        what +
        " fits your calendar.",
      "ack",
    )
  }
}
// "Tell me if" needs no negative midnight notification. Retain evidence of
// the last actual check. A missed window is a failure, never a made-up match.
export async function closeWatch(ctx: Context, watch: Watch): Promise<Outcome | undefined> {
  const app = ctx.runtime,
    db = app.store,
    live = app.inbox.current(ctx.fence)
  requireThat(live?.state === "running" && !ctx.signal.aborted, "cancelled")
  db.remove("outing-wait", revisionOf(live))
  if (
    watch.missed ||
    watch.misses ||
    !watch.lastGood ||
    !watch.lastReceipt ||
    watch.lastEpoch !== outingEpoch(db) ||
    watch.window.end - watch.lastGood > 2 * minute
  ) {
    return {
      text: "I couldn’t verify the listings and your calendar through the end of that window. I didn’t save anything.",
      failed: true,
      private: true,
    }
  }
  db.tx(() => {
    live.state = "done"
    live.updated = db.clock.now()
    live.lease = undefined
    live.due = undefined
    live.progress = "Window closed without a verified match"
    live.remaining = ""
    live.proof = key("closed", revisionOf(live), watch.scope, watch.checks, watch.lastGood, watch.lastReceipt)
    app.inbox.save(live)
    app.plane.stage(live)
  })
  await app.plane.flush(live.id)
}
