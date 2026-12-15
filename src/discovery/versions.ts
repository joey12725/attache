import { wakeOutings } from "./outing-signals.ts"
import { z } from "zod"
import type { Store } from "../core/store.ts"
import type { CalendarItem } from "../surfaces/lookups.ts"
import { canonical, day, key, requireThat, sha } from "../core/util.ts"
import type { Story } from "../reports/compiler.ts"
import type { Evidence } from "./next.ts"

type Capture =
  | Evidence
  | { type: "events"; stories: Story[] }
  | {
      type: "calendar"
      calendar: { events: CalendarItem[]; checked: number; complete: boolean }
      selected?: undefined
    }
type Kind = Capture["type"]
type Items = Extract<Evidence, { type: "list" }>["rows"]
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const base = { sequence: z.int().positive(), at: z.int().positive(), scope: digest }
const message = z.discriminatedUnion("state", [
  z.object({ ...base, state: z.literal("current"), digest }).strict(),
  z.object({ ...base, state: z.literal("incomplete") }).strict(),
])
type Snapshot = z.output<typeof message>
type Head = { snapshot: Snapshot; epoch: string; generation: number }
const lifespan = 30_000
const fingerprint = (data: unknown) => sha(canonical(data))

// Both ends hash the same normalized projection. No list labels, titles,
// attendees, addresses, account names or identifiers travel on this route.
export function calendarDigest(events: CalendarItem[]) {
  return fingerprint(
    events
      .map((e) =>
        fingerprint([
          e.account,
          e.id,
          e.start,
          e.end,
          e.zone,
          e.title,
          e.confirmed,
          !!e.allDay,
          e.kind,
          e.place,
          ...(e.endZone || e.instance ? [e.endZone, e.instance] : []),
          ...(e.transparent ? ["transparent"] : []),
        ]),
      )
      .sort(),
  )
}
export function listDigest(rows: Items) {
  return fingerprint(rows.map((i) => [i.id, i.label, i.done]))
}
export function listingDigest(stories: Story[]) {
  return fingerprint(
    stories
      .map((s) =>
        fingerprint([
          s.source,
          s.ref,
          s.rev,
          s.observed,
          s.known,
          s.expires,
          s.section,
          s.kind,
          s.event,
          s.links?.[0],
          !!s.existingPlan,
          !!s.resolved,
        ]),
      )
      .sort(),
  )
}
export function sourceScope(kind: Kind, subject: string, calendars: string[]) {
  if (kind === "events") return fingerprint(["events", calendars.toSorted()])
  return fingerprint(
    kind === "calendar" ? ["calendars", calendars.toSorted()] : ["list", subject.trim().toLowerCase()],
  )
}
function expire(store: Store, kind: Kind) {
  store.put("read-epoch", kind, {
    at: store.clock.now(),
    revision: (store.get<{ revision: number }>("read-epoch", kind)?.revision ?? 0) + 1,
  })
}
export function expireList(store: Store) {
  expire(store, "list")
}
export function expireListings(store: Store) {
  expire(store, "events")
}
export function expireCalendar(store: Store) {
  store.tx(() => {
    expire(store, "calendar")
    wakeOutings(store)
  })
}

// Only a recent, authenticated check covering exactly the same projection
// as the live foreground read is eligible for speculative reuse. The check
// never supplies answer content or proves that an action is authorized.
export class SourceVersions {
  store: Store
  calendars: string[]
  binding: string
  constructor(store: Store, calendars: string[], binding = key(calendars)) {
    this.store = store
    this.calendars = calendars
    this.binding = binding
  }
  private epoch(kind: Kind) {
    return this.store.get<{ at: number; revision: number }>("read-epoch", kind) ?? { at: 0, revision: 0 }
  }
  update(kind: Kind, body: unknown) {
    const row = message.parse(body),
      now = this.store.clock.now()
    requireThat(row.at <= now && now - row.at < lifespan, "expired")
    if (kind !== "list")
      requireThat(this.calendars.length >= 3 && row.scope === sourceScope(kind, "", this.calendars), "auth")
    const ref = key(this.binding, kind, row.scope)
    return this.store.tx(() => {
      const prior = this.store.get<Head>("read-version", ref),
        last = prior?.snapshot
      if (last && last.sequence === row.sequence) {
        requireThat(key(last) === key(row), "conflict")
        return { accepted: false }
      }
      requireThat(!last || (last.sequence < row.sequence && row.at >= last.at), "conflict")
      const epoch = this.epoch(kind)
      requireThat(row.at > epoch.at, "expired")
      if (!prior) requireThat(this.store.rows("read-version", { limit: 501 }).length < 500, "unavailable")
      const continuous =
        prior &&
        prior.epoch === key(epoch) &&
        last?.state === "current" &&
        row.state === "current" &&
        last.digest === row.digest &&
        now - last.at < lifespan
      const generation = continuous ? prior.generation : row.sequence
      if (
        kind !== "list" &&
        (!last ||
          last.state !== row.state ||
          (last.state === "current" && row.state === "current" && last.digest !== row.digest))
      )
        wakeOutings(this.store)
      this.store.put(
        "read-version",
        ref,
        { snapshot: row, epoch: key(epoch), generation },
        { due: row.at + day },
      )
      return { accepted: true }
    })
  }
  revision = (kind: Kind, subject: string) => {
    const ref = key(this.binding, kind, sourceScope(kind, subject, this.calendars))
    const marker = this.store.get<Head>("read-version", ref)
    return key(this.epoch(kind), marker?.generation)
  }
  version = (kind: Kind, subject: string, capture?: Capture) => {
    const scope = sourceScope(kind, subject, this.calendars),
      ref = key(this.binding, kind, scope)
    const head = this.store.get<Head>("read-version", ref)
    if (!head || head.epoch !== key(this.epoch(kind))) return
    const row = head.snapshot,
      now = this.store.clock.now()
    if (row.state !== "current" || row.at > now || now - row.at >= lifespan) return
    if (capture) {
      if (capture.type !== kind) return
      if (capture.type === "calendar") {
        const { calendar, selected } = capture
        if (
          !calendar.complete ||
          calendar.checked > now ||
          now - calendar.checked >= lifespan ||
          calendar.events.some((e) => !this.calendars.includes(e.account)) ||
          calendarDigest(calendar.events) !== row.digest
        )
          return
        if (
          selected &&
          (!this.calendars.includes(selected.account) ||
            calendar.events.filter((e) => e.id === selected.id && e.account === selected.account).length !==
              1 ||
            !calendar.events.some((e) => canonical(e) === canonical(selected)))
        )
          return
      } else if (capture.type === "events") {
        if (listingDigest(capture.stories) !== row.digest) return
      } else if (capture.name !== subject || listDigest(capture.rows) !== row.digest) return
    }
    return key(this.binding, scope, row.digest, head.epoch, head.generation)
  }
}
