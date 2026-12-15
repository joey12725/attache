import { previousAnswer } from "../core/previous.ts"
import { narrowOuting, outingRequest, priceFits } from "./outing-window.ts"
import { EventPreparation } from "./event-preparation.ts"
import type { Preparation } from "./prepare.ts"
import {
  alertQuery,
  claimWatch,
  closeWatch,
  keepLooking,
  watchOf,
  watchScope,
  type OutingWindow,
} from "./outing-watch.ts"
import { outingEpoch } from "./outing-signals.ts"
import { isVoice, revisionOf } from "../core/inbox.ts"
import type { Context } from "../core/runtime.ts"
import type { Outcome, Run } from "../core/types.ts"
import type { Compiled, Story } from "../reports/compiler.ts"
import type { BriefItem } from "../../spec/contracts.ts"
import type { ReportLinks, ReportNumber } from "../reports/links.ts"
import type { Store } from "../core/store.ts"
import type { CalendarBinding, Plan } from "../work/plans.ts"
import { inspectListing, rememberOptions, type OptionView, type Selected } from "../work/openings.ts"
import { eventQuestion, eventDetail, type EventQuestion, type Program } from "./outing-questions.ts"
import { bounded, day, hour, key, minute, parallel, requireThat, safeURL, sensitive } from "../core/util.ts"
import { cleanURL } from "../delivery/render.ts"

export type OutingPort = {
  version?: (stories?: Story[]) => string | undefined
  listings: (at: number, signal: AbortSignal) => Promise<{ complete: boolean; stories: Story[] }>
  link: (url: string, signal: AbortSignal) => Promise<boolean>
  local?: boolean
  arrivalMinutes?: number
}
type Listing = Program & {
  source: string
  id: string
  proof: string
  title: string
  start: number
  end?: number
  artist: boolean
  venue: string
  city: string
  price: string
  fit: string
  link: string
  until: number
}
type Search = {
  window: OutingWindow
  scope: string
  parents: { id: string; revision: number }[]
  expires: number
}
type Selection = {
  search?: Search
  request: string
  revision: number
  cal: number
  until: number
  sendUntil: number
  options: { plan: string; proof: string }[]
}
const refused = (text: string): Outcome => ({ text, failed: true, private: true })
const trimmed = (s: string) =>
  s
    .normalize("NFKC")
    .replaceAll("’", "'")
    .toLowerCase()
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[.!?]+$/, "")
const printable = (s: string) =>
  s.length <= 360 &&
  !!s.trim() &&
  !sensitive(s) &&
  !/[\p{Cc}\p{Cf}<>\[\]\x60]|https?:|www\.|@everyone|@here/iu.test(s)
export { outingRequest } from "./outing-window.ts"

function listing(row: Story, now: number, local: boolean): Listing | undefined {
  const e = row.event,
    link = row.links?.[0]
  if (
    !e?.title ||
    !link ||
    !safeURL(link, local) ||
    link !== cleanURL(link) ||
    /[?&](?:sig|token|key|policy|expires|x-amz-[^&=]+)=/i.test(link) ||
    link.length > 370 ||
    /[<>\s]/.test(link) ||
    row.existingPlan ||
    row.resolved ||
    row.section !== "events" ||
    !["artist", "event"].includes(row.kind ?? "") ||
    ![e.title, e.fit, e.venue, e.city, e.price].every(printable) ||
    e.title.length + e.venue.length > 154 ||
    e.price.length > 75 ||
    e.city.length > 70 ||
    /^(?:tbd|unknown|varies|n\/a|see site|check venue)$/i.test(e.price.trim()) ||
    /\b(?:cancelled|canceled|postponed|sold[- ]out)\b/i.test([e.title, e.fit, e.price].join(" "))
  )
    return
  if (
    ![row.observed, row.known, e.at, e.checked, e.radar].every(Number.isSafeInteger) ||
    row.known > now ||
    row.observed > row.known ||
    e.checked > row.known ||
    e.radar > row.known ||
    e.at <= now ||
    (e.end !== undefined && (!Number.isSafeInteger(e.end) || e.end <= e.at || e.end - e.at > 16 * hour))
  )
    return
  if (
    (e.doors !== undefined &&
      (!Number.isSafeInteger(e.doors) || e.doors > e.at || e.at - e.doors > 6 * hour)) ||
    (e.likedSet &&
      (!e.end ||
        !printable(e.likedSet.name) ||
        e.likedSet.name.length > 100 ||
        !Number.isSafeInteger(e.likedSet.at) ||
        e.likedSet.at < e.at ||
        e.likedSet.at >= e.end))
  )
    return
  const until = Math.min(
    e.at,
    e.checked + 7 * day,
    e.radar + 7 * day,
    row.expires ?? Infinity,
    Math.max(e.at - day, Math.min(e.checked, e.radar) + 6 * hour),
  )
  if (until <= now || (e.at - now < day && now - Math.min(e.checked, e.radar) >= 6 * hour)) return
  const artist = row.kind === "artist"
  const proof = key(
    row.source,
    row.ref,
    row.rev,
    e.at,
    e.end,
    e.title,
    e.venue,
    e.city,
    e.price,
    e.fit,
    artist,
    link,
    e.doors,
    e.likedSet,
  )
  return {
    source: row.source,
    id: row.ref,
    proof,
    title: e.title,
    start: e.at,
    end: e.end,
    artist,
    venue: e.venue,
    city: e.city,
    price: e.price,
    fit: e.fit,
    link,
    until,
    doors: e.doors,
    likedSet: e.likedSet,
  }
}
const planFor = (a: Listing): Plan | undefined =>
  a.end ? { start: a.start, end: a.end, title: a.title, place: a.venue } : undefined
// A later snapshot can have a new feed ID or ingestion time. Every fact
// behind the numbered offer, including the canonical link, must still match.
const terms = (r: Listing) =>
  key(
    r.source,
    r.title,
    r.start,
    r.end,
    r.artist,
    r.venue,
    r.city,
    r.price,
    r.fit,
    r.link,
    r.doors,
    r.likedSet,
  )
const signature = (r: Listing) => key(trimmed(r.title), trimmed(r.city), trimmed(r.venue), r.start)
const style = (n: number, zone: string, full: boolean) =>
  new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    ...(full ? { weekday: "short", month: "short", day: "numeric" } : { timeZoneName: "short" }),
    hour: "numeric",
    minute: "2-digit",
  }).format(n)

export class Outings {
  store: Store
  port: OutingPort
  reports?: ReportLinks
  preparation: EventPreparation
  constructor(store: Store, port: OutingPort, work: Preparation) {
    this.store = store
    this.port = port
    this.preparation = new EventPreparation(work, () => this.port.version?.(), this.port.arrivalMinutes)
  }
  private revision() {
    return outingEpoch(this.store)
  }
  private async live(signal: AbortSignal, includePlanned = false) {
    const at = this.store.clock.now()
    const page = await bounded(3200, (s) => this.port.listings(at, s), signal)
    signal.throwIfAborted()
    const now = this.store.clock.now()
    const unique = new Map<string, Listing>()
    const conflicting = new Set<string>()
    for (const row of page.stories) {
      const item = listing(includePlanned ? { ...row, existingPlan: false } : row, now, !!this.port.local)
      if (!item) continue
      const id = signature(item),
        prior = unique.get(id)
      if (
        prior &&
        (prior.end !== item.end ||
          trimmed(prior.price) !== trimmed(item.price) ||
          key(prior.doors, prior.likedSet) !== key(item.doors, item.likedSet))
      )
        conflicting.add(id)
      if (!prior || item.until > prior.until) unique.set(id, item)
    }
    const items = [...unique.entries()].flatMap(([k, v]) => (conflicting.has(k) ? [] : [v]))
    const complete = page.complete && !conflicting.size
    return {
      items,
      complete,
      version: complete && !includePlanned ? this.port.version?.(page.stories) : undefined,
    }
  }
  private async linked(item: Listing, signal: AbortSignal) {
    return bounded(2000, (s) => this.port.link(item.link, s), signal).catch(() => false)
  }
  private reportEvent(report: Compiled, story: Story, item: BriefItem) {
    if (item.section !== "events" || story.section !== "events" || item.links[0] !== story.links?.[0]) return
    const offered = listing(story, Date.parse(report.through), !!this.port.local)
    if (!offered || offered.start <= this.store.clock.now()) return
    const choice = planFor(offered)
    if (!choice) return
    const stamp = { id: report.id, n: item.n, digest: key(report.revision, item, terms(offered)) }
    return { choice, stamp, terms: terms(offered) }
  }
  opened(ctx: Context, target: string, report: Compiled, story: Story, item: BriefItem) {
    const { turn } = ctx
    if (
      !turn.direct ||
      turn.audience !== "owner" ||
      turn.media.length ||
      !["discord", "t3", "glasses", "discord-voice"].includes(turn.source)
    )
      return
    const offer = this.reportEvent(report, story, item)
    if (!offer) return
    rememberOptions(
      ctx,
      target,
      item.card,
      [offer.choice],
      this.store.clock.now(),
      Infinity,
      undefined,
      offer.stamp,
    )
  }
  fromReport(ctx: Context, target: string, reference: ReportNumber): Selected | undefined {
    const found = this.reports?.resolve(ctx, reference)
    if (!found) return
    const { report, item, story } = found
    const offer = this.reportEvent(report, story, item)
    if (!offer) return
    return {
      source: report.id,
      revision: report.revision,
      choice: offer.choice,
      scope: key(target, ctx.run.session, ctx.run.focus),
      digest: offer.stamp.digest,
      report: offer.stamp,
    }
  }
  private selected(pick: Selected): { plan: string; proof: string; terms?: string } | undefined {
    if (pick.report) {
      const found = this.reports?.item(pick.report.id, pick.report.n)
      if (!found) return
      const offer = this.reportEvent(found.report, found.story, found.item)
      if (!offer || key(offer.stamp) !== key(pick.report) || key(pick.choice) !== key(offer.choice)) return
      return { plan: key(offer.choice), proof: offer.stamp.digest, terms: offer.terms }
    }
    if (!pick.listing) return
    const proof = this.store.get<Selection>("outing", pick.listing)
    if (
      !proof ||
      proof.request !== pick.source ||
      proof.revision !== pick.revision ||
      !this.searchCurrent(proof.search) ||
      proof.until <= this.store.clock.now()
    )
      return
    return proof.options.find((o) => o.plan === key(pick.choice))
  }
  current(pick: Selected) {
    const row = this.selected(pick)
    if (!row) return false
    const stamp = this.store.get<{ until: number; cal: number }>("outing-checked", row.proof)
    return !!stamp && stamp.until > this.store.clock.now() && stamp.cal === this.revision()
  }
  private async refresh(pick: Selected, signal: AbortSignal) {
    const row = this.selected(pick)
    if (!row) return
    const epoch = this.revision()
    const page = await this.live(signal).catch(() => undefined)
    const item = page?.items.find(
      (a) => (row.terms ? terms(a) === row.terms : a.proof === row.proof) && key(planFor(a)) === row.plan,
    )
    if (
      !page?.complete ||
      !item ||
      !(await this.linked(item, signal)) ||
      signal.aborted ||
      !this.selected(pick) ||
      epoch !== this.revision()
    )
      return
    const until = Math.min(item.until, this.store.clock.now() + minute)
    this.store.put("outing-checked", row.proof, { until, cal: epoch }, { due: until })
    return this.current(pick) ? { item, version: page.version } : undefined
  }
  async arrivalCurrent(termsHash: string, signal: AbortSignal) {
    const page = await this.live(signal, true)
    return page.complete && page.items.some((x) => terms(x) === termsHash)
  }
  async verify(pick: Selected, signal: AbortSignal) {
    return !!(await this.refresh(pick, signal))
  }
  private async explore(ctx: Context, binding?: CalendarBinding) {
    const { turn, run, runtime, signal } = ctx
    const q = eventQuestion(run.text)
    if (
      !binding ||
      !q ||
      turn.media.length ||
      !turn.direct ||
      turn.audience !== "owner" ||
      turn.actor !== runtime.settings.profile.principalRef ||
      (isVoice(turn.source) && !turn.consent) ||
      turn.text.trim() !== run.text.trim()
    )
      return
    const view = inspectListing(ctx, binding.target, q.index)
    if (!view) return
    const { cursor, pick, count } = view,
      kind = q.kind ?? (view.question as EventQuestion | undefined)
    // A bare number only answers the immediately preceding question.
    if (!kind) return
    const epoch = this.revision(),
      now = () => this.store.clock.now()
    const keep = (option: OptionView, until: number, version?: string) => {
      const current = runtime.inbox.current(ctx.fence)
      requireThat(current && !signal.aborted && epoch === this.revision() && until > now(), "expired")
      current.payload = {
        ...current.payload,
        viewedOption: option,
        listingDetail: { epoch, until, report: pick?.report },
        eventPrepared: version,
      }
      runtime.inbox.save(current)
    }
    if (cursor.index === undefined || cursor.index >= count) {
      keep({ ...cursor, index: undefined, question: kind }, Math.min(cursor.expires, now() + minute))
      return {
        text:
          count === 3
            ? "Which event, the first, second or third?"
            : count === 2
              ? "Which event, the first or second?"
              : "I only showed one event. Is that the one?",
        private: true,
      }
    }
    if (!pick) return refused("That choice has expired. Ask for current listings.")
    const row = this.selected(pick)
    if (!row) return refused("That choice has expired. Ask for current listings.")
    const link = { source: pick.source, revision: pick.revision, proof: row.proof, plan: row.plan }
    const ready = this.preparation.take(ctx, link, kind)
    const fresh = ready ? undefined : await this.refresh(pick, signal)
    if (!ready && !fresh)
      return refused("That listing changed or I couldn’t verify it. Ask for current listings.")
    const answer =
      ready?.answer ??
      eventDetail(fresh!.item, kind, runtime.settings.profile.timeZone, this.port.arrivalMinutes)
    let until = Math.min(cursor.expires, ready?.until ?? fresh!.item.until, now() + minute)
    if (answer.arrive !== undefined) {
      const end = pick.choice.end,
        arrive = answer.arrive
      const cal = await bounded(3000, (s) => binding.read(arrive, end, s), signal).catch(() => undefined)
      if (
        !cal?.complete ||
        !Number.isSafeInteger(cal.checked) ||
        cal.checked > now() ||
        cal.checked + minute <= now()
      )
        return refused("I can’t verify your calendar for that arrival time.")
      if (
        arrive <= now() ||
        cal.events.some(
          (e) =>
            !Number.isSafeInteger(e.start) ||
            !Number.isSafeInteger(e.end) ||
            e.start >= e.end ||
            (!e.transparent && e.start < end && e.end > arrive),
        )
      )
        return refused("I can’t verify a clear arrival window for that event.")
      until = Math.min(until, cal.checked + minute, arrive)
      cursor.arrival = {
        at: arrive,
        terms: ready?.answer.terms ?? terms(fresh!.item),
        plan: key(pick.choice),
      }
    }
    const still = inspectListing(ctx, binding.target, q.index)
    const unchanged = ready
      ? this.port.version?.() === ready.version && this.selected(pick)?.proof === row.proof
      : this.current(pick)
    if (!unchanged || key(still?.pick) !== key(pick) || epoch !== this.revision() || until <= now())
      return refused("The listing or your plans changed. Ask for current listings.")
    keep(cursor, until, ready?.version)
    if (ready) this.preparation.work.bind(ctx, { ...ready.hit, expires: until }, answer.text, ready.refs)
    if (fresh)
      this.preparation.remember(ctx, link, fresh.item, terms(fresh.item), fresh.version, cursor.expires, kind)
    const evidence = ready?.refs ?? [fresh!.item.id, fresh!.item.proof]
    if (!pick.report && q.kind && (ready || fresh?.version))
      this.preparation.observe(ctx, link, kind, answer.text, evidence, until)
    return { text: answer.text, private: true, evidence }
  }
  eligible(run: Run) {
    const detail = run.payload?.listingDetail as
      { epoch: number; until: number; report?: Selected["report"] } | undefined
    if (detail) {
      if (run.payload?.eventPrepared && run.payload.eventPrepared !== this.port.version?.()) return false
      const view = run.payload?.viewedOption as OptionView
      const source = this.store.get<Run>("run", view.request)
      if (
        detail.epoch !== this.revision() ||
        detail.until <= this.store.clock.now() ||
        source?.revision !== view.revision ||
        !source.proof ||
        source.state !== "done" ||
        (detail.report && !this.reports?.item(detail.report.id, detail.report.n))
      )
        return false
    }
    const ref = run.payload?.listing
    if (typeof ref !== "string") return true
    const s = this.store.get<Selection>("outing", ref)
    return (
      !!s &&
      s.request === run.id &&
      s.revision === run.revision &&
      s.cal === this.revision() &&
      this.searchCurrent(s.search) &&
      s.until > this.store.clock.now() &&
      s.sendUntil > this.store.clock.now()
    )
  }
  private searchCurrent(search?: Search) {
    if (!search) return true
    return (
      search.expires > this.store.clock.now() &&
      search.parents.every((parent) => {
        const r = this.store.get<Run>("run", parent.id)
        return r?.state === "done" && r.proof && !r.payload?.retired && r.revision === parent.revision
      })
    )
  }
  // A filter only carries over the prior question. Fetch the listings and
  // calendars again, including after a verified empty result.
  private refine(ctx: Context, scope: string, zone: string): Search | undefined {
    const { turn, run, runtime } = ctx
    if (
      !turn.direct ||
      turn.audience !== "owner" ||
      turn.actor !== runtime.settings.profile.principalRef ||
      !["discord", "t3"].includes(turn.source) ||
      turn.media.length ||
      turn.attachmentCount ||
      turn.text.trim() !== run.text.trim() ||
      run.text.length > 120
    )
      return
    const old = previousAnswer(ctx)
    const ref = old?.payload?.listing
    if (!old || typeof ref !== "string") return
    const shown = this.store.get<Selection>("outing", ref)
    const search = shown?.search
    if (
      !shown ||
      !search ||
      search.scope !== scope ||
      shown.request !== old.id ||
      shown.revision !== old.revision ||
      shown.until <= this.store.clock.now() ||
      search.parents.length >= 10 ||
      !this.searchCurrent(search)
    )
      return
    const window = narrowOuting(run.text, turn.at, zone, search.window)
    if (!window) return
    return { ...search, window, parents: [...search.parents, { id: old.id, revision: old.revision }] }
  }
  async handle(ctx: Context, binding?: CalendarBinding): Promise<Outcome | undefined> {
    const { turn, run, runtime, signal } = ctx
    const zone = runtime.settings.profile.timeZone
    const prior = watchOf(run),
      alert = alertQuery(run.text)
    const direct = outingRequest(alert ?? run.text, turn.at, zone)
    const criteria = key(zone, binding?.target, run.session, run.focus, turn.device, turn.room)
    const revised = !direct && !alert && !prior ? this.refine(ctx, criteria, zone) : undefined
    const window = direct ?? revised?.window
    if (!window || turn.media.length)
      return prior ? refused("That event search is no longer available.") : this.explore(ctx, binding)
    const voice = isVoice(turn.source)
    if (
      !turn.direct ||
      turn.actor !== runtime.settings.profile.principalRef ||
      turn.audience !== "owner" ||
      (!["discord", "t3"].includes(turn.source) && !(voice && turn.consent && alert))
    )
      return { text: "Ask in a private chat so I can check your plans." }
    const before = this.store.clock.now()
    if (turn.at > before + minute || (!prior && turn.at < before - 10 * minute))
      return refused("That search window is out of date.")
    if (alert && (!binding || run.text !== turn.text.trim() || turn.attachmentCount))
      return refused("I need a direct request and access to your calendars to watch for that.")
    const search: Search | undefined = alert
      ? undefined
      : (revised ?? { window, scope: criteria, parents: [], expires: before + 10 * minute })
    const scope = watchScope(ctx, window, binding?.target ?? "")
    if (prior) {
      if (!alert || scope !== prior.scope || key(prior.window) !== key(window))
        return refused("The original search or calendar binding changed. I closed the alert.")
      if (before >= window.end) return closeWatch(ctx, prior)
    }
    if (before >= window.end) return refused("That event window has already closed.")
    if (alert) {
      const existing = claimWatch(ctx, scope, window.end)
      if (existing) return existing
    }
    const epoch = this.revision()
    const wait = (receipt?: string) => keepLooking(ctx, window, scope, before, epoch, receipt)
    const [feed, schedule] = await Promise.all([
      this.live(signal).catch(() => undefined),
      binding
        ? bounded(
            3500,
            (s) => binding.read(Math.max(before, window.start), window.end + 16 * hour, s),
            signal,
          ).catch(() => undefined)
        : undefined,
    ])
    signal.throwIfAborted()
    const now = this.store.clock.now()
    if (!feed) return alert ? wait() : refused("I couldn’t get current event listings.")
    const verified =
      schedule?.complete &&
      Number.isSafeInteger(schedule.checked) &&
      schedule.checked <= now &&
      now - schedule.checked < minute &&
      this.revision() === epoch &&
      schedule.events.every(
        (e) => Number.isSafeInteger(e.start) && Number.isSafeInteger(e.end) && e.start < e.end,
      )
    if (alert && (!feed.complete || !verified)) return wait()
    const matches = feed.items
      .filter(
        (a) =>
          a.start >= window.start &&
          a.start < window.end &&
          a.until > now &&
          priceFits(window, a.price) &&
          (!window.artist || a.artist) &&
          !schedule?.events.some(
            (e) => !e.transparent && e.start < (a.end ?? a.start + 1) && a.start < e.end,
          ),
      )
      .sort(
        (a, b) =>
          Number(!!b.end) - Number(!!a.end) || Number(b.artist) - Number(a.artist) || a.start - b.start,
      )
    const remember = (
      selected: Listing[],
      checkedAt: number,
      calendarChecked: number,
      options: Selection["options"],
    ) => {
      const active = runtime.inbox.current(ctx.fence)
      requireThat(active && !signal.aborted && this.searchCurrent(search), "expired")
      const ref = key(
        run.id,
        run.revision,
        selected.map((x) => x.proof),
      )
      const until = Math.min(
        checkedAt + 10 * minute,
        search?.expires ?? Infinity,
        ...selected.map((x) => x.until),
      )
      this.store.put(
        "outing",
        ref,
        {
          request: run.id,
          revision: run.revision,
          until,
          search,
          sendUntil: Math.min(checkedAt, calendarChecked) + minute,
          cal: epoch,
          options,
        } satisfies Selection,
        { due: until },
      )
      if (alert) this.store.remove("outing-wait", revisionOf(active))
      active.payload = { ...active.payload, listing: ref, outingAlert: !!alert }
      runtime.inbox.save(active)
      return until
    }
    if (!matches.length) {
      if (alert)
        return wait(
          key(
            feed.items.map((x) => x.proof),
            schedule!.checked,
            epoch,
          ),
        )
      if (!feed.complete || !verified)
        return refused("I couldn’t verify the listings and calendar coverage for that window.")
      this.store.tx(() => remember([], now, schedule.checked, []))
      return {
        text:
          window.maxCents !== undefined
            ? "I didn’t find a listing with a confirmed price in that range that fits your calendar."
            : "I didn’t find a verified match in those listings that fits your calendar.",
        private: true,
        evidence: [
          key(
            epoch,
            schedule.checked,
            window,
            feed.items.map((x) => x.proof),
          ),
        ],
      }
    }
    const shortlist = (alert ? matches.filter((x) => x.end) : matches).slice(0, 6)
    if (alert && !shortlist.length) return wait()
    const links = await parallel(shortlist, 3, (item) => this.linked(item, signal))
    signal.throwIfAborted()
    const checkedAt = this.store.clock.now()
    const linked = shortlist.filter((x, i) => links[i] && x.until > checkedAt)
    if (
      alert &&
      (!linked.length ||
        this.revision() !== epoch ||
        !schedule ||
        checkedAt - schedule.checked >= minute ||
        window.end <= checkedAt)
    )
      return wait()
    if (!linked.length) return refused("I couldn’t verify a current listing link for those events.")
    if (this.revision() !== epoch)
      return refused("Your calendar changed while I was checking. I haven’t saved anything.")
    const timed = linked.filter((x) => x.end)
    const choices =
      binding && verified && feed.complete && timed.length && checkedAt - schedule.checked < minute
        ? timed
        : undefined
    const selected: Listing[] = []
    const content = (item: Listing, i: number) => {
      const stamp =
        style(item.start, zone, true) +
        (item.end ? " – " + style(item.end, zone, false) : " · end time unlisted")
      return (
        i +
        1 +
        ". " +
        item.title +
        " · " +
        item.price +
        "\n" +
        stamp +
        " · " +
        item.venue +
        ", " +
        item.city +
        "\n" +
        item.fit +
        "\n" +
        item.link
      )
    }
    const lines: string[] = []
    for (const item of choices ?? linked) {
      const line = content(item, selected.length)
      if (selected.length === (alert ? 1 : 3) || lines.join("\n\n").length + line.length > 1570) break
      selected.push(item)
      lines.push(line)
    }
    const details = alert
      ? "This fits your calendar. Travel and admission are separate. Reply “Put it on my calendar” to save it."
      : choices
        ? "These times are open on your calendar. Travel and admission are separate."
        : !verified
          ? "I couldn’t verify your calendar."
          : !feed.complete
            ? "Part of the listings feed is unavailable."
            : "I couldn’t verify the full time for these listings."
    const text =
      (alert ? lines[0].replace(/^1\. /, "") : lines.join("\n\n")) +
      "\n\n" +
      details +
      (window.maxCents !== undefined ? " I used the listed price for one admission." : "")
    requireThat(selected.length, "unavailable")
    const plans = choices ? selected.map((x) => planFor(x)!) : []
    const options = plans.map((p, i) => ({ plan: key(p), proof: selected[i].proof }))
    const until = this.store.tx(() => {
      const expires = remember(selected, checkedAt, choices ? schedule!.checked : checkedAt, options)
      if (choices && binding)
        rememberOptions(
          ctx,
          binding.target,
          text,
          plans,
          schedule!.checked,
          expires,
          undefined,
          undefined,
          !!alert,
        )
      return expires
    })
    if (choices && selected.length === 1 && !alert) {
      const item = selected[0]
      this.preparation.remember(
        ctx,
        { source: run.id, revision: run.revision, proof: item.proof, plan: options[0].plan },
        item,
        terms(item),
        feed.version,
        until,
      )
    }
    return {
      text,
      private: true,
      evidence: [...selected.map((a) => a.id), ...(choices ? [key(epoch, schedule!.checked)] : [])],
    }
  }
}
