import { previousAnswer } from "../core/previous.ts"
import { isVoice } from "../core/inbox.ts"
import type { Runtime, Context } from "../core/runtime.ts"
import { terminal, type Outcome, type Run } from "../core/types.ts"
import { bounded, day, minute, hour, key, requireThat } from "../core/util.ts"
import { describe, libraryOutcome, type LibraryResult, type MediaSearch, type Library } from "./library.ts"

type Item = { query: MediaSearch; target: string; state: LibraryResult["state"]; ref: string; until: number }
type Binding = { item: Item; owner: string; revision: number; proof: string }
type Watch = { started: number; checks: number; errors: number; state?: LibraryResult["state"] }
const check =
  /^(?:(?:is|are) (?:it|that|that one|the (?:book|audiobook|movie|season)) (?:ready|available|in (?:my |the )?library|done|still (?:queued|importing))(?: now| yet)?|(?:has|did) (?:it|that) (?:finish|finished)(?: importing| downloading)?(?: yet)?|(?:please )?check (?:it|the library|the book|the request)(?: again)?|(?:what(?:'s| is) )?the library status)$/
const notify =
  /^(?:please )?(?:let me know|tell me|notify me|ping me|remind me) (?:when|once|as soon as) (?:it|that|that one|the book|the audiobook|the movie|the season)(?:(?:'s| is| becomes) (?:ready|available|in (?:my |the )?library)| (?:finishes|is done) (?:importing|downloading))$/
const action = (text: string) => {
  const body = text
    .trim()
    .toLowerCase()
    .replaceAll("’", "'")
    .replace(/\s+/g, " ")
    .replace(/[!?.]+$/, "")
    .replace(/^(?:(?:can|could|would) you )?(?:please )?/, "")
    .replace(/,? please$/, "")
  return notify.test(body) ? "notify" : check.test(body) ? "status" : undefined
}
function matchesSubject(run: Run, item: Item) {
  const kind = /\bthe (audiobook|book|movie|season)\b/i.exec(run.text)?.[1].toLowerCase()
  if (!kind) return true
  if (kind === "book") return "author" in item.query
  return item.query.kind === (kind === "audiobook" ? "audio" : kind === "season" ? "tv" : "movie")
}
const failed = (text: string): Outcome => ({ text, failed: true, private: true })
const itemOf = (run: Run) => run.payload?.libraryItem as Item | undefined
const refOf = (run: Run) => run.payload?.libraryReference as Binding | undefined
const waiting = (item: Item) => ["queued", "approval", "importing"].includes(item.state)
function sameTarget(item: Item, current: LibraryResult) {
  if (!current.target || !current.ref || current.target !== item.target) return false
  // A book request and representation are stable while importing. Seerr's
  // available item has a different reference but the same TMDB and season.
  if (item.state === "missing" || current.ref === item.ref) return true
  return !("author" in item.query) && ["available", "blocked"].includes(current.state)
}
function stillBound(app: Runtime, binding: Binding) {
  const owner = app.inbox.get(binding.owner)
  return (
    !!owner &&
    owner.revision === binding.revision &&
    owner.state === "done" &&
    owner.proof === binding.proof &&
    key(itemOf(owner)) === key(binding.item)
  )
}

export function bindLibrary(app: Runtime, run: Run) {
  if (!action(run.text)) return
  const turn = app.inbox.source(run)
  if (
    !turn ||
    turn.audience !== "owner" ||
    !turn.direct ||
    turn.media.length ||
    turn.text.trim() !== run.text.trim() ||
    (isVoice(turn.source) && !turn.consent) ||
    turn.actor !== app.settings.profile.principalRef
  )
    return
  const prior = previousAnswer({ run, turn, runtime: app })
  if (!prior?.proof) return
  const item = itemOf(prior)
  if (!item) return
  const binding: Binding = { owner: prior.id, revision: prior.revision, proof: prior.proof, item }
  run.payload = { ...run.payload, libraryReference: binding }
  app.inbox.save(run)
}
export function libraryCurrent(app: Runtime, run: Run) {
  const item = itemOf(run)
  if (!item) return true
  const binding = refOf(run)
  return app.store.clock.now() < item.until && (!binding || stillBound(app, binding))
}

export function rememberLibrary(ctx: Context, query: MediaSearch, current: LibraryResult) {
  const { runtime, turn } = ctx
  const outcome = libraryOutcome(query, current, runtime.settings.mode === "fixture")
  if (outcome.failed || !current.target || (isVoice(turn.source) && !turn.consent)) return outcome
  const live = runtime.inbox.current(ctx.fence)
  requireThat(live?.state === "running" && !ctx.signal.aborted, "cancelled")
  const item: Item = {
    query,
    target: current.target,
    ref: current.ref,
    state: current.state,
    until: runtime.store.clock.now() + 5 * minute,
  }
  live.payload = { ...live.payload, libraryItem: item }
  runtime.inbox.save(live)
  return outcome
}

// A readiness check can only inspect the already selected item. It never
// receives a committer, a standing grant or a second opportunity to enqueue.
export async function libraryFollowup(
  ctx: Context,
  library: Pick<Library, "inspect">,
): Promise<Outcome | undefined> {
  const { run, runtime: app, signal, fence, turn } = ctx,
    { store } = app,
    mode = action(run.text)
  const origin = refOf(run)
  const retry = run.payload?.libraryRefresh as Item | undefined
  if (!origin && !retry) return
  const watch = run.payload?.libraryWatch as Watch | undefined
  const now = store.clock.now(),
    item = origin?.item ?? retry!
  const target = item.target
  const current = () => !!app.inbox.current(fence) && !signal.aborted && (!origin || stillBound(app, origin))
  const invalid = () => failed("That library request changed. I can’t verify it against the earlier one.")
  if (!current()) return invalid()
  if (!matchesSubject(run, item))
    return failed("The last library item was a different kind. Which title did you mean?")
  if (watch && now >= watch.started + 7 * day)
    return failed(
      "I couldn’t verify that " +
        describe(item.query) +
        " became available within seven days. I stopped checking.",
    )
  if (origin && !watch && !retry && origin.item.until <= Math.max(now, turn.at))
    return failed("That library reference expired. Which title should I check?")
  const wantsAlert = !!watch || (mode === "notify" && !!origin)
  if (wantsAlert) {
    if (!waiting(item) && item.state !== "available")
      return failed("I don’t see an existing request to track. I haven’t queued anything.")
    const scope = key("ready", turn.actor, target)
    const prior = store.get<{ id: string; revision: number }>("library-watch", scope)
    if (prior) {
      const active = app.inbox.get(prior.id)
      if (
        active &&
        active.id !== run.id &&
        active.revision === prior.revision &&
        !terminal.has(active.state)
      ) {
        const same = active.focus === run.focus && active.session === run.session
        return {
          text: same
            ? "I’m already checking that library request."
            : "That item already has a private availability check.",
          private: true,
          evidence: [active.id],
        }
      }
    }
    store.put("library-watch", scope, { id: run.id, revision: run.revision }, { due: now + 8 * day })
  }
  const checked = await bounded(4500, (s) => library.inspect(item.query, s), signal).catch(() => undefined)
  if (!current()) return invalid()
  if (
    (checked?.target && checked.target !== target) ||
    (checked &&
      ["available", "queued", "approval", "importing", "blocked"].includes(checked.state) &&
      !sameTarget(item, checked))
  )
    return invalid()
  if (
    checked &&
    sameTarget(item, checked) &&
    (!wantsAlert || ["available", "blocked", "ambiguous"].includes(checked.state))
  ) {
    return rememberLibrary(ctx, item.query, checked)
  }
  if (!wantsAlert || !waiting(item))
    return failed("I couldn’t verify the original library item. I didn’t submit anything.")
  const live = app.inbox.current(fence)!
  const good =
    checked && sameTarget(item, checked) && ["approval", "importing", "queued"].includes(checked.state)
  const errors = good ? 0 : (watch?.errors ?? 0) + 1,
    started = watch?.started ?? now
  const end = started + 7 * day,
    at = store.clock.now()
  if (errors >= 5 || end <= at) {
    return failed(
      "I couldn’t verify that " +
        describe(item.query) +
        " became available" +
        (end <= at ? " within seven days." : " after repeated checks.") +
        " I stopped checking. No new request was made.",
    )
  }
  const state = good ? checked.state : undefined
  const next: Watch = { started, checks: (watch?.checks ?? 0) + 1, errors, state }
  const delay = errors
    ? Math.min(hour, 2 ** errors * minute)
    : at - started < hour
      ? 5 * minute
      : at - started < day
        ? 30 * minute
        : 3 * hour
  const label =
    state === "approval"
      ? "Awaiting library approval"
      : state === "importing"
        ? "Still importing"
        : state === "queued"
          ? "Queued"
          : "Library status unconfirmed"
  store.tx(() => {
    live.payload = {
      ...live.payload,
      libraryItem: undefined,
      libraryRefresh: undefined,
      libraryWatch: next,
      privateDelivery: isVoice(turn.source),
    }
    live.intent = "reminder"
    live.state = "waiting"
    live.due = Math.min(end, at + delay)
    live.lease = undefined
    live.deadline = end
    live.progress = label + " · " + describe(item.query)
    live.remaining = "Check for the exact library item and confirm one private delivery"
    if (!watch || watch.state !== state) live.updated = at
    app.inbox.save(live)
    app.plane.stage(live)
    const focus = app.inbox.focus(live.focus)
    if (
      !watch &&
      focus?.last === live.id &&
      (!focus.active || terminal.has(app.inbox.get(focus.active)?.state ?? ""))
    )
      store.put("focus", live.focus, { ...focus, active: live.id })
  })
  if (!watch) {
    await app.notice(
      live,
      "I’ll check for up to a week and let you know" +
        (isVoice(turn.source) ? " privately" : " here") +
        " when it’s in the library. You can stop this with /stop " +
        live.id.slice(0, 8) +
        ".",
      "ack",
    )
    await app.plane.flush(live.id)
  }
}

export function retryLibrary(r: Run) {
  const item = itemOf(r)
  const count = Number(r.payload?.libraryRetries ?? 0)
  if (!item || count >= 2) return
  return { libraryRefresh: item, libraryItem: undefined, libraryRetries: count + 1 }
}
