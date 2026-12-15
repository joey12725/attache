import { sourceAvailable } from "./source-health.ts"
import { z } from "zod"
import { durationMs } from "../core/spoken-time.ts"
import { calendarDigest } from "./versions.ts"
import type { Journey, TripPort } from "../adapters/routes.ts"
import type { Context } from "../core/runtime.ts"
import type { Run, Outcome } from "../core/types.ts"
import { revisionOf } from "../core/inbox.ts"
import { bounded, day, key, minute, requireThat, sensitive } from "../core/util.ts"
import type { Store } from "../core/store.ts"
import { disposition } from "../memory/learning.ts"
import type { Signals } from "../memory/signals.ts"
import type { CalendarBinding } from "../work/plans.ts"
import type { CalendarItem, LookupPort } from "../surfaces/lookups.ts"

export const sourceId = z
  .string()
  .regex(/^[a-zA-Z0-9_][a-zA-Z0-9_./:-]{0,99}$/)
  .refine((s) => !sensitive(s))
const time = z.int().nonnegative()
const label = z
  .string()
  .trim()
  .min(1)
  .max(52)
  .refine(
    (v) =>
      !sensitive(v) &&
      !/[\p{Cc}\p{Cf}<>@#¦|`*[\]{}\\]|https?:|www\.|(?:^|\s)\S+\.(?:com|org|net|io)\b/iu.test(v),
  )
const dates = { ref: sourceId, rev: z.int().positive(), known: time, observed: time, expires: time }

// These are independent source projections. No feed supplies a match,
// recommendation, audience permission or executable instruction.
export const interest = z
  .object({
    ...dates,
    kind: z.literal("interest"),
    person: sourceId,
    display: label,
    item: sourceId,
    origin: z.enum(["direct", "quoted", "inferred"]),
    identity: z.enum(["verified", "uncertain"]),
    intent: z.enum(["wants", "passed", "tried", "unknown"]),
  })
  .strict()
export const availability = z
  .object({
    ...dates,
    kind: z.literal("availability"),
    person: sourceId,
    account: sourceId,
    event: sourceId,
    start: time,
    until: time,
    withOwner: z.boolean(),
    state: z.enum(["confirmed", "tentative", "unavailable", "unknown"]),
    relationship: z.enum(["clear", "unreconciled", "held"]),
  })
  .strict()
export const inventory = z
  .object({
    ...dates,
    kind: z.literal("inventory"),
    item: sourceId,
    display: label,
    venue: sourceId,
    place: label,
    action: z.enum(["try", "see", "play", "visit", "listen to"]),
    opens: time,
    closes: time,
    minutes: z.int().min(5).max(120),
    centsEach: z.int().min(0).max(100000).nullable(),
    status: z.enum(["on-site", "unconfirmed", "unavailable", "planned"]),
    walkInForTwo: z.boolean(),
  })
  .strict()
type Wish = z.output<typeof interest>
type Window = z.output<typeof availability>
type Stock = z.output<typeof inventory>
type Fact = Wish | Window | Stock
type Input = { item: Fact; source: string }
type Lead = { id: string; refs: string[]; digest: string; expires: number; score: number }
type Read = { lead: Lead; calendar: string; until: number; run: string; request: string; anchor: string }
type Answered = { read: Read; proof: string; at: number }
type Detail = { source: string; digest: string; calendar: string; until: number }
type Question = { kind: "total" | "return" | "start" | "delay"; delay: number }
type Follow = { view: Answered; question: Question }
function followup(text: string): Question | undefined {
  const t = text
    .toLowerCase()
    .trim()
    .replace(/[?!.]+$/, "")
    .replaceAll("’", "'")
    .replace(/^and /, "")
  if (
    /^(?:(?:how much|what's (?:the )?(?:cost|price|total))(?: (?:is it|would (?:that|it) (?:be|cost)|would it run|is that))?(?: (?:for (?:both(?: of us)?|the two of us|two|us)|altogether|total|all in))?|what would (?:it|that) cost(?: for (?:both of us|two))?)$/.test(
      t,
    )
  )
    return { kind: "total", delay: 0 }
  if (
    /^(?:when|what time|how late) (?:would|can|do|should|could) we (?:need to |have to )?(?:leave|head out|go)(?: from)? (?:here|home|to get there)$/.test(
      t,
    ) ||
    /^(?:what's |what is )?the latest we (?:can|could) leave(?: here)?$/.test(t)
  )
    return { kind: "start", delay: 0 }
  if (
    /^(?:(?:when|what time|how late) (?:would|can|do|should|could) we (?:need to |have to )?(?:leave|head out|head back)(?: from)?(?: there)?|how long (?:can|could) we stay(?: there)?)$/.test(
      t,
    )
  )
    return { kind: "return", delay: 0 }
  const q = t.match(
    /^(?:what if we (?:leave|wait|head out|go)|(?:could|can) we (?:leave|wait|head out|go))(?: (?:in|another|for))? (.{1,75}?)(?: later| from now)?$/,
  )
  if (q) {
    try {
      const delay = durationMs(q[1])
      if (delay <= 2 * 60 * minute) return { kind: "delay", delay }
    } catch {}
  }
}
type Evidence = { wish: Wish; window: Window; stock: Stock }
const sources = { interest: "interests", inventory: "venues", availability: "company" }
const natural = (v: Fact) =>
  v.kind === "interest"
    ? [v.person, v.item]
    : v.kind === "inventory"
      ? [v.item, v.venue]
      : [v.person, v.account, v.event]
const clean = (text: string) =>
  text
    .trim()
    .normalize("NFKC")
    .toLowerCase()
    .replace(/^(?:the|my|our) /, "")
    .replace(/[.!?]+$/, "")
const question =
  /^(?:what (?:can|could|should) we do|anything(?: (?:fun|nearby|interesting))?(?: (?:for us|we (?:can|could) (?:do|fit in)))?|any ideas(?: for us)?) (before .{1,94}|right now|nearby|while we wait)[?!. ]*$/i
export function sharedRequest(text: string) {
  if (/^any ideas right now\b/i.test(text.trim())) return
  const explicit = text.trim().match(question)
  if (!explicit) return undefined
  const before = explicit[1].match(/^before (.+)/i)?.[1]
  return { event: before ? clean(before) : undefined }
}
const fresh = (j: Journey, now: number) =>
  j &&
  !!j.reference &&
  Number.isSafeInteger(j.observed) &&
  Number.isSafeInteger(j.checked) &&
  j.observed <= j.checked &&
  j.checked <= now &&
  now - j.observed < 5 * minute &&
  now - j.checked < minute &&
  Number.isSafeInteger(j.minutes) &&
  j.minutes >= 1 &&
  Number.isFinite(j.distance) &&
  j.distance > 0
const clock = (at: number, zone: string) =>
  new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", timeZone: zone }).format(at)
const price = (cents: number) =>
  cents === 0
    ? "free"
    : new Intl.NumberFormat("en-US", {
        style: "currency",
        currency: "USD",
        minimumFractionDigits: cents % 100 ? 2 : 0,
      }).format(cents / 100) + " each"
const hazard = (record: CalendarItem) =>
  !Number.isSafeInteger(record.start) || !Number.isSafeInteger(record.end) || record.end <= record.start

// Source revisions are fenced even after their working rows expire. A
// retraction under a second ref cannot leave an older positive row live.
export function bindSharedSource(store: Store, source: string, ref: string, item: Fact) {
  requireThat(sources[item.kind] === source, "auth")
  const naturalKey = key(source, ...natural(item))
  const binding = store.get<string>("shared-key", naturalKey)
  const original = store.get<string>("shared-source", ref)
  requireThat((!binding || binding === ref) && (!original || original === naturalKey), "conflict")
  if (item.kind === "availability") requireThat(item.start < item.until && item.until - item.start <= day)
  if (item.kind === "inventory") requireThat(item.opens < item.closes && item.closes - item.opens <= day)
  store.put("shared-key", naturalKey, ref)
  store.put("shared-source", ref, naturalKey)
}

export class SharedTime {
  signals: Signals
  travel?: TripPort
  lookup?: Pick<LookupPort, "revision">
  constructor(signals: Signals, travel?: TripPort, lookup?: Pick<LookupPort, "revision">) {
    this.signals = signals
    this.travel = travel
    this.lookup = lookup
  }
  get store() {
    return this.signals.store
  }
  private calendarVersion() {
    return key(
      this.store.get("itinerary", "sequence"),
      this.store.get("read-epoch", "calendar"),
      this.lookup?.revision?.("calendar", ""),
    )
  }
  private permitted(f: Evidence) {
    const { wish, stock, window } = f,
      now = this.store.clock.now()
    if (
      wish.person === this.signals.owner ||
      wish.identity !== "verified" ||
      wish.origin !== "direct" ||
      wish.intent !== "wants" ||
      window.relationship !== "clear" ||
      window.state !== "confirmed" ||
      !window.withOwner ||
      window.person !== wish.person ||
      window.start > now ||
      window.until <= now ||
      now - window.observed >= 5 * minute ||
      stock.status !== "on-site" ||
      !stock.walkInForTwo ||
      stock.item !== wish.item ||
      stock.centsEach === null ||
      stock.centsEach > 1500 ||
      now - stock.observed >= 30 * minute ||
      Math.min(window.until, stock.closes) - Math.max(now, stock.opens) < stock.minutes * minute
    )
      return false
    for (const subject of [wish.item, wish.person, stock.venue]) {
      const prior = disposition(this.signals.history(subject), subject, "shared-time", window.event, [], now)
      if (prior.state !== "open") return false
    }
    return true
  }
  private get(lead: Lead, shown = false) {
    const now = this.store.clock.now()
    if (lead.expires <= now || !!this.store.get("idea-handled", lead.id) !== shown) return
    const entries = lead.refs.map((ref) => {
      const row = this.store.get<Input>("radar-fact", ref)
      if (row && sourceAvailable(this.store, row.source)) return row.item
    })
    const [wish, window, stock] = entries
    if (
      wish?.kind !== "interest" ||
      window?.kind !== "availability" ||
      stock?.kind !== "inventory" ||
      key(entries) !== lead.digest
    )
      return
    const evidence = { wish, window, stock }
    if (this.permitted(evidence)) return evidence
  }
  // Rebuild the list from current projections. No calendars, location
  // fixes or network calls during the idle pass. Keep only opaque refs.
  discover() {
    const now = this.store.clock.now()
    const people = new Map<string, { ref: string; wish: Wish }[]>()
    const venues = new Map<string, { ref: string; stock: Stock }[]>()
    const windows: { ref: string; window: Window }[] = []
    for (const row of this.store.rows<Input>("radar-fact", { status: "shared" })) {
      const v = row.data.item,
        ref = row.id
      if (
        v.known > now ||
        v.observed > now ||
        v.expires <= now ||
        !sourceAvailable(this.store, row.data.source)
      )
        continue
      if (v.kind === "interest") {
        if (!people.has(v.person)) people.set(v.person, [])
        people.get(v.person)!.push({ ref, wish: v })
      } else if (v.kind === "inventory") {
        if (!venues.has(v.item)) venues.set(v.item, [])
        venues.get(v.item)!.push({ ref, stock: v })
      } else if (v.kind === "availability") windows.push({ ref, window: v })
    }
    const leads: Lead[] = []
    search: for (const { ref, window } of windows) {
      const id = "shared-" + key(this.signals.owner, window.account, window.event)
      if (this.store.get("idea-handled", id)) continue
      if (
        window.state !== "confirmed" ||
        window.relationship !== "clear" ||
        !window.withOwner ||
        window.start > now ||
        window.until <= now ||
        now - window.observed >= 5 * minute
      )
        continue
      for (const i of people.get(window.person) ?? []) {
        for (const v of venues.get(i.wish.item) ?? []) {
          const wish = i.wish,
            stock = v.stock
          if (!this.permitted({ wish, window, stock })) continue
          const expires = Math.min(
            wish.expires,
            window.expires,
            window.until,
            window.observed + 5 * minute,
            stock.expires,
            stock.closes,
            stock.observed + 30 * minute,
          )
          // Prefer an easy, recent, inexpensive option with actual time to enjoy it.
          const score =
            Math.min(1, (window.until - now) / (60 * minute)) +
            (stock.centsEach === 0 ? 1 : 0) +
            Math.exp(-(now - wish.observed) / (90 * day)) +
            Math.exp(-(now - stock.observed) / (10 * minute))
          leads.push({ id, refs: [i.ref, ref, v.ref], expires, score, digest: key([wish, window, stock]) })
          if (leads.length >= 128) break search
        }
      }
    }
    return leads.sort((a, b) => b.score - a.score)
  }
  scan() {
    const leads = this.discover().slice(0, 32)
    this.store.tx(() => {
      const keep = new Set(leads.map((l) => l.digest))
      for (const { id } of this.store.rows("shared-lead"))
        if (!keep.has(id)) this.store.remove("shared-lead", id)
      for (const lead of leads) this.store.put("shared-lead", lead.digest, lead, { due: lead.expires })
    })
  }
  private claimed(id: string) {
    const read = this.store.get<Read>("shared-read", id)
    if (!read) return false
    const pending = this.store.get<Run>("run", read.request)
    return (
      read.until > this.store.clock.now() ||
      !!(pending && pending.state === "delivering" && revisionOf(pending) === read.run)
    )
  }

  private async check(
    ctx: Context,
    binding: CalendarBinding,
    lead: Lead,
    calendar: string,
    event?: string,
    follow?: Follow,
  ) {
    const f = this.get(lead, !!follow),
      { signal, run, runtime, fence } = ctx
    if (!f || !this.travel?.between || (!follow && this.claimed(lead.id))) return
    const { wish, window, stock } = f,
      now = this.store.clock.now()
    if (ctx.turn.at > now || now - ctx.turn.at >= 5 * minute) return
    const road = this.travel
    const freshRead = () =>
      !signal.aborted &&
      !!runtime.inbox.current(fence) &&
      calendar === this.calendarVersion() &&
      !!this.get(lead, !!follow) &&
      (!follow || this.stillShown(follow.view, run))
    const cal = await bounded(2600, (s) => binding.read(now, now + 3 * 60 * minute, s), signal)
    if (
      !freshRead() ||
      !cal.complete ||
      cal.checked < now - minute ||
      cal.checked > this.store.clock.now() ||
      !Number.isSafeInteger(cal.checked) ||
      cal.events.some(hazard)
    )
      return
    const before = calendarDigest(cal.events)
    const anchors = cal.events.filter((e) => e.account === window.account && e.id === window.event)
    const anchor = anchors[0]
    if (event && cal.events.filter((e) => clean(e.title) === event).length !== 1) return
    if (
      anchors.length !== 1 ||
      !anchor.confirmed ||
      anchor.allDay ||
      !anchor.place ||
      anchor.start > now + 3 * 60 * minute ||
      anchor.start <= now ||
      sensitive(anchor.place) ||
      (event && clean(anchor.title) !== event) ||
      cal.events.some((e) => !e.transparent && e !== anchor && e.start < anchor.start && e.end > now)
    )
      return
    const anchorKey = key(anchor.account, anchor.id, anchor.title, anchor.start, anchor.end, anchor.place)
    if (follow && anchorKey !== follow.view.read.anchor) return
    const endpoint = anchor.place
    const hardStop = Math.min(anchor.start, window.until)
    const arriveBy = hardStop - 5 * minute
    if (arriveBy < now + (stock.minutes + 2) * minute) return
    // Check the onward leg first, without accessing the owner's location.
    const onward = await bounded(2400, (s) => road.between!(stock.place, endpoint, s), signal)
    if (!freshRead() || !fresh(onward, this.store.clock.now())) return
    const leave = arriveBy - onward.minutes * minute
    const latestFinish = Math.floor(Math.min(leave, stock.closes) / minute) * minute
    if (latestFinish < Math.max(stock.opens, now + minute) + stock.minutes * minute) return
    const inbound = await bounded(2400, (s) => road.estimate(stock.place, s), signal)
    if (!freshRead()) return
    const confirm = await bounded(2600, (s) => binding.read(now, now + 3 * 60 * minute, s), signal)
    const checked = this.store.clock.now()
    if (
      !confirm.complete ||
      !Number.isSafeInteger(confirm.checked) ||
      confirm.checked < cal.checked ||
      confirm.checked > checked ||
      calendarDigest(confirm.events) !== before
    )
      return
    if (
      !freshRead() ||
      !fresh(inbound, checked) ||
      !fresh(onward, checked) ||
      inbound.mode !== onward.mode ||
      checked - cal.checked >= minute
    )
      return
    const start = Math.max(checked + inbound.minutes * minute, stock.opens)
    const duration = Math.floor((latestFinish - start) / minute)
    if (duration < stock.minutes) return
    const until = Math.min(
      lead.expires,
      checked + minute,
      cal.checked + minute,
      onward.checked + minute,
      inbound.observed + 5 * minute,
      latestFinish - (inbound.minutes + stock.minutes) * minute + 1,
    )
    const zone = runtime.settings.profile.timeZone
    if (follow) {
      const question = follow.question
      const latestExit = latestFinish - (inbound.minutes + stock.minutes) * minute
      const available = Math.max(
        0,
        Math.floor(
          (latestFinish - Math.max(checked + inbound.minutes * minute + question.delay, stock.opens)) /
            minute,
        ),
      )
      const time = clock(latestFinish, zone)
      const depart =
        "Leave " + stock.place + " by " + time + " for the " + onward.minutes + "-minute trip onward."
      const text =
        question.kind === "start"
          ? "Leave here by " +
            clock(latestExit, zone) +
            " to get " +
            stock.minutes +
            " minutes at " +
            stock.place +
            ". " +
            depart
          : question.kind === "return"
            ? "You have about " + duration + " minutes there if you go now. " + depart
            : available < stock.minutes
              ? (available
                  ? "You’d only have " + available + " minute" + (available === 1 ? "" : "s") + " there."
                  : "That would leave no time there.") +
                " Leave here by " +
                clock(latestExit, zone) +
                " for the full " +
                stock.minutes +
                " minutes."
              : "Yes, you’d have about " + available + " minutes there. " + depart
      return this.detailResult(ctx, follow.view, text, until, [
        key(anchor, cal.checked),
        onward.reference,
        inbound.reference,
      ])
    }
    const cost = price(stock.centsEach!)
    const travel = inbound.mode === "auto" ? "by car" : inbound.mode === "pedestrian" ? "on foot" : "by bike"
    const text =
      wish.display +
      " wanted to " +
      stock.action +
      " " +
      stock.display +
      ". It’s at " +
      stock.place +
      " (" +
      cost +
      "), " +
      inbound.minutes +
      " min away " +
      travel +
      ". Go now and you’d have about " +
      duration +
      " minutes there before leaving at " +
      clock(latestFinish, zone) +
      "."
    if (text.length > 360 || sensitive(text) || until <= checked) return
    const read: Read = { run: revisionOf(run), request: run.id, lead, calendar, until, anchor: anchorKey }
    const claimed = this.store.tx(() => {
      if (this.claimed(lead.id) || !freshRead()) return false
      this.store.put("shared-read", lead.id, read, { due: checked + day })
      return true
    })
    if (!claimed) return
    return {
      text,
      private: true,
      offer: lead.id,
      evidence: [...lead.refs, key(anchor, cal.checked), onward.reference, inbound.reference],
    }
  }
  async answer(ctx: Context, binding: CalendarBinding, event?: string): Promise<Outcome | undefined> {
    const calendar = this.calendarVersion()
    const seen = new Set<string>()
    const leads = this.store
      .rows<Lead>("shared-lead")
      .map((row) => row.data)
      .sort((a, b) => b.score - a.score)
    for (const lead of leads) {
      if (ctx.signal.aborted || calendar !== this.calendarVersion() || !ctx.runtime.inbox.current(ctx.fence))
        break
      const f = this.get(lead)
      if (!f) continue
      const trip = key(lead.id, f.stock.venue, f.stock.item)
      if (seen.has(trip)) continue
      seen.add(trip)
      const match = await this.check(ctx, binding, lead, calendar, event).catch(() => undefined)
      if (match) return match
      if (seen.size >= 3) break
    }
  }
  private stillShown(view: Answered, run: Run) {
    const original = this.store.get<Run>("run", view.read.request)
    return (
      !!original &&
      original.session === run.session &&
      original.focus === run.focus &&
      original.state === "done" &&
      original.proof === view.proof &&
      original.outcome?.offer === view.read.lead.id &&
      revisionOf(original) === view.read.run &&
      view.read.calendar === this.calendarVersion() &&
      !!this.get(view.read.lead, true)
    )
  }
  private detailResult(
    ctx: Context,
    view: Answered,
    text: string,
    until: number,
    extra: string[],
  ): Outcome | undefined {
    const r = ctx.runtime.inbox.current(ctx.fence)
    if (
      !r ||
      ctx.signal.aborted ||
      !this.stillShown(view, r) ||
      until <= this.store.clock.now() ||
      sensitive(text)
    )
      return
    const { read } = view
    const sharedDetail: Detail = { source: read.run, digest: key(view), calendar: read.calendar, until }
    r.payload = { ...r.payload, sharedDetail }
    ctx.runtime.inbox.save(r)
    return { text, private: true, evidence: [...read.lead.refs, ...extra] }
  }
  async follow(ctx: Context, binding?: CalendarBinding): Promise<Outcome | undefined> {
    const { runtime, run, turn } = ctx,
      now = this.store.clock.now()
    if (
      !binding ||
      !turn.direct ||
      turn.audience !== "owner" ||
      turn.actor !== this.signals.owner ||
      !["discord", "t3"].includes(turn.source) ||
      run.media.length ||
      turn.attachmentCount ||
      run.text.trim() !== turn.text.trim() ||
      turn.at > now ||
      now - turn.at >= 5 * minute
    )
      return
    const question = followup(run.text)
    if (!question) return
    let prior: Run | undefined
    const reply = turn.reply
    if (reply) {
      if (reply.venue !== turn.venue || reply.thread !== turn.thread) return
      const ref = key(turn.actor, turn.source, reply.venue, reply.thread, reply.message)
      const sent = this.store.get<{ run: string; revision: number; kind: string }>("sent-detail", ref)
      if (
        !sent ||
        sent.kind !== "answer" ||
        (reply.revision !== undefined && reply.revision !== sent.revision)
      )
        return
      prior = runtime.inbox.get(sent.run)
      if (prior?.revision !== sent.revision) return
    } else {
      const recent = this.store.rows<Run>("run", { group: run.focus, newest: true, limit: 2 })
      if (recent[0]?.id !== run.id) return
      prior = recent[1]?.data
    }
    if (
      !prior ||
      prior.session !== run.session ||
      prior.focus !== run.focus ||
      prior.updated > turn.at ||
      prior.state !== "done" ||
      !prior.proof ||
      prior.outcome?.failed ||
      prior.origin.audience !== "owner"
    )
      return
    const detail = prior.payload?.sharedDetail as Detail | undefined
    if (!detail && !prior.outcome?.offer?.startsWith("shared-")) return
    const unavailable: Outcome = {
      text: "I couldn’t recheck that outing. The earlier estimate may be out of date.",
      private: true,
      failed: true,
    }
    const view = this.store.get<Answered>("shared-context", detail?.source ?? revisionOf(prior))
    if (!view || view.at > turn.at || (detail && detail.digest !== key(view)) || !this.stillShown(view, run))
      return unavailable
    const { lead, calendar } = view.read
    const fact = this.get(lead, true)
    if (!fact) return unavailable
    if (question.kind === "total") {
      const amount = fact.stock.centsEach!
      const cost = amount
        ? price(amount * 2).replace(" each", "") + " for both of you"
        : "Free for both of you"
      return (
        this.detailResult(ctx, view, cost + " at " + fact.stock.place + ".", lead.expires, []) ?? unavailable
      )
    }
    return (
      (await this.check(ctx, binding, lead, calendar, undefined, { view, question }).catch(
        () => undefined,
      )) ?? unavailable
    )
  }
  eligible(run: Run) {
    const detail = run.payload?.sharedDetail as Detail | undefined
    if (detail) {
      const view = this.store.get<Answered>("shared-context", detail.source)
      return (
        !!view &&
        key(view) === detail.digest &&
        detail.until > this.store.clock.now() &&
        this.stillShown(view, run)
      )
    }
    const id = run.outcome?.offer
    if (!id?.startsWith("shared-")) return true
    const read = this.store.get<Read>("shared-read", id)
    return !!(
      read &&
      read.run === revisionOf(run) &&
      read.until > this.store.clock.now() &&
      read.calendar === this.calendarVersion() &&
      this.get(read.lead)
    )
  }
  delivered(run: Run) {
    const id = run.outcome?.offer
    if (!id?.startsWith("shared-")) return
    const read = this.store.get<Read>("shared-read", id)
    if (read?.run !== revisionOf(run)) return
    if (run.proof) {
      const now = this.store.clock.now()
      this.store.put("idea-handled", id, { state: "offered", at: now })
      if (run.state === "done" && read.lead.expires > now)
        this.store.put("shared-context", read.run, { read, proof: run.proof, at: now } satisfies Answered, {
          due: read.lead.expires,
        })
    }
    this.store.remove("shared-read", id)
  }
}
