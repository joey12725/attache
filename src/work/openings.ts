import type { Card } from "../reports/attention.ts"
import { isVoice } from "../core/inbox.ts"
import { previousAnswer } from "../core/previous.ts"
import { openingRequest, previousWindow } from "./time-options.ts"
export { openingRequest } from "./time-options.ts"
import type { Followups } from "../discovery/next.ts"
import type { Context } from "../core/runtime.ts"
import type { Outcome, Run } from "../core/types.ts"
import { bounded, key, minute, requireThat, zoned } from "../core/util.ts"
import type { CalendarBinding, Plan } from "./plans.ts"

type Window = { start: number; end: number }
export type ReportEvent = { id: string; n: number; digest: string }
type Choices = {
  report?: ReportEvent
  offer?: string
  request: string
  revision: number
  scope: string
  options: Plan[]
  expires: number
  checked: number
  digest: string
}
export type ArrivalTarget = { at: number; terms: string; plan: string }
export type Selected = {
  arrival?: ArrivalTarget
  report?: ReportEvent
  listing?: string
  dispatch?: string
  offer?: string
  choice: Plan
  source: string
  revision: number
  scope: string
  digest: string
}
const selected =
  /^(?:please )?(?:(?:put|add|block|save) (?:the )?(?:(?:slot|option|time) )?(first|second|third|one|two|three|[123])(?: (?:one|slot|time|option))? (?:to|on|in) (?:my |the |your )?calendar|schedule (?:the )?(first|second|third) (?:slot|time|option|one))[.!]?$/i
const single =
  /^(?:please )?(?:(?:put|add|block|save) (?:it|that|that time|this slot|that slot|that idea) (?:on|to|in) (?:the |my |your )?calendar|hold that time on my calendar)[.!]?$/i
const minuteMs = 15 * minute
const failure = (text: string): Outcome => ({ text, private: true, failed: true })

// Include tentative holds. Leave room between recommendations so each is a
// genuinely different option. No extra travel or guest availability inferred.
export function openTimes(
  windows: Window[],
  busy: (Window & { transparent?: boolean })[],
  minutes: number,
  now: number,
) {
  const slots: Window[] = []
  const duration = minutes * minute
  for (const window of windows) {
    for (
      let start = Math.ceil(Math.max(window.start, now + 15 * minute) / minuteMs) * minuteMs;
      start + duration <= window.end;
      start += minuteMs
    ) {
      const end = start + duration
      if (!busy.some((event) => !event.transparent && event.end > start && event.start < end))
        slots.push({ start, end })
    }
  }
  const chosen: Window[] = []
  let available = slots
  while (chosen.length < 3 && available.length) {
    const distance = (slot: Window) => Math.min(...chosen.map((s) => Math.abs(s.start - slot.start)))
    const first = chosen.length
      ? available.reduce((a, b) => (distance(a) > distance(b) ? a : b))
      : available[0]
    chosen.push(first)
    available = available.filter((s) => distance(s) >= Math.max(60 * minute, duration))
  }
  return chosen.sort((a, b) => a.start - b.start)
}
export const isCalendarReply = (text: string) => single.test(text.trim())
export const isChoice = (text: string) => selected.test(text.trim()) || single.test(text.trim())
export function rememberOptions(
  ctx: Context,
  target: string,
  text: string,
  options: Plan[],
  checked: number,
  until = Infinity,
  offer?: string,
  report?: ReportEvent,
  alert = false,
) {
  const { run, runtime } = ctx
  requireThat(options.length > 0 && runtime.inbox.current(ctx.fence) && !ctx.signal.aborted, "cancelled")
  const row: Choices = {
    report,
    request: run.id,
    revision: run.revision,
    scope: key(target, run.session, run.focus),
    options,
    expires: Math.min(runtime.store.clock.now() + 10 * minute, options[0].start, until),
    checked,
    digest: key(text, options, offer, report),
    offer,
  }
  if (alert) {
    const ref = key(run.id, run.revision)
    runtime.store.put("watch-choice", ref, { ...row, scope: key(target, ref, "watch") }, { due: row.expires })
    // A delayed result cannot replace the choices in a different conversation.
    if (run.payload?.outingWatch && runtime.inbox.focus(run.focus)?.last !== run.id) return
  }
  runtime.store.put("calendar-choice", run.session, row, { due: row.expires })
}
// Goodnight openings require a reply to the exact verified private card.
// An unrelated "yes", a forwarded card or an old dispatch cannot select it.
function overnight(ctx: Context, target: string, dispatch: string): Selected | undefined {
  const {
    runtime: { store, settings },
    turn,
    run,
  } = ctx
  const reply = turn.reply
  if (
    !reply ||
    !isCalendarReply(run.text) ||
    run.text.trim() !== turn.text.trim() ||
    turn.source !== "discord" ||
    !turn.direct ||
    turn.actor !== settings.profile.principalRef ||
    turn.audience !== "owner" ||
    turn.thread ||
    reply.thread ||
    turn.venue !== settings.privateVenue ||
    reply.venue !== turn.venue ||
    (reply.revision !== undefined && reply.revision !== 1)
  )
    return
  const receipt = store.get<{ card: string; at: number; proof: string }>("attention-receipt", dispatch)
  const card = receipt && store.get<Card>("card", receipt.card)
  const pick = store.get<Selected>("attention-choice", dispatch)
  const now = store.clock.now()
  if (
    !receipt?.proof ||
    receipt.at > turn.at ||
    !card?.decision.opening ||
    card.state !== "asked" ||
    card.dispatch !== dispatch ||
    card.decision.expires <= now ||
    (card.decision.deadline ?? Infinity) <= now ||
    pick?.dispatch !== dispatch ||
    pick.source !== receipt.card ||
    !pick.offer ||
    pick.choice.start <= now ||
    pick.scope !== key(target, dispatch) ||
    pick.digest !== key(pick.source, dispatch, pick.choice, pick.offer)
  )
    return
  return pick
}
export function closeOpening(ctx: Context, pick?: Selected) {
  if (!pick?.dispatch) return
  const store = ctx.runtime.store
  const card = store.get<Card>("card", pick.source)
  if (card?.decision.opening && card.dispatch === pick.dispatch && card.state === "asked")
    store.put("card", pick.source, { ...card, state: "resolved" }, { status: "resolved" })
}
// A delayed alert may arrive after another conversation, or in a private
// handoff from a call. Only a direct reply to the exact delivered answer
// can select it there. Discovering a report number is a different operation.
function alertSelection(ctx: Context, target: string, id: string, revision: number): Selected | undefined {
  const { runtime, turn, run } = ctx,
    { store } = runtime,
    reply = turn.reply
  if (
    !reply ||
    reply.venue !== turn.venue ||
    reply.thread !== turn.thread ||
    !isCalendarReply(run.text) ||
    (reply.revision !== undefined && reply.revision !== revision) ||
    !turn.direct ||
    turn.audience !== "owner" ||
    turn.actor !== runtime.settings.profile.principalRef ||
    turn.text.trim() !== run.text.trim()
  )
    return
  const previous = runtime.inbox.get(id),
    ref = key(id, revision)
  const offered = store.get<Choices>("watch-choice", ref),
    listing = previous?.payload?.listing
  if (
    !previous?.payload?.outingAlert ||
    !previous.proof ||
    previous.revision !== revision ||
    previous.state !== "done" ||
    !previous.outcome ||
    previous.outcome.failed ||
    typeof listing !== "string" ||
    !offered ||
    offered.request !== id ||
    offered.revision !== revision ||
    offered.options.length !== 1 ||
    offered.scope !== key(target, ref, "watch") ||
    offered.digest !== key(previous.outcome.text, offered.options, offered.offer, offered.report) ||
    offered.expires <= store.clock.now() ||
    offered.checked > turn.at ||
    offered.options[0].start <= store.clock.now()
  )
    return
  const group = String(previous.payload.group)
  if (
    !runtime.outbox.verified(group) ||
    !runtime.outbox
      .letters(group)
      .some(
        ({ message, receipt }) =>
          message.kind === "answer" &&
          message.origin.venue === turn.venue &&
          message.origin.thread === turn.thread &&
          message.origin.audience === "owner" &&
          message.origin.surface === turn.source &&
          receipt?.remote === reply.message &&
          receipt.at <= turn.at,
      )
  )
    return
  return {
    choice: offered.options[0],
    source: id,
    revision,
    listing,
    scope: offered.scope,
    digest: offered.digest,
  }
}
export function selection(ctx: Context, target: string): Selected | undefined {
  const { turn, runtime, run } = ctx
  const m = selected.exec(run.text.trim())
  if (!m && !single.test(run.text.trim())) return
  const { store } = runtime
  if (turn.reply) {
    const r = turn.reply
    const detail = store.get<{ run: string; revision: number; kind: string; edition?: string }>(
      "sent-detail",
      key(turn.actor, turn.source, r.venue, r.thread, r.message),
    )
    if (detail?.edition === "attention") return overnight(ctx, target, detail.run)
    if (detail?.kind === "answer" && runtime.inbox.get(detail.run)?.payload?.outingAlert)
      return alertSelection(ctx, target, detail.run, detail.revision)
  }
  const view = deliveredOptions(ctx, target)
  if (!view) return
  const k = m ? (m[1] ?? m[2]).toLowerCase() : undefined
  const index = k ? (/^(?:first|one|1)$/.test(k) ? 0 : /^(?:second|two|2)$/.test(k) ? 1 : 2) : view.index
  return choiceAt(view, index, store.clock.now())
}

export type OptionView = {
  arrival?: ArrivalTarget
  request: string
  revision: number
  digest: string
  index?: number
  question?: string
  expires: number
}
type Delivered = {
  arrival?: ArrivalTarget
  offered: Choices
  previous: Run
  index?: number
  question?: string
}
function deliveredOptions(ctx: Context, target: string): Delivered | undefined {
  const { turn, runtime, run } = ctx,
    store = runtime.store
  const offered = store.get<Choices>("calendar-choice", run.session)
  if (
    !offered ||
    offered.expires <= store.clock.now() ||
    offered.checked > turn.at ||
    offered.scope !== key(target, run.session, run.focus)
  )
    return
  const previous = runtime.inbox.get(offered.request)
  if (
    !previous ||
    previous.state !== "done" ||
    previous.revision !== offered.revision ||
    !previous.proof ||
    previous.outcome?.failed ||
    previous.session !== run.session ||
    previous.focus !== run.focus ||
    offered.offer !== previous.outcome?.offer ||
    offered.digest !== key(previous.outcome?.text, offered.options, offered.offer, offered.report)
  )
    return
  const latest = previousAnswer(ctx)
  const origin = runtime.inbox.source(previous)
  if (!origin || origin.device !== turn.device || origin.room !== turn.room || origin.actor !== turn.actor)
    return
  if (
    !latest ||
    latest.focus !== run.focus ||
    latest.session !== run.session ||
    latest.updated > turn.at ||
    !latest.proof ||
    latest.state !== "done" ||
    latest.outcome?.failed
  )
    return
  if (latest.id === previous.id) return { previous, offered }
  // A private read of the same options can carry focus. A question never
  // supplies the explicit calendar instruction required by selection().
  const view = latest.payload?.viewedOption as OptionView | undefined
  if (
    view &&
    view.expires > store.clock.now() &&
    view.request === previous.id &&
    view.revision === previous.revision &&
    view.digest === offered.digest
  )
    return { previous, offered, index: view.index, question: view.question, arrival: view.arrival }
}
function choiceAt(
  { previous, offered, arrival }: Delivered,
  index: number | undefined,
  now: number,
): Selected | undefined {
  if (index === undefined && offered.options.length !== 1) return
  const choice = offered.options[index ?? 0]
  if (!choice || choice.start <= now) return
  return {
    choice,
    arrival: arrival?.plan === key(choice) ? arrival : undefined,
    report: offered.report,
    offer: offered.offer,
    source: previous.id,
    revision: previous.revision,
    scope: offered.scope,
    digest: offered.digest,
    listing: typeof previous.payload?.listing === "string" ? previous.payload.listing : undefined,
  }
}
export function inspectListing(ctx: Context, target: string, index?: number) {
  const view = deliveredOptions(ctx, target)
  if (!view || (!view.offered.report && typeof view.previous.payload?.listing !== "string")) return
  const { previous, offered } = view
  const cursor: OptionView = {
    arrival: index === undefined || index === view.index ? view.arrival : undefined,
    request: previous.id,
    revision: previous.revision,
    digest: offered.digest,
    expires: offered.expires,
    index: index ?? view.index ?? (offered.options.length === 1 ? 0 : undefined),
  }
  return {
    count: offered.options.length,
    question: view.question,
    cursor,
    pick: choiceAt(view, cursor.index, ctx.runtime.store.clock.now()),
  }
}
export function stillOffered(ctx: Context, ref: Selected, target: string) {
  const fresh = selection(ctx, target)
  return fresh && key(fresh) === key(ref)
}
export async function findOpenings(
  ctx: Context,
  binding?: CalendarBinding,
  followups?: Followups,
): Promise<Outcome | undefined> {
  const { turn, run, runtime, signal, fence } = ctx
  const { store, settings } = runtime,
    zone = settings.profile.timeZone
  const previous = () =>
    binding
      ? previousWindow(run, (id) => runtime.inbox.get(id), store.clock.now(), binding.target, zone)
      : undefined
  const edit = previous()
  if (run.payload?.openingRefinement && !edit)
    return failure("Those options changed or expired. What time should I look for?")
  const request = openingRequest(run.text, turn.at, zone, edit)
  if (!request) return
  if (
    !turn.direct ||
    turn.actor !== settings.profile.principalRef ||
    turn.audience !== "owner" ||
    turn.media.length ||
    !["discord", "t3", "glasses", "discord-voice"].includes(turn.source) ||
    (isVoice(turn.source) && !turn.consent) ||
    turn.text.trim() !== run.text.trim()
  )
    return failure("I can look for calendar openings in a private conversation.")
  if (!binding) return failure("I couldn’t check the calendars here.")
  const { windows, title, length, query } = request
  const now = store.clock.now()
  if (turn.at > now + minute || now - turn.at > 30 * minute)
    return failure("That planning request is out of date.")
  const start = windows[0].start,
    end = windows.at(-1)!.end
  const cal = await bounded(
    4000,
    async (s) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const before = followups?.port.revision?.("calendar", "")
        const read = await binding.read(start, end, s)
        if (before === followups?.port.revision?.("calendar", "")) return read
      }
    },
    signal,
  ).catch(() => undefined)
  requireThat(runtime.inbox.current(fence) && !signal.aborted, "cancelled")
  const readAt = store.clock.now()
  if (edit && key(previous()) !== key(edit))
    return failure("The earlier request changed. I’ve dropped those options.")
  if (
    !cal?.complete ||
    !Number.isSafeInteger(cal.checked) ||
    cal.checked > readAt ||
    readAt - cal.checked >= minute ||
    cal.events.some((e) => !Number.isSafeInteger(e.start) || !Number.isSafeInteger(e.end) || e.start >= e.end)
  )
    return failure("I couldn’t verify all your calendars, so I don’t have reliable openings yet.")
  const live = runtime.inbox.current(fence)!
  const expires = Math.min(readAt + 10 * minute, turn.at + 10 * minute, end)
  requireThat(expires > readAt, "expired")
  live.payload = { ...live.payload, openingSearch: { target: binding.target, zone, query, expires } }
  runtime.inbox.save(live)
  followups?.availability(ctx, cal, Math.min(expires, cal.checked + minute))
  const options = openTimes(windows, cal.events, length, readAt).map((w) => ({ ...w, title }))
  const proof = key(
    cal.checked,
    cal.events.map((e) => [e.id, e.account, e.start, e.end]),
    start,
    end,
  )
  if (!options.length)
    return {
      text: "I didn’t find " + length + " free minutes in that window.",
      evidence: [proof],
      private: true,
    }
  const fmt = (ms: number, full: boolean) =>
    new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hour: "numeric",
      minute: "2-digit",
      ...(full ? { weekday: "short", month: "short", day: "numeric" } : { timeZoneName: "short" }),
    }).format(ms)
  const short = (at: number, showDay: boolean) =>
    new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hour: "numeric",
      ...(zoned(at, zone).minute ? { minute: "2-digit" as const } : {}),
      ...(showDay ? { weekday: "long" as const } : {}),
    }).format(at)
  const text = isVoice(turn.source)
    ? [
        length + " minutes for “" + title + "”.",
        ...options.map((o, i) => i + 1 + ". " + short(o.start, true) + " to " + short(o.end, false) + "."),
        "Nothing booked.",
      ].join(" ")
    : [
        title + " · " + length + " minutes",
        ...options.map((o, i) => i + 1 + ". " + fmt(o.start, true) + " – " + fmt(o.end, false)),
        "Calendar openings only. Nothing booked.",
      ].join("\n")
  rememberOptions(ctx, binding.target, text, options, cal.checked)
  return { text, evidence: [proof], private: true }
}
