import { z } from "zod"
import { readProjection } from "../adapters/lenses.ts"
import type { PlaceMention } from "../memory/recall.ts"
import { zone } from "../core/settings.ts"
import {
  bounded,
  dateAt,
  hour,
  instant,
  key,
  minute,
  offsetDate,
  requireThat,
  sensitive,
  zoned,
} from "../core/util.ts"
import { isVoice, revisionOf } from "../core/inbox.ts"
import type { Context } from "../core/runtime.ts"
import type { Outcome, Run, Selection, Turn } from "../core/types.ts"
import type { Selections } from "./media.ts"
import { permanent } from "./display.ts"
import type { MemoryStore } from "../adapters/memory-store.ts"

const clean = z
  .string()
  .trim()
  .min(1)
  .max(180)
  .refine((v) => !sensitive(v) && !/[\p{Cc}\p{Cf}<>]|https?:|@everyone|@here/iu.test(v))
const time = z.int().positive()
const span = z
  .object({ open: time, close: time })
  .strict()
  .refine((x) => x.open < x.close)
const listing = z
  .object({
    id: clean,
    label: clean,
    aliases: z.array(clean).max(20),
    url: z.string().refine(permanent),
    zone,
    checked: time,
    known: time,
    expires: time,
    verified: z.literal(true),
    date: z.iso.date(),
    complete: z.literal(true),
    periods: z.array(span).max(12),
  })
  .strict()
type Listing = z.output<typeof listing>
export type Visit = {
  label: string
  venue: string
  periods: Listing["periods"]
  version: string
  expires: number
  proof: string
}
const identity = (r: Listing) => key("venue", r.id, r.zone, r.label)
type Binding = { ref: string; device: string; revision: number; source: string }
type Capture = { expires: number; binding?: Binding; adapter?: string }
export type HoursPort = (signal: AbortSignal) => Promise<unknown[]>
export const hoursFormat = z.enum(["milliseconds", "iso"])
export type HoursFormat = z.infer<typeof hoursFormat>
const absoluteTime = z.iso
  .datetime({ offset: true })
  .transform((value) => Date.parse(value))
  .pipe(time)
const isoListing = listing
  .extend({
    checked: absoluteTime,
    known: absoluteTime,
    expires: absoluteTime,
    periods: z.array(z.object({ open: absoluteTime, close: absoluteTime }).strict()).max(12),
  })
  .strict()
  .pipe(listing)
export function verifyHours(raw: unknown[], at: number) {
  const rows = z.array(listing).min(1).max(100).parse(raw)
  requireThat(
    new Set(rows.map((r) => key(r.id, r.date))).size === rows.length &&
      rows.some(
        (r) =>
          r.known <= at &&
          r.checked <= r.known &&
          at - r.checked <= 6 * hour &&
          r.expires > at &&
          r.date >= dateAt(at, r.zone),
      ),
    "partial",
  )
  for (const r of rows) {
    requireThat(r.checked <= r.known && r.known < r.expires && r.known <= at, "partial")
    answer({ mode: "close", implicit: false, date: "tonight", place: r.label }, r, at)
  }
}
export function readHours(
  memory: MemoryStore,
  name: string,
  format: HoursFormat = "milliseconds",
): HoursPort {
  return async (signal) => {
    const result = await readProjection(memory, name, "hours", signal)
    return result.map(({ value, available }) => {
      const r = (format === "iso" ? isoListing : listing).parse(value)
      return { ...r, known: Math.max(r.known, available) }
    })
  }
}
const canonical = (s: string) =>
  s
    .normalize("NFKC")
    .trim()
    .toLocaleLowerCase("en-US")
    .replaceAll("’", "'")
    .replace(/\s+/g, " ")
    .replace(/^the /, "")
// Match complete venue names from the verified directory. A shared word in
// a note is not enough to pick a branch or identify an ambiguous place.
function namedIn(mention: string, row: Listing) {
  const normalize = (s: string) =>
    canonical(s)
      .replace(/[^\p{L}\p{N}']+/gu, " ")
      .trim()
  const quote = " " + normalize(mention) + " "
  return [row.label, ...row.aliases].some((name) => {
    const phrase = normalize(name)
    if (phrase.length < 3 || !quote.includes(" " + phrase + " ")) return false
    return (
      phrase.includes(" ") ||
      (name === row.label &&
        ["at", "visit", "to", "outside", "inside", "called", "try"].some((p) =>
          quote.includes(" " + p + " " + phrase + " "),
        ))
    )
  })
}
const dayWords = "today|tonight|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday"
const closing = new RegExp(
  "^(?:what time|when) (?:does|do|will) (.{1,140}?) (open|close)(?: (?:on )?(" + dayWords + "))?$",
)
const opened = /^is (.{1,140}?) (?:still )?open(?: right now| now)?$/
export function hoursQuestion(s: string) {
  const text = canonical(s)
    .replace(/[?.!]+$/, "")
    .trim()
  const m = text.match(closing),
    check = text.match(opened)
  if (!m && !check) return
  const place = canonical((m ?? check)![1])
  return {
    place,
    mode: m?.[2] ?? "now",
    date: m?.[3],
    implicit:
      /^(it|they|place|venue|there|that place|this place|that venue|this venue|that one|this one)$/.test(
        place,
      ),
  }
}

function requestedDate(at: number, zone: string, target?: string) {
  const date = dateAt(at, zone)
  if (target === "tomorrow") return offsetDate(date, 1)
  if (!target || target === "today" || target === "tonight") return date
  const index = dayWords.split("|").indexOf(target) - 2
  return offsetDate(date, (7 + index - zoned(at, zone).dayOfWeek) % 7)
}
const bind = (s: Selection): Binding => ({
  ref: s.ref,
  revision: s.revision,
  device: s.device,
  source: s.source,
})
const format = (ms: number, row: Listing) => {
  const local = new Intl.DateTimeFormat("en-US", {
    timeZone: row.zone,
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  })
  const weekday = new Intl.DateTimeFormat("en-US", { timeZone: row.zone, weekday: "long" })
  return local.format(ms) + (dateAt(ms, row.zone) === row.date ? "" : " " + weekday.format(ms))
}
function dayHours(row: Listing) {
  const start = instant(row.date, "00:00", row.zone),
    end = instant(offsetDate(row.date, 1), "00:00", row.zone)
  const periods = row.periods.toSorted((a, b) => a.open - b.open)
  requireThat(
    periods.every((p, i) => p.open < end && p.close > start && (!i || periods[i - 1].close <= p.open)),
    "partial",
  )
  return { start, end, periods }
}
function answer(q: NonNullable<ReturnType<typeof hoursQuestion>>, row: Listing, at: number) {
  const { start, end, periods } = dayHours(row)
  const now = periods.find((p) => p.open <= at && p.close > at)
  const next = periods.find((p) => p.open > at && p.open < end)
  const day = new Intl.DateTimeFormat("en-US", { timeZone: row.zone, weekday: "long" }).format(start + hour)
  const name = row.label
  if (!periods.length) return name + " is closed " + day + "."
  if (q.mode === "now") {
    if (now) return "Yes. " + name + " closes at " + format(now.close, row) + "."
    return (
      name +
      " is closed" +
      (next ? ". It opens at " + format(next.open, row) : " for the rest of the day") +
      "."
    )
  }
  if (q.mode === "open") {
    const first = periods[0]
    if (first.open < start) return name + " is already open at midnight on " + day + "."
    return (
      name +
      " opens at " +
      format(first.open, row) +
      (next && first !== next ? " and reopens at " + format(next.open, row) : "") +
      "."
    )
  }
  const last = periods.at(-1)!
  if (last.close <= at) return name + " closed at " + format(last.close, row) + "."
  if (now && now !== last && q.date !== "tonight")
    return name + " closes at " + format(now.close, row) + " and again at " + format(last.close, row) + "."
  return name + " closes at " + format(last.close, row) + "."
}

// The private lens contains date-specific, fully checked venue hours. No
// calendar title, screen capture, owner location or request leaves the runtime.
export class Venues {
  read: HoursPort
  revision = "initial"
  selections: Selections
  constructor(read: HoursPort, selections: Selections) {
    this.read = read
    this.selections = selections
  }
  // Match one place across all local dates touched by a near-term trip.
  // Clip overnight hours at midnight and join only continuous spans.
  async visit(
    place: { label: string } | { venue: string },
    from: number,
    until: number,
    signal: AbortSignal,
  ): Promise<Visit> {
    const version = this.revision
    const page = z
      .array(listing)
      .max(100)
      .parse(await this.read(signal))
    const now = this.selections.store.clock.now()
    requireThat(
      !signal.aborted && version === this.revision && from < until && until - from <= 6 * hour,
      "expired",
    )
    const matches = page.filter((r) => {
      if (r.date < dateAt(from, r.zone) || r.date > dateAt(until - 1, r.zone)) return false
      return "venue" in place
        ? identity(r) === place.venue
        : [r.label, ...r.aliases].some((v) => canonical(v) === canonical(place.label))
    })
    requireThat(matches.length && new Set(matches.map(identity)).size === 1, "partial")
    const row = matches[0],
      venue = identity(row)
    const periods: Listing["periods"] = []
    let expires = Infinity
    for (let date = dateAt(from, row.zone); date <= dateAt(until - 1, row.zone); date = offsetDate(date, 1)) {
      const rows = page.filter(
        (r) => r.date === date && (r.id === row.id || canonical(r.label) === canonical(row.label)),
      )
      const d = rows[0]
      requireThat(
        rows.length === 1 &&
          identity(d) === venue &&
          d.checked <= d.known &&
          d.known <= now &&
          now - d.checked < 6 * hour &&
          d.expires > now,
        "partial",
      )
      expires = Math.min(expires, d.expires, d.checked + 6 * hour)
      const range = dayHours(d)
      for (const span of range.periods) {
        const open = Math.max(range.start, span.open),
          close = Math.min(range.end, span.close)
        const last = periods.at(-1)
        if (last?.close === open) last.close = close
        else periods.push({ open, close })
      }
    }
    return { version, label: row.label, venue, periods, expires, proof: key(venue, periods) }
  }
  selection(t: Turn) {
    const chosen = this.selections.resolve(t.actor, { ref: t.selection, kind: "item" })
    if (
      !chosen ||
      chosen.at > t.at ||
      t.at - chosen.at > 5 * minute ||
      (t.device && chosen.device !== t.device)
    )
      return
    return chosen
  }
  eligible(r: Run) {
    const store = this.selections.store
    const capture = store.get<Capture>("hours-answer", revisionOf(r))
    if (!r.payload?.hours) return true
    if (!capture) return false
    if (capture.expires <= store.clock.now() || (capture.adapter ?? "initial") !== this.revision) return false
    if (!capture.binding) return true
    const t = store.get<{ turn: Turn }>("inbox", r.current)?.turn
    const latest = t && this.selection(t)
    return !!latest && key(bind(latest)) === key(capture.binding)
  }
  async handle(
    ctx: Context,
    follow?: (ctx: Context) => Promise<string | undefined>,
    recall?: (ctx: Context) => Promise<PlaceMention | undefined>,
  ): Promise<Outcome | undefined> {
    const { turn, run, signal, runtime } = ctx,
      q = hoursQuestion(run.text)
    if (!q) return
    const time = () => runtime.store.clock.now()
    const fallback = { text: "Which place do you mean?", failed: true }
    let selected: Selection | undefined,
      hint: string | undefined = q.place,
      mention: PlaceMention | undefined
    if (q.implicit) {
      if (turn.audience !== "owner") return fallback
      selected = this.selection(turn)
      if (turn.selection && !selected)
        return { text: "That selection expired. Show me the place again?", failed: true }
      if (!turn.selection) mention = await recall?.(ctx)
      if (mention && selected) {
        if (turn.reply || mention.at >= selected.at) selected = undefined
        else mention = undefined
      }
      if (mention && !mention.text) return fallback
      hint =
        selected?.label ??
        (mention ? undefined : !isVoice(turn.source) || turn.consent ? await follow?.(ctx) : undefined)
      if (!hint && !mention) return fallback
    }
    // A new decoder invalidates unsent answers. Retry once within the original deadline.
    const observed = await bounded(
      1800,
      async (s) => {
        for (let attempt = 0; attempt < 2; attempt++) {
          const revision = this.revision
          const rows = await this.read(s).catch(() => undefined)
          if (revision === this.revision) return { revision, rows }
          s.throwIfAborted()
        }
      },
      signal,
    ).catch(() => undefined)
    const raw = observed?.revision === this.revision ? observed.rows : undefined
    const now = time(),
      unavailable = { text: "I couldn’t verify current hours for that location.", failed: true }
    if (!raw) return unavailable
    const checked = z.array(listing).max(100).safeParse(raw)
    if (!checked.success) return unavailable
    const rows = checked.data.filter(
      (r) =>
        r.known <= now &&
        r.checked <= r.known &&
        r.expires > now &&
        now - r.checked <= 6 * hour &&
        r.date === requestedDate(now, r.zone, q.date),
    )
    if (selected && key(this.selection(turn)) !== key(selected))
      return { text: "The selection changed. Which place?", failed: true }
    const url = selected?.url && rows.some((r) => r.url === selected?.url) ? selected.url : undefined
    if (mention && (!runtime.store.get("source-view", mention.ref) || mention.expires <= now)) return fallback
    const found = rows.filter((r) =>
      mention
        ? namedIn(mention.text, r)
        : url
          ? r.url === url
          : [r.label, ...r.aliases].some((v) => canonical(v) === canonical(hint!)),
    )
    if (!found.length) return unavailable
    if (found.length > 1)
      return new Set(found.map((x) => x.id)).size > 1
        ? { text: "Which location?", failed: true }
        : unavailable
    const row = found[0]
    const text = answer(q, row, now)
    const live = runtime.inbox.current(ctx.fence)
    requireThat(live?.state === "running", "cancelled")
    const nextChange = Math.min(...row.periods.flatMap((p) => [p.open, p.close]).filter((v) => v > now))
    const expiry = Math.min(
      now + 5 * minute,
      row.expires,
      row.checked + 6 * hour,
      selected?.expires ?? Infinity,
      mention?.expires ?? Infinity,
      nextChange,
      instant(offsetDate(dateAt(now, row.zone), 1), "00:00", row.zone),
    )
    runtime.store.tx(() => {
      runtime.store.put(
        "hours-answer",
        revisionOf(run),
        { adapter: this.revision, binding: selected ? bind(selected) : undefined, expires: expiry },
        { due: now + 24 * hour },
      )
      live.payload = {
        ...live.payload,
        hours: true,
        ...(mention ? { recallSource: mention.ref, privateRecall: true } : {}),
      }
      runtime.inbox.save(live)
    })
    return { text, evidence: [key(row), ...(mention ? [mention.ref] : [])], private: !!mention }
  }
}
