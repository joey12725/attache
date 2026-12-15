import type { Brief, BriefItem, Evidence } from "../../spec/contracts.ts"
import { dateAt, day, hour, iso, key, minute, requireThat, safeURL, sensitive, zoned } from "../core/util.ts"
import { plainCopy } from "./copy.ts"
import { cleanURL } from "../delivery/render.ts"
import { Attention, factHash, type Material } from "./attention.ts"
import { Contacts, type Contact } from "./contacts.ts"

export type Section = BriefItem["section"]
export const sections: Record<Section, string> = {
  headline: "What changed",
  today: "Today",
  "loose-ends": "Loose ends",
  news: "News",
  events: "Worth going to",
  "reach-out": "Reach out",
  made: "Made for you",
  odds: "Odds and ends",
  skipped: "Skipped",
  jobs: "Jobs",
}
export type Feed = {
  id: string
  label: string
  section: Section
  checked: number
  asOf: number
  maxAge: number
  state: "fresh" | "empty" | "unavailable" | "invalid" | "partial"
  canary?: boolean
  reason?: string
  cursor?: string
}
export type Story = Material & {
  source: string
  ref: string
  rev: number
  observed: number
  known: number
  section: Section
  priority: number
  supporting?: Evidence[]
  card: string
  spoken?: string
  short?: string
  links?: string[]
  shared?: boolean
  actionRef?: string
  expires?: number
  resolved?: boolean
  existingPlan?: boolean
  liveDelivery?: boolean
  groupSize?: number
  identityVerified?: boolean
  kind?:
    | "health"
    | "weather"
    | "calendar"
    | "chat"
    | "ask"
    | "artist"
    | "video"
    | "ground"
    | "wave"
    | "promise"
    | "event"
  news?: {
    desk: "national" | "world" | "stack" | "local" | "hobby"
    contributors?: number
    impact?: string
    verified: number
    thinWeekend?: boolean
  }
  event?: {
    title?: string
    end?: number
    doors?: number
    likedSet?: { name: string; at: number }
    at: number
    venue: string
    price: string
    fit: string
    checked: number
    radar: number
    city: string
  }
  health?: { sleepAt: number; readinessAt: number; latestWeight: number; trendDays: number }
}
export type JobLine = {
  at: number
  fresh: number
  total: number
  exceptions: { name: string; since: number }[]
  repairs: number
}
export type SourceWindow = { from: number; through: number; cursor?: string }
export type Assembly = {
  feeds: Feed[]
  entries: Story[]
  through: number
  from: number
  contacts?: Contact[]
  holdsReconciled?: boolean
  watcher?: JobLine
  extraShows?: string
  extraWork?: string
  gaps?: string[]
  /** An advance edition for a later local date, compiled from inputs gathered now. */
  edition?: string
  /** A pre-ranked drift suggestion (December 14 correction). It replaces the
   * contact-pool nomination when present. Never sent. */
  reachout?: {
    id: string
    ref: string
    label: string
    circle: string
    reason: string
    draft: string
    checked: number
  }
}
export type Compiled = Brief & {
  selected: Story[]
  skipped: string[]
  wordCount: number
  dispositions: { ref: string; reason: string }[]
  contact?: Pick<Contact, "id" | "circle">
  watermarks: Record<string, SourceWindow>
  writer: "primary" | "alternate" | "deterministic"
  quality: string[]
}
export const words = (s: string) => s.trim().split(/\s+/).filter(Boolean).length
// Verify and publish the very same URL. Normalize ordinary tracking keys
// before selection, never URLs carrying a capability or credentials.
export function reportLink(value: string) {
  if (value.length > 1536 || !safeURL(value, true) || /[\s\p{Cc}<>\[\]\\\x60]/u.test(value)) return
  const target = new URL(value)
  for (const param of target.searchParams.keys()) {
    if (
      /(?:^|[-_])(?:access[-_]?token|api[-_]?key|key|secret|token|sig|policy|expires|signature|authorization|password)$|^x-amz-/i.test(
        param,
      )
    )
      return
  }
  return cleanURL(value).replaceAll("(", "%28").replaceAll(")", "%29")
}
const count = (s: Story) => (["news", "made", "jobs", "skipped"].includes(s.section) ? 0 : words(s.card))
function compact(story: Story) {
  if (
    !story.short ||
    story.kind === "health" ||
    !["headline", "today", "loose-ends", "odds"].includes(story.section)
  )
    return 0
  return Math.max(0, words(story.card) - words(story.short))
}
function shorten(s: Story) {
  if (compact(s)) {
    s.card = s.short!
    s.spoken = s.short
  }
}
// First take all eligible categories. Use only source-supplied shorter copy,
// then trim optional rows working back from the bottom of each section.
// Never cut a sentence, erase a category, drop an artist or shrink news.
function fitBody(stories: Story[], dispositions: Map<Story, { reason: string }>) {
  let total = stories.reduce((n, s) => n + count(s), 0)
  if (total <= 700) return total
  for (const s of [...stories].sort((a, b) => compact(b) - compact(a))) {
    const saving = compact(s)
    if (!saving || total <= 700) break
    if (total - saving < 400) continue
    shorten(s)
    total -= saving
  }
  for (const [section, keep] of [
    ["odds", 1],
    ["loose-ends", 1],
    ["events", 2],
  ] as const) {
    const candidates = stories.filter((s) => s.section === section && s.kind !== "artist").slice(keep)
    for (const s of candidates.reverse()) {
      if (total <= 700) break
      if (total - count(s) < 400) continue
      const row = dispositions.get(s)
      if (row) row.reason = "body limit"
      total -= count(s)
      stories.splice(stories.indexOf(s), 1)
    }
  }
  return total
}

export const age = (delta: number) =>
  delta < hour
    ? Math.floor(delta / minute) + "m"
    : delta < day
      ? Math.floor(delta / hour) + "h"
      : Math.floor(delta / day) + "d"
const shortTime = (ms: number, zone: string) =>
  new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(ms)
export function jobLine(w: JobLine | undefined, now: number, zone: string) {
  if (!w || !Number.isFinite(w.at) || w.at <= 0 || w.at > now)
    return "WATCHER SILENT · last check unavailable"
  if (now - w.at > 30 * minute) return "WATCHER SILENT since " + shortTime(w.at, zone)
  return [
    w.fresh + " of " + w.total + " fresh at " + shortTime(w.at, zone),
    ...w.exceptions.slice(0, 3).map((x) => x.name + " " + age(now - x.since)),
    w.repairs + (w.repairs === 1 ? " repair" : " repairs"),
  ].join(" · ")
}
function validation(s: Story, at: number, zone: string) {
  if (
    !s.ref ||
    !s.subject ||
    !s.rev ||
    !Object.keys(s.facts).length ||
    !s.card.trim() ||
    !Number.isFinite(s.priority) ||
    !Number.isFinite(s.observed) ||
    !Number.isFinite(s.known) ||
    s.known > at ||
    s.observed > at ||
    s.known < s.observed ||
    sensitive(JSON.stringify(s)) ||
    s.links?.some((x) => !reportLink(x))
  )
    return "invalid evidence"
  if (s.decision) return "decision belongs in attention queue"
  if (s.liveDelivery) return "answered at origin"
  if (s.resolved) return "resolved"
  if ((s.expires ?? Infinity) <= at) return "expired"
  if (s.kind === "weather" && at - s.observed > 3 * hour) return "stale weather"
  if (s.kind === "calendar" && at - s.observed > 5 * minute) return "calendar needs refresh"
  if (s.kind === "health") {
    const h = s.health
    if (
      !h ||
      [h.sleepAt, h.readinessAt, h.latestWeight].some(
        (v) => !Number.isFinite(v) || v > at || at - v > 36 * hour,
      ) ||
      h.trendDays !== 7
    )
      return "incomplete health"
  }
  if (s.section === "loose-ends") {
    if ((s.groupSize ?? 1) > 6 || !s.identityVerified) return "unresolved identity or large group"
    if (s.kind === "ask" && at - s.observed > 7 * day) return "ask aged out"
  }
  if (s.section === "news") {
    const n = s.news
    const weekend = zoned(at, zone).dayOfWeek > 5
    const maxAge = s.kind === "ground" && weekend && n?.thinWeekend ? 48 * hour : day
    if (
      !n ||
      !Number.isFinite(n.verified) ||
      n.verified > at ||
      at - n.verified > 6 * hour ||
      at - s.observed > maxAge ||
      !s.links?.length
    )
      return "unverified news"
    if (n.desk === "stack" && !n.impact?.trim()) return "no impact"
    if (words(s.card) > 45) return "needs short copy"
  }
  if (s.section === "events") {
    const e = s.event
    if (s.existingPlan) return "already planned"
    if (
      !e ||
      !Number.isFinite(e.at) ||
      (e.end !== undefined && (!Number.isFinite(e.end) || e.end <= e.at)) ||
      !e.venue.trim() ||
      !e.price.trim() ||
      !e.fit.trim() ||
      !e.city.trim() ||
      !s.links?.length ||
      [e.radar, e.checked].some((v) => !Number.isFinite(v) || v > at || at - v > 7 * day)
    )
      return "unverified event"
    const n = zoned(at, zone).toPlainDate().until(zoned(e.at, zone).toPlainDate()).days
    if (n < 1 || n > 21) return "outside window"
  }
  if (s.section === "made" && (!s.links?.length || words(s.card) > 25))
    return "missing deliverable or short copy"
  if (s.section === "headline" && (s.card.match(/[.!?](?:\s|$)/g)?.length ?? 0) > 2)
    return "needs concise headline"
}
function evidenceFor(s: Story): Evidence {
  return {
    ref: s.ref,
    revision: String(s.rev),
    source: s.source,
    observedAt: iso(s.observed),
    knownAt: iso(s.known),
    visibility: s.shared ? "shareable-in-scope" : "owner-renderable",
    validUntil: s.expires ? iso(s.expires) : undefined,
  }
}
function toItem(s: Story, n: number): BriefItem {
  return {
    n,
    key: key(s.source, s.ref),
    section: s.section,
    factHash: factHash(s.subject, s.facts),
    evidence: s.supporting ?? [evidenceFor(s)],
    spoken: plainCopy(s.spoken) ?? plainCopy(s.card) ?? "Details unavailable.",
    card: plainCopy(s.card) ?? "Details unavailable.",
    links: s.links?.map(cleanURL) ?? [],
    actionRef: s.actionRef,
    sensitivity: s.shared ? "shared-safe" : "owner",
  }
}
const quotas: Partial<Record<Section, number>> = {
  headline: 1,
  "loose-ends": 5,
  news: 5,
  "reach-out": 1,
  made: 8,
  odds: 4,
  skipped: 1,
  jobs: 1,
}
export class Compiler {
  attention: Attention
  contacts: Contacts
  zone: string
  constructor(attention: Attention, contacts: Contacts) {
    this.attention = attention
    this.contacts = contacts
    this.zone = attention.zone
  }
  compile(input: Assembly, available: (url: string) => boolean = () => true): Compiled {
    const { through: now, from } = input,
      zone = this.zone,
      date = input.edition ?? dateAt(now, zone)
    requireThat(!input.edition || /^\d{4}-\d\d-\d\d$/.test(input.edition), "bad-input")
    requireThat(!input.edition || input.edition >= dateAt(now, zone), "bad-input")
    requireThat(Number.isFinite(from) && from <= now && now <= this.attention.store.clock.now(), "bad-input")
    const degraded = new Set<Section>(),
      watermarks: Compiled["watermarks"] = {}
    const quality: string[] = [],
      skipped = new Set((input.gaps ?? []).map((g) => plainCopy(g) ?? "Unavailable source")),
      dispositions: Compiled["dispositions"] = []
    if (!input.feeds.length) {
      for (const section of Object.keys(sections) as Section[])
        if (section !== "jobs" && section !== "skipped") degraded.add(section)
      skipped.add("Collection unavailable")
    }
    const feeds = new Map(input.feeds.map((f) => [f.id, f]))
    requireThat(feeds.size === input.feeds.length)
    const dark = (f: Feed, _reason: string) => {
      degraded.add(f.section)
      const delta = now - f.asOf
      skipped.add(
        (plainCopy(f.label) ?? "Unavailable source") +
          " (" +
          (Number.isFinite(delta) && delta >= 0 ? age(delta) : "age unknown") +
          ")",
      )
      delete watermarks[f.id]
    }
    const blockedAtRead = new Set<string>()
    for (const f of input.feeds) {
      const max =
        f.id === "chat"
          ? Math.min(day, f.maxAge)
          : f.section === "reach-out"
            ? Math.min(48 * hour, f.maxAge)
            : f.maxAge
      const stale =
        !Number.isFinite(max) ||
        max <= 0 ||
        !Number.isFinite(f.checked) ||
        f.checked > now ||
        f.asOf > f.checked ||
        !Number.isFinite(f.asOf) ||
        now - f.asOf > max
      if (stale || (f.state !== "partial" && f.state !== "fresh")) blockedAtRead.add(f.id)
      if (
        stale ||
        !["fresh", "empty"].includes(f.state) ||
        (f.state === "empty" && (!f.canary || input.entries.some((s) => s.source === f.id)))
      )
        dark(f, f.reason ?? "dark source")
      else watermarks[f.id] = { from, through: f.asOf, cursor: f.cursor }
    }
    const candidates: Story[] = [],
      seen = new Set<string>(),
      seenSubjects = new Set<string>()
    const included = new Map<Story, { ref: string; reason: string }>()
    const add = (s: Story, reason: string) => {
      const row = { ref: s.ref, reason }
      dispositions.push(row)
      if (reason === "included") included.set(s, row)
    }
    const order = (a: Story, b: Story) =>
      b.priority - a.priority || b.observed - a.observed || a.ref.localeCompare(b.ref)
    const recent = new Map<string, Story>()
    for (const e of input.entries) {
      const id = key(e.source, e.ref),
        previous = recent.get(id)
      if (e.known > now) {
        add(e, "after cutoff")
        continue
      }
      if (previous && (previous.rev > e.rev || (previous.rev === e.rev && previous.known >= e.known))) {
        add(e, "superseded")
        continue
      }
      if (previous) add(previous, "superseded")
      recent.set(id, e)
    }
    for (const e of [...recent.values()].sort(order)) {
      const f = feeds.get(e.source)
      if (!f || f.section !== e.section || ["jobs", "skipped", "reach-out"].includes(e.section)) {
        add(e, "no source contract")
        continue
      }
      if (blockedAtRead.has(f.id)) {
        add(e, "dark input")
        continue
      }
      const s: Story = {
        ...e,
        supporting: undefined,
        card: plainCopy(e.card) ?? "",
        short: plainCopy(e.short),
        spoken: plainCopy(e.spoken),
      }
      const invalid = validation(s, now, zone)
      if (invalid) {
        add(s, invalid)
        if (/^(invalid|stale|calendar|unverified|missing deliverable|needs)/.test(invalid)) dark(f, invalid)
        continue
      }
      const why = this.attention.why(s, now),
        digest = factHash(s.subject, s.facts)
      if (why) {
        add(s, why)
        continue
      }
      if (seen.has(digest) || seenSubjects.has(s.subject)) {
        add(s, "duplicate")
        continue
      }
      s.links = s.links?.map((x) => reportLink(x)!)
      if (s.links?.some((url) => !available(url))) {
        add(s, "link unavailable")
        dark(f, "link unavailable")
        continue
      }
      seen.add(digest)
      seenSubjects.add(s.subject)
      candidates.push(s)
    }
    if (!candidates.some((s) => s.section === "headline")) {
      const overlap = calendarOverlap(candidates, now, zone)
      if (overlap && !this.attention.why(overlap, now)) candidates.push(overlap)
    }
    const system = (section: Section, card: string): Story => ({
      source: "report",
      subject: section + "-" + date,
      ref: key(section, date),
      rev: 1,
      section,
      facts: { date, card },
      observed: now,
      known: now,
      priority: 1,
      card,
    })
    const contactFact = (c: Pick<Contact, "id" | "reason">) => ({
      subject: "contact/" + c.id,
      facts: { person: c.id, reason: c.reason },
    })
    const drifted = input.reachout
    const nomination = degraded.has("reach-out")
      ? undefined
      : drifted
        ? !!plainCopy(drifted.label) &&
          !!plainCopy(drifted.reason) &&
          !!plainCopy(drifted.draft) &&
          now - drifted.checked <= 48 * hour &&
          drifted.checked <= now &&
          !this.attention.why(
            { subject: "contact/" + drifted.id, facts: { person: drifted.id, reason: drifted.reason } },
            now,
          )
          ? drifted
          : undefined
        : this.contacts.select(
            input.contacts ?? [],
            !!input.holdsReconciled,
            now,
            (c) =>
              !!plainCopy(c.label) &&
              !!plainCopy(c.reason) &&
              !!plainCopy(c.draft) &&
              !this.attention.why(contactFact(c), now),
          )?.contact
    if (nomination) {
      const contact = {
        ...system("reach-out", nomination.label + " — " + nomination.reason + " “" + nomination.draft + "”"),
        source: "contacts",
        ...contactFact(nomination),
        ref: nomination.ref,
        observed: nomination.checked,
      }
      candidates.push(contact)
    }
    candidates.push(system("jobs", jobLine(input.watcher, now, zone)))
    if (
      !input.watcher ||
      !Number.isFinite(input.watcher.at) ||
      input.watcher.at <= 0 ||
      now - input.watcher.at > 30 * minute ||
      input.watcher.at > now
    )
      degraded.add("jobs")
    const selected: Story[] = [],
      state: Brief["sections"] = {}
    for (const section of Object.keys(sections) as Section[]) {
      const group = candidates.filter((s) => s.section === section).sort(order)
      if (section === "skipped" && skipped.size) group.push(system("skipped", [...skipped].join(", ")))
      let picked: Story[] = []
      if (section === "news") {
        const take = (s?: Story) => {
          if (s && !picked.includes(s) && picked.length < 5) picked.push(s)
        }
        const major = group.find((s) => s.kind === "ground" && (s.news?.contributors ?? 0) >= 100)
        take(major)
        for (const desks of [["national", "world"], ["stack"], ["local"]]) {
          if (!picked.some((s) => desks.includes(s.news!.desk)))
            take(group.find((s) => desks.includes(s.news!.desk)))
        }
        for (const s of group) {
          const desk = s.news!.desk
          if (
            ["national", "world"].includes(desk) &&
            picked.filter((p) => ["national", "world"].includes(p.news!.desk)).length >= 2
          )
            continue
          if (desk === "stack" && picked.filter((p) => p.news!.desk === "stack").length >= 2) continue
          take(s)
        }
      } else if (section === "events") {
        picked = [
          ...group.filter((s) => s.kind !== "artist").slice(0, 3),
          ...group.filter((s) => s.kind === "artist").slice(0, 2),
        ]
      } else {
        let used = 0
        for (const s of group) {
          if (
            picked.length >= (quotas[section] ?? 8) ||
            (["health", "video"].includes(s.kind ?? "") && picked.some((x) => x.kind === s.kind))
          )
            continue
          if (section === "today" && used + words(s.card) > 120) {
            if (used + words(s.card) - compact(s) > 120) continue
            shorten(s)
          }
          picked.push(s)
          used += count(s)
        }
      }
      const remainder = group.filter(
        (s) => !picked.includes(s) && ((section === "events" && s.kind === "artist") || section === "made"),
      )
      let linked = false
      if (remainder.length && picked.length) {
        const url = reportLink((section === "events" ? input.extraShows : input.extraWork) ?? "")
        const last = picked.at(-1)!
        if (url && available(url) && !picked.some((item) => item.links?.includes(url))) {
          last.links = [...(last.links ?? []), url]
          // An index of the owner's artists or finished work stays private.
          last.shared = false
          linked = true
        } else {
          const label = section === "events" ? "Other shows" : "More finished work"
          skipped.add(label + " (index unavailable)")
          quality.push(label + " withheld")
          degraded.add(section)
          for (const s of remainder) delete watermarks[s.source]
        }
      }
      for (const s of group)
        add(
          s,
          picked.includes(s)
            ? "included"
            : remainder.includes(s)
              ? linked
                ? "linked from index"
                : "index unavailable"
              : "below cut",
        )
      selected.push(...picked)
      state[section] = degraded.has(section) ? "degraded" : picked.length ? "present" : "empty"
    }
    const wordCount = fitBody(selected, included)
    if (wordCount < 400 || wordCount > 700) quality.push("body length")
    if (!selected.some((s) => s.section === "headline")) quality.push("no verified headline")
    if (selected.filter((s) => s.section === "news").length < 3) quality.push("thin news")
    if (selected.filter((s) => s.section === "events" && s.kind !== "artist").length < 2)
      quality.push("thin events")
    const contact =
      nomination && selected.some((x) => x.section === "reach-out")
        ? { id: nomination.id, circle: nomination.circle }
        : undefined
    const id = key("morning", zone, date)
    return {
      id,
      date,
      zone,
      fromCutoff: iso(from),
      through: iso(now),
      revision: 1,
      items: selected.map((s, i) => toItem(s, i + 1)),
      sections: state,
      quality,
      selected,
      wordCount,
      skipped: [...skipped],
      dispositions,
      contact,
      watermarks,
      writer: "deterministic",
    }
  }
}

// A headline may be derived from two current confirmed calendar rows. Build it
// after eligibility and suppression, so a muted or rejected event doesn't come
// back through its neighbor. Never infer an overlap from titles alone.
function calendarOverlap(stories: Story[], now: number, zone: string): Story | undefined {
  const slots = stories
    .flatMap((story) => {
      const { title, start, end, conflict, allDay } = story.facts
      if (
        story.kind !== "calendar" ||
        story.source !== "calendar" ||
        story.section !== "today" ||
        conflict !== true ||
        allDay ||
        typeof start !== "number" ||
        typeof end !== "number" ||
        typeof title !== "string" ||
        !plainCopy(title) ||
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start >= end ||
        end <= now ||
        (start > now && dateAt(start, zone) !== dateAt(now, zone))
      )
        return []
      return [{ story, start, end, title: plainCopy(title)! }]
    })
    .sort((a, b) => a.start - b.start)
  const fmt = new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", minute: "2-digit" })
  for (let i = 1; i < slots.length; i++) {
    const b = slots[i],
      a = slots[i - 1]
    if (b.start >= a.end) continue
    const end = Math.min(a.end, b.end)
    const until = fmt.format(end) + (dateAt(end, zone) === dateAt(now, zone) ? "" : " tomorrow")
    const window = b.start <= now ? "until " + until : "from " + fmt.format(b.start) + " to " + until
    const labels = a.title + " and " + b.title
    const names = labels.length <= 95 && a.title !== b.title && !/[.!?]/.test(labels) ? labels : "Two plans"
    const ref = key("overlap", ...[a.story.ref, b.story.ref].sort())
    return {
      source: "calendar",
      ref,
      section: "headline",
      rev: 1,
      priority: 100,
      subject: ref,
      card: names + " overlap " + window + ".",
      facts: { start: b.start, end, first: a.story.ref, second: b.story.ref },
      expires: end,
      observed: Math.max(a.story.observed, b.story.observed),
      known: Math.max(a.story.known, b.story.known),
      supporting: [evidenceFor(a.story), evidenceFor(b.story)],
    }
  }
}
