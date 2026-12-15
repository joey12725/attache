import { flexibleBlock } from "./time-options.ts"
import type { Followups } from "../discovery/next.ts"
import { beginAppointment, completeAppointment, pendingWrite, type Response } from "./appointment.ts"
import { planTime, calendarCommand as command } from "./plan-time.ts"
export { planTime } from "./plan-time.ts"
import { removeAppointment } from "./remove-appointment.ts"
import { calendarRemoval } from "./plan-time.ts"
import { moveCalendar } from "./moves.ts"
import { closeOpening, findOpenings, isChoice, selection, stillOffered, type Selected } from "./openings.ts"
import { reportPlan, type ReportNumber } from "../reports/links.ts"
import { isVoice } from "../core/inbox.ts"
import { lateReceipts, waitForReceipt } from "./receipts.ts"
import type { Context, Runtime } from "../core/runtime.ts"
import type { Outcome } from "../core/types.ts"
import { bounded, dateAt, key, minute, requireThat, sensitive } from "../core/util.ts"
import type { Calendar } from "../surfaces/lookups.ts"
import { operationDigest, type Committer, type Effect, type Operation } from "./authority.ts"

export type Plan = { title: string; start: number; end: number; place?: string }
export type CalendarBinding = {
  target: string
  read: (start: number, end: number, signal: AbortSignal) => Promise<Calendar>
  write: Committer
  move?: Committer
  remove?: Committer
}
const fail = (text: string): Outcome => ({ failed: true, private: true, text })
const same = (event: Plan, p: Plan) =>
  event.start === p.start &&
  event.end === p.end &&
  (!p.place || p.place === event.place) &&
  event.title.trim().toLowerCase() === p.title.trim().toLowerCase()
// Carry the destination's actual calendar identity through a verified
// delivery. A receipt is necessary before an implicit follow-up can use it.
function confirmed(ctx: Context, account: string, subject: string, pick?: Selected) {
  const r = ctx.runtime.inbox.current(ctx.fence)
  requireThat(r && !ctx.signal.aborted, "cancelled")
  if (!account || !subject || sensitive(subject)) return
  if (pick?.arrival && pick.arrival.at !== pick.choice.start && pick.arrival.plan === key(pick.choice))
    ctx.runtime.store.put("event-arrival", key(account, subject), pick.arrival, { due: pick.choice.start })
  r.payload = { ...r.payload, appointment: { account, subject } }
  ctx.runtime.inbox.save(r)
}
export class Plans {
  binding?: CalendarBinding
  followups?: Followups
  current?: (ref: Selected) => boolean
  listing?: {
    fromReport: (ctx: Context, target: string, reference: ReportNumber) => Selected | undefined
    verify: (pick: Selected, signal: AbortSignal) => Promise<boolean>
    current: (pick: Selected) => boolean
  }
  constructor(binding?: CalendarBinding, current?: Plans["current"]) {
    this.binding = binding
    this.current = current
  }
  async handle(ctx: Context): Promise<Outcome | undefined> {
    if (calendarRemoval(ctx.run.text) || ctx.run.payload?.errand === "calendar-remove")
      return removeAppointment(ctx, this.binding)
    if (ctx.run.payload?.calendarEdit) return moveCalendar(ctx, this.binding)
    const { run, turn, signal, runtime, fence } = ctx,
      store = runtime.store
    const now = store.clock.now(),
      zone = runtime.settings.profile.timeZone,
      text = run.text.trim()
    const pending = run.payload?.errand === "calendar",
      number = reportPlan(text)
    const response = run.payload?.appointmentResponse as Response | undefined
    if (!response && !pending && !number && !isChoice(text) && !command.test(text))
      return findOpenings(ctx, this.binding, this.followups)
    if (!this.binding) return fail("I don’t have a private calendar connected here.")
    if (
      !turn.direct ||
      turn.actor !== runtime.settings.profile.principalRef ||
      turn.audience !== "owner" ||
      turn.media.length ||
      !["discord", "t3", "glasses", "discord-voice"].includes(turn.source) ||
      (isVoice(turn.source) && !turn.consent) ||
      text !== turn.text.trim() ||
      sensitive(text) ||
      /\[.*removed\]/i.test(text)
    )
      return fail("I need that plan directly in a private conversation.")
    const selected = () =>
      number
        ? this.listing?.fromReport(ctx, this.binding!.target, number)
        : selection(ctx, this.binding!.target)
    if (response?.interrupted) {
      const previous = await this.superseded(ctx, this.binding)
      if (previous) return previous
    }
    if (response?.cancel)
      return { text: "I’ve dropped the unfinished plan. Nothing went on the calendar.", private: true }
    const pick = response
      ? undefined
      : pending
        ? (run.payload?.calendarSelection as Selected | undefined)
        : selected()
    if (number && !pick)
      return fail(
        "I couldn’t match that report item to an available event with a verified start and end. I haven’t added anything.",
      )
    const exact = pick?.choice ?? planTime(text, turn.at, zone)
    if (isChoice(text) && !pick)
      return fail("I can’t match that to a current set of openings. Which day and time did you want?")
    const draft = exact
      ? undefined
      : (response?.draft ?? beginAppointment(text, turn.at, zone, this.binding.target))
    const valid = () =>
      !draft ||
      (this.binding?.target === draft.target && draft.zone === zone && draft.expires > store.clock.now())
    if (!pending && !valid()) return fail("That plan expired or the calendar changed. Nothing was added.")
    const completed = draft ? completeAppointment(draft, turn.at) : undefined
    if (completed?.question && draft && !pending) {
      const live = runtime.inbox.current(fence)
      requireThat(live && live.state === "running" && !signal.aborted, "cancelled")
      live.payload = {
        ...live.payload,
        appointmentQuestion: { draft, digest: key(draft, completed.question) },
      }
      runtime.inbox.save(live)
      return { text: completed.question, private: true }
    }
    const plan = exact ?? completed?.plan
    if (!plan)
      return fail(
        "What’s the exact event, day and time range? For example, “Schedule game night tomorrow from 6 to 8 pm.”",
      )
    const listing = !!(pick?.listing || pick?.report)
    const isCurrent = () =>
      valid() &&
      !signal.aborted &&
      !!runtime.inbox.current(fence) &&
      (!pick ||
        ((number ? key(selected()) === key(pick) : !!stillOffered(ctx, pick, this.binding!.target)) &&
          (!pick.offer || this.current?.(pick) === true) &&
          (!listing || !!this.listing?.current(pick))))
    const op: Operation = {
      action: "calendar-inferred",
      capability: "internal-write",
      target: this.binding.target,
      args: { ...plan, ref: run.current, confirmed: true, actorVerified: true },
    }
    const id = key(run.id, "main", operationDigest(op)),
      prior = store.get<Effect>("effect", id)
    if (pending && run.payload?.effect !== id)
      return fail("The calendar binding changed. I won’t submit this again.")
    const fmt = (at: number, full = false) =>
      new Intl.DateTimeFormat("en-US", {
        timeZone: zone,
        ...(full ? ({ weekday: "short", month: "short", day: "numeric" } as const) : {}),
        hour: "numeric",
        minute: "2-digit",
        timeZoneName: "short",
      }).format(at)
    const description =
      [plan.title, plan.place].filter(Boolean).join(" · ") +
      " · " +
      fmt(plan.start, true) +
      " – " +
      fmt(plan.end, dateAt(plan.start, zone) !== dateAt(plan.end, zone))
    let result = prior
    if (prior && ["ambiguous", "submitted"].includes(prior.state))
      result = await runtime.authority.reconcile(prior, this.binding.write)
    else if (!prior || prior.state === "reserved") {
      if (pending && !prior) return fail("I lost the original calendar receipt. I won’t resubmit.")
      if (turn.at > now + minute || now - turn.at > 30 * minute || plan.start <= now)
        return fail("That calendar request is out of date.")
      const previous = store
        .rows<Effect>("effect", { group: run.id })
        .some(
          (x) =>
            x.data.revision !== run.revision &&
            x.data.scope.action === op.action &&
            ["verified", "submitted", "ambiguous"].includes(x.data.state),
        )
      if (previous)
        return fail("I’ve already submitted the earlier plan. Which existing event should I change?")
      if (!pick) {
        const live = runtime.inbox.current(fence)
        requireThat(live?.state === "running" && !signal.aborted, "cancelled")
        live.payload = {
          ...live.payload,
          appointmentWorking: pendingWrite(
            plan,
            this.binding.target,
            zone,
            draft?.expires ?? turn.at + 10 * minute,
          ),
        }
        runtime.inbox.save(live)
      }
      if (pick && listing && !(await this.listing?.verify(pick, signal)))
        return fail("That listing changed or I couldn’t verify it. I haven’t put it on the calendar.")
      if (!isCurrent()) return fail("That opening has changed. I haven’t added anything.")
      const schedule = await bounded(4000, (s) => this.binding!.read(plan.start, plan.end, s), signal)
      const readAt = store.clock.now()
      if (!schedule.complete || schedule.checked > readAt || readAt - schedule.checked > minute)
        return fail("I couldn’t check all the calendars. I’ve held off on adding this.")
      const overlaps = schedule.events.filter((e) => e.end > plan.start && e.start < plan.end)
      const duplicate = overlaps.find((e) => e.confirmed && same(e, plan))
      if (duplicate) {
        if (isCurrent()) {
          closeOpening(ctx, pick)
          confirmed(ctx, duplicate.account, duplicate.id, pick)
        }
        return {
          text: "It’s already on the calendar. " + description,
          evidence: [duplicate.id],
          private: true,
        }
      }
      if (overlaps.some((e) => !e.transparent))
        return fail("That time overlaps another calendar entry. I haven’t added a second event.")
      requireThat(!signal.aborted && runtime.inbox.current(fence), "cancelled")
      if (pick) {
        if (!isCurrent())
          return fail("Those openings changed while I was checking. I haven’t added the event.")
        const active = runtime.inbox.current(fence)!
        active.payload = { ...active.payload, calendarSelection: pick }
        runtime.inbox.save(active)
      }
      const basis = /^confirmed plan\b/i.test(text) ? "standing" : "explicit"
      const grant = runtime.authority.issue(
        run,
        op,
        basis,
        run.current,
        Math.min(plan.start, turn.at + 30 * minute, draft?.expires ?? Infinity),
      )
      const writer = this.binding.write
      result = await runtime.authority.execute(
        fence,
        op,
        grant,
        {
          commit: (id, op, grant, s, eligible) => {
            const current = () => !s.aborted && eligible?.() !== false && isCurrent()
            requireThat(current(), "expired")
            // Listings can change during account lookup or while other calendars
            // are checked. Verify again at the actual dispatch boundary.
            const refresh =
              pick && listing
                ? async (signal: AbortSignal) => {
                    requireThat(current() && (await this.listing?.verify(pick, signal)), "expired")
                  }
                : undefined
            return writer.commit(id, op, grant, s, current, refresh)
          },
          reconcile: (id, op, s) => writer.reconcile(id, op, s),
        },
        signal,
      )
    }
    const live = runtime.inbox.current(fence)
    requireThat(live && !signal.aborted, "cancelled")
    if (result?.state === "verified" && result.proof?.state === "applied") {
      closeOpening(ctx, pick)
      if (result.proof.ref) confirmed(ctx, this.binding.target, result.proof.ref, pick)
      if (
        result.proof.ref &&
        (pick
          ? flexibleBlock(pick, runtime.inbox.get(pick.source), this.binding.target, zone)
          : completed?.plan || planTime(text, turn.at, zone))
      ) {
        const changed = runtime.inbox.current(fence)!
        changed.payload = { ...changed.payload, editableAppointment: result.id }
        runtime.inbox.save(changed)
      }
      return {
        text:
          (runtime.settings.mode === "fixture"
            ? "Added to the simulated calendar. "
            : "On " + runtime.settings.profile.name + "’s calendar. ") + description,
        evidence: [result.proof.ref],
        private: true,
      }
    }
    if (!result || result.state === "failed")
      return fail("I couldn’t verify this calendar entry. I won’t repeat the submission.")
    if (run.deadline !== undefined && now >= run.deadline)
      return fail("I still can’t see this on the calendar. I won’t add a duplicate.")
    await waitForReceipt(ctx, {
      effect: id,
      action: "calendar",
      progress: "Waiting for the calendar receipt",
      next: "Read the original event back on the private calendar",
      notice: "I’m checking whether the original event went through.",
      until: plan.start,
    })
  }
  private async superseded(ctx: Context, binding: CalendarBinding) {
    const { runtime, run, signal } = ctx
    // Serialize with the original commit. A request waiting on login can
    // be fenced, but an already submitted write must be reconciled first.
    return runtime.authority.locks.with(binding.target, async () => {
      signal.throwIfAborted()
      for (const { data: effect } of runtime.store.rows<Effect>("effect", { group: run.id })) {
        if (effect.revision >= run.revision || effect.scope.action !== "calendar-inferred") continue
        const original = ["ambiguous", "submitted"].includes(effect.state)
          ? await runtime.authority.reconcile(effect, binding.write)
          : effect
        if (original.state === "verified")
          return fail(
            "The original entry went through before I could stop it. I didn’t create a replacement.",
          )
        if (["ambiguous", "submitted"].includes(original.state))
          return fail(
            "I can’t tell whether the original entry went through. I haven’t submitted another one.",
          )
      }
    })
  }
  async reconcile(runtime: Runtime) {
    if (!this.binding) return
    const adapters = new Map([["calendar-inferred", this.binding.write]])
    if (this.binding.move) adapters.set("calendar-move", this.binding.move)
    if (this.binding.remove) adapters.set("calendar-remove", this.binding.remove)
    await lateReceipts(runtime, adapters)
  }
}
