import { arrivalQuestion, arrivalMargin, estimateStart, type Leaving } from "./arrival-question.ts"
import { checkStop, changeStop, stopQuestion, stopStart, type Stop, type StopProof } from "./stopover.ts"
import type { Venues } from "../surfaces/venues.ts"
import { previousAnswer } from "../core/previous.ts"
import { advanceRequest, validAdvance } from "../core/event-time.ts"
import { privateReading } from "../core/private-read.ts"
import type { Lists, CheckedList } from "./list-source.ts"
import { z } from "zod"
import type { Context, Runtime } from "../core/runtime.ts"
import type { Outcome, Run } from "../core/types.ts"
import type { Store } from "../core/store.ts"
import {
  bounded,
  dateAt,
  day,
  hour,
  key,
  minute,
  offsetDate,
  requireThat,
  sensitive,
  zoned,
} from "../core/util.ts"
import { isVoice } from "../core/inbox.ts"
import type { CalendarItem } from "../surfaces/lookups.ts"
import type { TripPort, Journey } from "../adapters/routes.ts"
import type { ArrivalTarget } from "./openings.ts"
import { outingEpoch } from "../discovery/outing-signals.ts"
import { expireCalendar } from "../discovery/versions.ts"
import { leaveBy } from "../ops/wakes.ts"
import type { CalendarBinding } from "./plans.ts"

type Request = {
  kind: "travel" | "advance"
  leaving?: Leaving
  continuation?: true
  event: string
  watch: boolean
  stop?: Stop
  minutes?: number
  day?: string
  note?: string
  list?: string
}
type Watch = {
  listTarget?: string
  account: string
  event: string
  start: number
  checkAt: number
  fingerprint: string
  expires: number
}
type Stamp = {
  list?: { name: string; version: string }
  version: number
  event?: string
  expires: number
  listingEpoch?: number
  stop?: StopProof
  trip?: { account: string; subject: string; start: number | "now" }
}
type Cursor = { sourceVersion: number; sequence: number }
type TravelOutcome = Outcome & { private: true }
const short = (s: string) =>
  s
    .trim()
    .replace(/[.?!]+$/, "")
    .replace(/\s+/g, " ")
const name = (s: string) =>
  short(s)
    .toLowerCase()
    .normalize("NFKC")
    .replace(/^(?:my|the) /, "")
const failure = (text: string): TravelOutcome => ({ text, failed: true, private: true })
const duration = (n: string, unit: string) => Number(n) * (/^h/i.test(unit) ? 60 : 1)
const dayNames = "monday tuesday wednesday thursday friday saturday sunday".split(" ")
const format = (at: number, zone: string) =>
  new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
    timeZone: zone,
    timeZoneName: "short",
  }).format(at)
const driving = (r: Journey) => (r.mode === "auto" ? "drive" : r.mode === "pedestrian" ? "walk" : "bike ride")
const durationText = (j: Journey) => "The " + driving(j) + " is about " + j.minutes + " min."
const update = z
  .object({
    event: z
      .string()
      .trim()
      .min(1)
      .max(220)
      .refine((v) => !sensitive(v)),
    at: z.int().positive(),
    version: z.int().positive(),
  })
  .strict()
const routeQuestion =
  /^(?:how long (?:does|will|would) it take (?:me )?to (?:get|go) to|how (?:long|far) is (?:the )?(?:drive|trip) to) (.{2,180}?)(?: from (?:here|my location))?$/i

export function departureRequest(text: string): Request | undefined {
  const clean = short(text).replace(/^please /i, "")
  const before = advanceRequest(text)
  const travel = clean.match(
    /^(?:(when|what time) (?:should i|do i(?: need to)?|do we(?: need to)?|should we)|(?:tell me|remind me|let me know|ping me|notify me) when (?:to|i (?:should|need to))) (?:leave|head out|start getting ready)(?: for (.{2,180}?))?(?:,? (?:allowing |with )?(\d{1,3}) (min(?:ute)?s?|hrs?|hours?) (?:to get ready|for prep|of prep))?$/i,
  )
  const estimate = !travel && !before ? arrivalQuestion(clean) : undefined
  const via = !travel && !before && !estimate ? stopQuestion(clean) : undefined
  if (!before && !travel && !estimate && !via) return
  const subject = before?.subject ?? travel?.[2] ?? estimate?.event ?? via?.event ?? "that"
  const date = subject.match(
    / (?:on )?(today|tonight|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday)$/i,
  )
  const event = name(date ? subject.slice(0, date.index) : subject)
  const when = date?.[1].toLowerCase()
  if (before)
    return {
      kind: "advance",
      watch: true,
      event,
      day: when,
      note: before.note,
      minutes: before.minutes,
      ...(before.list ? { list: before.list } : {}),
    }
  if (via) return { kind: "travel", watch: false, event, day: when, stop: via.stop }
  if (estimate)
    return {
      kind: "travel",
      watch: false,
      event,
      day: when,
      leaving: estimate.leaving,
      continuation: estimate.continuation,
    }
  return {
    kind: "travel",
    watch: !travel![1],
    event,
    day: when,
    minutes: travel![3] ? duration(travel![3], travel![4]) : undefined,
  }
}
export function refersToAppointment(text: string) {
  const q = departureRequest(text)
  return (
    q &&
    !q.day &&
    /^(?:it|that|this|that one|that event|that meeting|that appointment|meeting|appointment|flight)$/.test(
      q.event,
    )
  )
}
const stamp = (item: CalendarItem) =>
  key(item.account, item.id, item.start, item.end, item.place, item.title, item.confirmed, item.zone)
const safeTitle = (s: string) =>
  s.trim().length > 0 &&
  s.length <= 180 &&
  !/[\p{Cc}\p{Cf}]|@here|@everyone|<[@#]|https?:/iu.test(s) &&
  !sensitive(s)
function onDate(at: number, today: number, timeZone: string, dayName?: string) {
  if (!dayName) return true
  const current = dateAt(today, timeZone)
  const days =
    dayName === "today" || dayName === "tonight"
      ? 0
      : dayName === "tomorrow"
        ? 1
        : (dayNames.indexOf(dayName) + 8 - zoned(today, timeZone).dayOfWeek) % 7
  return (
    dateAt(at, timeZone) === offsetDate(current, days) &&
    (dayName !== "tonight" || zoned(at, timeZone).hour >= 16)
  )
}
function choose(events: CalendarItem[], q: Request, now: number, zone: string) {
  const next = /^next (?:meeting|appointment|event|calendar event)$/.test(q.event)
  const list = events
    .filter(
      (e) =>
        e.confirmed &&
        !e.allDay &&
        e.start > now &&
        e.end > e.start &&
        onDate(e.start, now, zone, q.day) &&
        (next
          ? q.event === "next event" || q.event === "next calendar event" || e.kind !== "flight"
          : name(e.title) === q.event),
    )
    .sort((a, b) => a.start - b.start)
  if (next && list.length && list[1]?.start !== list[0].start) return list.slice(0, 1)
  return list
}
const destination = (j: Journey, now: number) =>
  j.observed <= j.checked &&
  j.checked <= now &&
  now - j.observed < 5 * minute &&
  now - j.checked < minute &&
  j.minutes > 0 &&
  j.reference

export class Departures {
  store: Store
  read?: CalendarBinding["read"]
  travel?: TripPort
  lists?: Lists
  venues?: Venues
  calendarVersion?: () => string | undefined
  private schedule() {
    return key(this.store.get("read-epoch", "calendar"), this.calendarVersion?.())
  }
  listVersion?: (name: string) => string | undefined
  private versionOf(name: string) {
    return key(this.store.get("read-epoch", "list"), this.listVersion?.(name))
  }
  selected?: (ctx: Context) => string | undefined
  arrivalCurrent?: (terms: string, signal: AbortSignal) => Promise<boolean>
  constructor(store: Store, read?: CalendarBinding["read"], travel?: TripPort) {
    this.store = store
    this.read = read
    this.travel = travel
  }
  get now() {
    return this.store.clock.now()
  }
  version() {
    return this.store.get<number>("itinerary", "sequence") ?? 0
  }
  private changedSince(version: number, event?: string) {
    return !!event && (this.store.get<Cursor>("itinerary-version", event)?.sequence ?? 0) > version
  }
  current(r: Run) {
    const proof = r.payload?.itinerary as Stamp | undefined
    return (
      !proof ||
      (!this.changedSince(proof.version, proof.event) &&
        proof.expires > this.now &&
        (!proof.stop ||
          (proof.stop.version === this.venues?.revision && proof.stop.schedule === this.schedule())) &&
        (proof.listingEpoch === undefined || proof.listingEpoch === outingEpoch(this.store)) &&
        (!proof.list || proof.list.version === this.versionOf(proof.list.name)))
    )
  }
  // A source wake may only move an existing check earlier. The calendar
  // itself remains the authority for every changed time and cancellation.
  changed(runtime: Runtime, account: string, body: unknown) {
    const q = update.parse(body),
      now = this.now,
      ref = key(account, q.event)
    requireThat(q.at <= now && now - q.at < 5 * minute, "expired")
    return this.store.tx(() => {
      const old = this.store.get<Cursor>("itinerary-version", ref)
      if (old && old.sourceVersion >= q.version) return { accepted: false }
      const sequence = this.version() + 1
      this.store.put(
        "itinerary-version",
        ref,
        { sourceVersion: q.version, sequence },
        { due: now + 31 * day },
      )
      this.store.put("itinerary", "sequence", sequence)
      expireCalendar(this.store)
      for (const { data: r } of this.store.rows<Run>("run", { status: "waiting" })) {
        const w = r.payload?.departure as Watch | undefined
        if (w?.event === ref) {
          r.due = now
          runtime.inbox.save(r)
        }
      }
      return { accepted: true }
    })
  }
  private mark(
    ctx: Context,
    version: number,
    expires: number,
    event?: string,
    listingEpoch?: number,
    list?: Stamp["list"],
    trip?: Stamp["trip"],
    stop?: StopProof,
  ) {
    const r = ctx.runtime.inbox.current(ctx.fence)
    requireThat(r && r.state === "running" && !ctx.signal.aborted, "cancelled")
    r.payload = { ...r.payload, itinerary: { version, expires, event, listingEpoch, list, trip, stop } }
    ctx.runtime.inbox.save(r)
  }
  private async wait(ctx: Context, watch: Watch, refresh: number, initial: boolean, updated: boolean) {
    const { runtime: app, turn, fence } = ctx
    const r = app.inbox.current(fence)
    requireThat(r?.state === "running" && !ctx.signal.aborted, "cancelled")
    const now = this.now
    this.store.tx(() => {
      r.payload = {
        ...r.payload,
        departure: watch,
        itinerary: undefined,
        privateDelivery: isVoice(turn.source) || turn.audience === "shared",
      }
      r.state = "waiting"
      r.intent = "reminder"
      r.lease = undefined
      r.deadline = watch.start
      r.due = refresh
      r.progress = "Tracking the original calendar event"
      r.remaining = watch.listTarget
        ? "Recheck the calendar and the same private list"
        : "Recheck the time and notify once"
      if (updated || initial) r.updated = now
      app.inbox.save(r)
      if (updated || initial) app.plane.stage(r)
      if (initial) app.inbox.activate(r)
    })
    if (initial)
      await app.notice(
        r,
        watch.listTarget
          ? "I’ll check the list " +
              format(watch.checkAt, app.settings.profile.timeZone) +
              " and tell you privately what’s left."
          : r.payload?.privateDelivery
            ? "I’ll recheck the event and remind you privately."
            : "I’ll recheck the event and remind you once.",
        "ack",
      )
  }
  async handle(ctx: Context, boundEvent?: string): Promise<Outcome | undefined> {
    const { run, turn, signal, runtime: app } = ctx
    const direct = short(run.text).match(routeQuestion)
    let q = departureRequest(run.text)
    const retryStop = run.payload?.tripStop as StopProof | undefined
    const previousStop =
      !direct &&
      run.text.length <= 190 &&
      /^(?:what|how|can|could|would|when|do|will|make|remind|tell|let|ping|notify)\b/i.test(run.text.trim())
        ? (previousAnswer(ctx)?.payload?.itinerary as Stamp | undefined)?.stop
        : undefined
    if (retryStop)
      q = {
        kind: "travel",
        watch: false,
        event: "that",
        stop: {
          place: { venue: retryStop.venue },
          stay: retryStop.stay,
          event: retryStop.event,
          from: retryStop.from,
        },
      }
    else if (previousStop && previousStop.until > this.now) {
      const changed = changeStop(run.text, previousStop)
      if (q?.stop && refersToAppointment(run.text)) q.stop.event = previousStop.event
      else if (changed) q = { kind: "travel", watch: false, event: "that", stop: changed }
      else if (q?.kind === "travel" && refersToAppointment(run.text)) {
        if (q.minutes !== undefined && !q.watch)
          return failure("Is that preparation time for a direct trip or a change to your stop?")
        if (q.watch)
          return failure(
            "That stop was an estimate. Name the meeting for a direct departure reminder. I haven’t set one.",
          )
        q = {
          ...q,
          stop: {
            place: { venue: previousStop.venue },
            stay: previousStop.stay,
            from: previousStop.from,
            event: previousStop.event,
            leaving: q.leaving,
          },
          leaving: undefined,
        }
      }
    }
    if (!direct && !q) return
    if (
      !turn.direct ||
      turn.actor !== app.settings.profile.principalRef ||
      (turn.audience !== "owner" && !isVoice(turn.source)) ||
      !safeTitle(run.text)
    )
      return failure("Use a direct owner request for that trip.")
    if (q?.stop) {
      if (
        turn.audience !== "owner" ||
        !turn.direct ||
        turn.media.length ||
        turn.attachmentCount ||
        run.media.length ||
        (isVoice(turn.source) && !turn.consent) ||
        turn.text.trim() !== run.text.trim() ||
        run.intent !== "turn"
      )
        return failure("Please ask privately to check a stop along the way.")
      if (retryStop && retryStop.until <= this.now)
        return failure("That stop estimate expired. Ask me again for a fresh route.")
      privateReading(ctx)
      if (q.stop.stay === 0) return failure("How long would you stay? Use whole minutes, up to three hours.")
    }
    if (
      q?.list &&
      (turn.audience !== "owner" ||
        (isVoice(turn.source) && !turn.consent) ||
        turn.media.length ||
        turn.attachmentCount ||
        (turn.text.trim() !== run.text.trim() && !run.payload?.tripEvent))
    )
      return failure("Please ask for a list check in a private conversation.")
    const previous = run.payload?.departure as Watch | undefined
    const expires = previous?.expires ?? turn.at + 14 * day
    const version = this.version()
    const itineraryVersion = q?.stop ? this.schedule() : undefined
    const estimate = async (place: string) => {
      if (!this.travel || !place) return
      const result = await bounded(3000, (s) => this.travel!.estimate(place, s), signal).catch(
        () => undefined,
      )
      return result && destination(result, this.now) ? result : undefined
    }
    const retry = async (reason: string) => {
      const now = this.now
      if (!previous || now >= Math.min(previous.checkAt, previous.start, expires)) return failure(reason)
      await this.wait(ctx, previous, Math.min(now + minute, previous.checkAt), false, false)
    }
    if (direct) {
      const j = await estimate(direct[1])
      if (!j)
        return failure("I need a mapped destination and a current, precise position to verify that route.")
      this.mark(ctx, version, Math.min(j.checked + minute, j.observed + 5 * minute))
      const miles = Math.max(0.1, Math.round(j.distance * 10) / 10)
      return {
        text: durationText(j) + " It’s " + miles + " miles from here.",
        private: true,
        evidence: [j.reference],
      }
    }
    if (!q || !this.read || !q.event) return failure("I don’t have a verified event to check.")
    if (q.kind === "advance" && !validAdvance(q.minutes ?? 0))
      return failure("Choose a whole number of minutes between one minute and a day before the event.")
    if (q.list && !this.lists?.bound(q.list))
      return failure("I don’t have a verified connection for that list. I haven’t set a check.")
    if (q.minutes !== undefined && q.minutes > (q.kind === "advance" ? 24 * 60 : 180))
      return failure("Use up to three hours of preparation or a reminder up to a day before the event.")
    if (expires <= this.now) return failure("The calendar reminder window has closed.")
    const zone = app.settings.profile.timeZone
    const implicit = refersToAppointment(run.text)
    const identity =
      previous?.event ??
      boundEvent ??
      q.stop?.event ??
      (typeof run.payload?.tripEvent === "string" ? run.payload.tripEvent : undefined) ??
      (implicit ? this.selected?.(ctx) : undefined)
    const prior = implicit && q.leaving && identity ? previousAnswer(ctx) : undefined
    const priorStamp = prior?.payload?.itinerary as Stamp | undefined
    const lastStart =
      prior && prior.updated + 5 * minute > this.now && priorStamp?.event === identity
        ? priorStamp?.trip?.start
        : undefined
    if (q.continuation && lastStart === undefined) return
    if (implicit && !identity) return failure("Which calendar event do you mean?")
    let trial: number | undefined
    if (q.leaving) {
      trial = estimateStart(q.leaving, turn.at, zone, lastStart)
      if (trial === undefined)
        return failure("Give me a departure in whole minutes or a clear local time with AM or PM.")
      if (trial < turn.at) return failure("That departure time has passed. What time would you leave?")
    }
    const cal = await bounded(3500, (s) => this.read!(turn.at - hour, expires, s), signal).catch(
      () => undefined,
    )
    if (!cal?.complete || cal.checked > this.now || this.now - cal.checked >= minute)
      return retry("I couldn’t verify the current calendars. I can’t give a reliable time.")
    const matches = identity
      ? cal.events.filter((e) => key(e.account, e.id) === identity && e.confirmed && !e.allDay)
      : choose(cal.events, q, this.now, zone)
    if (identity && this.changedSince(version, identity)) {
      if (!boundEvent) return this.handle(ctx, identity)
      return retry("The itinerary is still changing. I held the old time.")
    }
    if (!matches.length) {
      if (!previous) return failure("I didn’t find that confirmed event in the next two weeks.")
      this.mark(ctx, version, cal.checked + minute, previous.event)
      return {
        text: "I closed the reminder because the original event is no longer confirmed in the calendar window.",
        private: true,
        evidence: [key(previous.event, cal.checked)],
      }
    }
    if (matches.length !== 1) return failure("I found more than one match. Include the event name and day.")
    const event = matches[0]
    if (!safeTitle(event.title) || event.title === "Busy" || event.start >= expires)
      return failure("I couldn’t verify the event details.")
    if (event.start <= this.now)
      return failure(
        q.watch
          ? "The event has already started. I held the late reminder."
          : "The event has already started.",
      )
    let checkAt = event.start - (q.minutes ?? 0) * minute,
      details = "",
      expiresAt = Math.min(event.start, cal.checked + minute)
    const evidence = [stamp(event)]
    let trip: Stamp["trip"] | undefined
    let listingEpoch: number | undefined,
      earlyFallback = false
    if (q.kind === "travel") {
      if (!this.travel || !event.place)
        return failure("I need a verified destination on the calendar and a private route binding.")
      const target = this.store.get<ArrivalTarget>("event-arrival", key(event.account, event.id))
      const candidate =
        target &&
        target.at < event.end &&
        target.at >= event.start - 6 * hour &&
        target.plan === key({ start: event.start, end: event.end, title: event.title, place: event.place })
          ? target
          : undefined
      if (candidate) listingEpoch = outingEpoch(this.store)
      if (q.stop && itineraryVersion) {
        if (!this.venues || !this.travel.between)
          return failure("I need verified opening hours and both routes to check a stop.")
        const from = stopStart(q.stop, turn.at, zone)
        if (from === undefined)
          return failure("What time would you leave? Give me whole minutes or a local time with AM or PM.")
        if (candidate && candidate.at < event.start)
          return failure("That plan has an earlier arrival target. I can’t count the extra time as free.")
        const result = await checkStop(ctx, {
          route: this.travel,
          hours: this.venues,
          read: this.read,
          range: [turn.at - hour, expires],
          calendar: cal,
          event,
          arrive: event.start,
          stop: q.stop,
          from,
          schedule: () => this.schedule(),
          version: itineraryVersion,
        })
        if ("failure" in result) return failure(result.failure)
        const ref = key(event.account, event.id)
        if (
          this.changedSince(version, ref) ||
          itineraryVersion !== this.schedule() ||
          result.proof.version !== this.venues.revision ||
          (listingEpoch !== undefined && listingEpoch !== outingEpoch(this.store))
        )
          return failure("That trip changed before I could confirm it.")
        this.mark(ctx, version, result.expires, ref, listingEpoch, undefined, undefined, result.proof)
        return { text: result.text, private: true, evidence: [...evidence, ...result.evidence] }
      }
      const [j, verified] = await Promise.all([
        estimate(event.place),
        candidate && this.arrivalCurrent
          ? bounded(3500, (s) => this.arrivalCurrent!(candidate.terms, s), signal).catch(() => false)
          : false,
      ])
      const available =
        verified &&
        candidate &&
        listingEpoch === outingEpoch(this.store) &&
        !cal.events.some(
          (e) =>
            !e.transparent &&
            (e.id !== event.id || e.account !== event.account) &&
            e.end > candidate.at &&
            e.start < event.end,
        )
      if (!j)
        return retry("I couldn’t verify the current position and route. Check the departure time directly.")
      const prep = q.minutes ?? this.travel.preparationMinutes
      // Explicit reminders before the event retain their official anchor.
      // For travel, allow an earlier arrival. A later favorite act can never
      // silently postpone a wake past the official start.
      const arrival = available ? Math.min(candidate!.at, event.start) : event.start
      earlyFallback = !!candidate && !available && candidate.at < event.start
      checkAt = leaveBy(
        {
          at: arrival,
          travel: j.minutes * minute,
          prepare: prep * minute,
          positionAt: j.observed,
          destination: event.place,
        },
        this.now,
      )
      expiresAt = Math.min(expiresAt, j.observed + 5 * minute, j.checked + minute)
      const depart = checkAt + prep * minute
      const departure =
        depart < this.now - minute
          ? "The estimated departure time has passed."
          : depart <= this.now
            ? "Leave now."
            : "Leave by " + format(depart, zone) + "."
      const preparation =
        prep > 0 && depart > this.now
          ? checkAt <= this.now
            ? " Start getting ready now."
            : " Start getting ready at " + format(checkAt, zone) + "."
          : ""
      details = departure + preparation + " " + durationText(j)
      if (available) {
        evidence.push(candidate!.terms)
        if (candidate!.at < event.start)
          details += " That puts you there around " + format(arrival, zone) + "."
        else if (candidate!.at > event.start)
          details +=
            " For the later " +
            format(candidate!.at, zone) +
            " arrival, leave by " +
            format(candidate!.at - j.minutes * minute, zone) +
            "."
      } else if (target)
        details += " That’s for the official start. I couldn’t verify the suggested arrival time."
      let start: number | "now" = depart
      if (trial !== undefined) {
        const leavingNow = q.leaving?.type === "now" || (q.leaving?.type === "repeat" && lastStart === "now")
        if (!leavingNow && trial < this.now)
          return failure("That departure time has passed. What time would you leave?")
        start = leavingNow ? "now" : trial
        const from = leavingNow ? this.now : trial
        const reach = from + j.minutes * minute
        const margin = arrivalMargin(reach, event.start)
        details =
          margin +
          " Leaving " +
          (leavingNow ? "now" : "at " + format(from, zone)) +
          " puts you there around " +
          format(reach, zone) +
          ". " +
          durationText(j)
        if (reach > event.start && depart > this.now && event.kind !== "flight")
          details += " Leave by " + format(depart, zone) + " to be on time."
        if (event.kind === "flight")
          details += " That’s arrival at the airport. Allow time for security and boarding."
        if (available && candidate!.at !== event.start)
          details += " The suggested arrival is " + format(candidate!.at, zone) + "."
        else if (target && !available) details += " I couldn’t verify the suggested arrival time."
      }
      if (!q.watch && turn.audience === "owner" && (!isVoice(turn.source) || turn.consent))
        trip = { account: event.account, subject: event.id, start }
      evidence.push(j.reference)
    }
    let listTarget =
      previous?.listTarget ??
      (typeof run.payload?.checkTarget === "string" ? run.payload.checkTarget : undefined)
    let open: string[] | undefined, reading: Stamp["list"]
    if (q.list && (!listTarget || this.now >= checkAt)) {
      const list = q.list
      let data: CheckedList | undefined
      for (let pass = 0; pass < 2; pass++) {
        const at = this.now,
          stamp = this.versionOf(list)
        const page = await bounded(4200, (s) => this.lists!.read(list, s), signal).catch(() => undefined)
        if (!page) break
        if (stamp !== this.versionOf(list)) continue
        data = page
        reading = { name: list, version: stamp }
        expiresAt = Math.min(expiresAt, at + minute)
        break
      }
      if (!data || !reading)
        return failure(
          "I couldn’t verify the current list for " + event.title + ". I can’t tell what’s still needed.",
        )
      if (listTarget && key(data.target) !== listTarget)
        return failure("That list changed identity. I didn’t use a different list for " + event.title + ".")
      listTarget = key(data.target)
      open = data.rows.filter((row) => !row.done).map((row) => row.label)
      evidence.push(key(listTarget, data.rows))
    }
    const ref = key(event.account, event.id)
    if (
      this.changedSince(version, ref) ||
      expiresAt <= this.now ||
      (listingEpoch !== undefined && listingEpoch !== outingEpoch(this.store))
    ) {
      if (!boundEvent) return this.handle(ctx, ref)
      return retry("The itinerary changed while I was checking it. I held the old time.")
    }
    // Preserve the last known preparation deadline through a temporary
    // listing outage. Recheck up to that deadline, then give the verified
    // official estimate with the uncertainty disclosed.
    if (earlyFallback && previous && previous.checkAt < checkAt) checkAt = previous.checkAt
    const alarm: Watch = {
      listTarget,
      account: key(event.account),
      event: ref,
      start: event.start,
      checkAt,
      fingerprint: stamp(event),
      expires,
    }
    if (q.watch && checkAt > this.now) {
      const span = checkAt - this.now
      const interval = span > 2 * hour ? 15 * minute : span > 30 * minute ? 5 * minute : minute
      await this.wait(
        ctx,
        alarm,
        Math.min(checkAt, this.now + interval),
        !previous,
        previous?.fingerprint !== alarm.fingerprint || previous?.checkAt !== checkAt,
      )
      return
    }
    const summary = event.title + " starts " + format(event.start, zone) + "."
    if (q.list) {
      if (!open || !listTarget || !reading) return this.handle(ctx, ref)
      const live = app.inbox.current(ctx.fence)
      requireThat(live && !signal.aborted, "expired")
      live.payload = { ...live.payload, checkTarget: listTarget }
      app.inbox.save(live)
      privateReading(ctx)
      this.mark(ctx, version, expiresAt, ref, undefined, reading)
      const left =
        open.slice(0, 12).join(", ") + (open.length > 12 ? " and " + (open.length - 12) + " more" : "")
      const message = open.length
        ? open.length + " left on your " + q.list + " list — " + left + "."
        : "Nothing’s left on your " + q.list + " list."
      return { text: summary + " " + message, private: true, evidence }
    }
    this.mark(ctx, version, expiresAt, ref, listingEpoch, undefined, trip)
    const message =
      q.kind === "travel" ? details + " " + summary : (q.note ? "Reminder to " + q.note + ". " : "") + summary
    return { text: message, private: true, evidence }
  }
}
