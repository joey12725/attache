import { byId, headers, mailSensitive, type MessageKey } from "./mail.ts"
import { removals } from "./calendar-removals.ts"
import { moves } from "./calendar-moves.ts"
import { rememberVersion, calendarSlot } from "./calendar-entry.ts"
import { expireCalendar } from "../discovery/versions.ts"
import { z } from "zod"
import { instant, iso, key, parallel, requireThat, sensitive, type Clock } from "../core/util.ts"
import type { Store } from "../core/store.ts"
import type { Calendar, CalendarItem } from "../surfaces/lookups.ts"
import { Http } from "./http.ts"
import { ComposioConnect, connectBase } from "./composio-connect.ts"
import { zone } from "../core/settings.ts"
import type { Grant } from "../core/types.ts"
import { operationDigest, type Committer, type Operation, type Proof } from "../work/authority.ts"

const text = z.string().min(1)
const time = z.object({ dateTime: text.optional(), date: text.optional(), timeZone: zone.optional() })
const entry = z.object({
  id: text,
  etag: text.optional(),
  transparency: z.enum(["opaque", "transparent"]).optional(),
  iCalUID: text.optional(),
  status: text,
  summary: z.string().default("Busy"),
  start: time.optional(),
  end: time.optional(),
  eventType: z.string().optional(),
  location: z.string().optional(),
  description: z.string().optional(),
  attendees: z
    .array(z.object({ self: z.boolean().optional(), responseStatus: z.string().optional() }))
    .optional(),
})
const response = z.object({
  successful: z.boolean().optional(),
  error: z.unknown().optional(),
  data: z.unknown(),
})
const loose = z.record(z.string(), z.unknown())
export const accounts = z
  .object({
    messageBody: z.boolean().optional(),
    conditionalMoves: z.boolean().optional(),
    conditionalRemovals: z.boolean().optional(),
    identity: text,
    version: text,
    mail: z.record(
      z
        .string()
        .regex(/^[\p{L}\p{N}][\p{L}\p{N} .@+_-]{0,59}$/u)
        .refine((s) => !sensitive(s)),
      text,
    ),
    calendars: z
      .array(
        z.object({ name: text, account: text, calendar: text, zone, role: z.enum(["owner", "assistant"]) }),
      )
      .min(3),
  })
  .superRefine((v, c) => {
    const bound = Object.values(v.mail)
    if (
      bound.length > 24 ||
      new Set(bound).size !== bound.length ||
      new Set(Object.keys(v.mail).map((s) => s.trim().toLowerCase())).size !== bound.length
    )
      c.addIssue({ code: "custom", message: "Mailboxes need distinct local names and connected accounts" })
    const a = v.calendars.filter((x) => x.role === "assistant")
    const o = v.calendars.filter((x) => x.role === "owner")
    if (
      a.length !== 1 ||
      a[0].calendar === "primary" ||
      new Set(o.map((x) => x.account)).size < 2 ||
      new Set(v.calendars.map((x) => x.name)).size !== v.calendars.length ||
      new Set(v.calendars.map((x) => key(x.account, x.calendar))).size !== v.calendars.length
    )
      c.addIssue({ code: "custom", message: "Bind two owner accounts and one distinct assistant calendar" })
  })
type Accounts = z.infer<typeof accounts>
type Tool = "GOOGLECALENDAR_EVENTS_LIST" | "GOOGLECALENDAR_CREATE_EVENT" | "GMAIL_FETCH_EMAILS"
const parseTime = (t: z.infer<typeof time>, fallback: string) => {
  if (t.dateTime) {
    if (/(?:Z|[+-]\d\d:\d\d)$/i.test(t.dateTime)) return Date.parse(t.dateTime)
    const [d, when] = t.dateTime.split("T")
    return instant(d, when, t.timeZone ?? fallback)
  }
  requireThat(t.date, "partial")
  return instant(t.date, "00:00", t.timeZone ?? fallback)
}
export class Composio {
  private eventVersions = new WeakMap<CalendarItem, string>()
  removals(store: Store) {
    return removals(this, store)
  }
  moves(store: Store) {
    return moves(this, store)
  }
  api: Http
  accounts: Accounts
  clock: Clock
  // Composio Connect (MCP, consumer key) when the binding names its host. The
  // REST key is revoked. Account bindings are then Connect account ids such as
  // googlecalendar_name-word. The REST-only proxy paths (conditional moves and
  // removals, message bodies) stay unavailable on Connect and fail closed.
  connect?: ComposioConnect
  constructor(api: Http, config: Accounts, clock: Clock) {
    this.api = api
    this.accounts = accounts.parse(config)
    this.clock = clock
    if (api.base.href === connectBase) this.connect = new ComposioConnect(api)
  }
  private async execute(
    tool: Tool,
    account: string,
    inputs: Record<string, unknown>,
    signal: AbortSignal,
    eligible?: () => boolean,
    beforeDispatch?: (signal: AbortSignal) => Promise<void>,
  ) {
    if (this.connect) {
      const data = await this.connect.one({ tool, account, args: inputs }, signal, {
        eligible,
        beforeDispatch,
      })
      return loose.parse(data.response_data ?? data)
    }
    const result = await this.api.json(
      "tools/execute/" + tool,
      {
        signal,
        eligible,
        beforeDispatch,
        body: {
          user_id: this.accounts.identity,
          version: this.accounts.version,
          connected_account_id: account,
          arguments: inputs,
        },
      },
      response,
    )
    requireThat(result.successful !== false && !result.error, "partial")
    const data = loose.parse(result.data)
    return loose.parse(data.response_data ?? data)
  }
  private async pages(
    tool: "GOOGLECALENDAR_EVENTS_LIST" | "GMAIL_FETCH_EMAILS",
    acct: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) {
    const calendar = tool === "GOOGLECALENDAR_EVENTS_LIST"
    const found: unknown[] = [],
      seen = new Set<string>()
    let cursor: string | undefined
    for (let i = 0; i < 20; i++) {
      const input = { ...args, [calendar ? "pageToken" : "page_token"]: cursor }
      const result = await this.execute(tool, acct, input, signal)
      const rows = calendar ? (result.items ?? result.events) : result.messages
      requireThat(Array.isArray(rows) && rows.length <= (calendar ? 2500 : 100), "partial")
      found.push(...rows)
      const next = result.nextPageToken ?? result.next_page_token
      if (next == null || next === "") return found
      requireThat(typeof next === "string" && !seen.has(next), "partial")
      seen.add(next)
      cursor = next
    }
    throw Error("Incomplete calendar or mail pagination")
  }
  async events(account: Accounts["calendars"][number], from: number, to: number, signal: AbortSignal) {
    requireThat(this.accounts.calendars.some((c) => key(account) === key(c)) && to > from, "auth")
    const rows = await this.pages(
      "GOOGLECALENDAR_EVENTS_LIST",
      account.account,
      {
        calendarId: account.calendar,
        timeMin: iso(from),
        timeMax: iso(to),
        maxResults: 250,
        singleEvents: true,
        showDeleted: true,
        orderBy: "startTime",
      },
      signal,
    )
    const events: CalendarItem[] = []
    for (const x of rows) {
      const e = entry.parse(x)
      if (e.status === "cancelled" || e.attendees?.some((x) => x.self && x.responseStatus === "declined"))
        continue
      requireThat(e.start && e.end, "partial")
      const start = parseTime(e.start, account.zone),
        end = parseTime(e.end, account.zone)
      requireThat(Number.isFinite(start) && Number.isFinite(end) && end > start, "partial")
      if (end <= from || start >= to) continue
      events.push({
        account: account.name,
        id: e.id,
        title: sensitive(e.summary) ? "Busy" : e.summary,
        confirmed: e.status === "confirmed",
        start,
        end,
        zone: e.start.timeZone ?? account.zone,
        transparent: e.transparency === "transparent" || undefined,
        endZone:
          e.end.timeZone && e.end.timeZone !== (e.start.timeZone ?? account.zone)
            ? e.end.timeZone
            : undefined,
        instance: e.iCalUID ? key(e.iCalUID, start) : undefined,
        allDay: !e.start.dateTime || undefined,
        place: e.location && !sensitive(e.location) ? e.location : undefined,
        kind: /\b(?:flight|boarding)\b/i.test(e.summary) ? "flight" : e.eventType,
      })
      if (e.etag && (this.accounts.conditionalMoves || this.accounts.conditionalRemovals))
        this.eventVersions.set(events.at(-1)!, e.etag)
    }
    return events
  }
  async calendar(from: number, to: number, signal: AbortSignal): Promise<Calendar> {
    const checked = this.clock.now()
    const all = await parallel(this.accounts.calendars, 3, (c) =>
      this.events(c, from, to, signal).catch(() => undefined),
    )
    return {
      checked,
      complete: all.every(Boolean),
      events: all.flatMap((x) => x ?? []).sort((a, b) => a.start - b.start),
    }
  }
  async mail(account: string, query: string, signal: AbortSignal) {
    requireThat(
      Object.hasOwn(this.accounts.mail, account) &&
        query.trim() &&
        query.length <= 512 &&
        !mailSensitive(query),
      "auth",
    )
    const rows = await this.pages(
      "GMAIL_FETCH_EMAILS",
      this.accounts.mail[account],
      {
        query,
        user_id: "me",
        include_spam_trash: false,
        max_results: 100,
        include_payload: false,
        verbose: false,
      },
      signal,
    )
    return headers(this, account, rows, this.clock.now())
  }
  message(row: MessageKey, signal: AbortSignal) {
    return byId(this, row, signal)
  }
  inferred(store: Store): Committer {
    const target = this.accounts.calendars.find((c) => c.role === "assistant")!
    const parse = (op: Operation) => {
      requireThat(
        op.capability === "internal-write" && op.action === "calendar-inferred" && op.target === target.name,
        "auth",
      )
      const fields = z
        .object({
          title: text.max(160),
          place: text
            .max(175)
            .refine((s) => !/[\p{Cc}\p{Cf}]|https?:|@everyone|@here/iu.test(s))
            .optional(),
          start: z.int(),
          end: z.int(),
          ref: text,
          confirmed: z.literal(true),
          actorVerified: z.literal(true),
        })
        .strict()
        .parse(op.args)
      requireThat(
        fields.start > 0 &&
          fields.end > fields.start &&
          fields.end - fields.start <= 7 * 86400000 &&
          !sensitive(JSON.stringify(fields)),
      )
      return fields
    }
    const find = async (op: Operation, signal: AbortSignal) => {
      const f = parse(op)
      const entries = await this.events(target, f.start, f.end, signal)
      const matching = entries.filter(
        (x) =>
          x.confirmed &&
          x.start === f.start &&
          x.end === f.end &&
          x.title === f.title &&
          (!f.place || f.place === x.place),
      )
      requireThat(matching.length <= 1, "unknown")
      return matching[0]
    }
    return {
      commit: async (
        id: string,
        op: Operation,
        grant: Grant,
        signal: AbortSignal,
        eligible?: () => boolean,
        beforeDispatch?: (signal: AbortSignal) => Promise<void>,
      ) => {
        requireThat(grant.argumentsDigest === operationDigest(op), "auth")
        const f = parse(op)
        const revision = () => store.get<{ revision: number }>("read-epoch", "calendar")?.revision
        const before = revision()
        const cal = await this.calendar(f.start, f.end, signal),
          now = this.clock.now()
        requireThat(cal.complete && f.start > now && now - cal.checked <= 60_000, "unavailable")
        requireThat(
          !cal.events.some(
            (e) => !e.transparent || (e.title === f.title && e.start === f.start && e.end === f.end),
          ),
          "conflict",
        )
        requireThat(
          eligible?.() !== false &&
            !signal.aborted &&
            !grant.revokedAt &&
            (!grant.expiresAt || Date.parse(grant.expiresAt) > now),
          "expired",
        )
        const slot = calendarSlot(target, f)
        const dispatch = () =>
          store.tx(() => {
            const at = this.clock.now()
            requireThat(revision() === before, "conflict")
            requireThat(
              eligible?.() !== false &&
                !grant.revokedAt &&
                (!grant.expiresAt || Date.parse(grant.expiresAt) > at) &&
                f.start > at &&
                at >= cal.checked &&
                at - cal.checked <= 60_000,
              "expired",
            )
            requireThat(store.add("calendar-slot", slot, id, { due: f.end + 86400000 }), "unknown")
            expireCalendar(store)
            requireThat(store.add("calendar-submit", id, { at }, { due: f.end + 86400000 }), "unknown")
            return true
          })
        const response = await this.execute(
          "GOOGLECALENDAR_CREATE_EVENT",
          target.account,
          {
            calendar_id: target.calendar,
            summary: f.title,
            location: f.place,
            start_datetime: iso(f.start),
            end_datetime: iso(f.end),
            timezone: target.zone,
            visibility: "private",
            send_updates: "none",
            exclude_organizer: true,
            create_meeting_room: false,
          },
          signal,
          dispatch,
          beforeDispatch,
        )
        const eventId = text.parse(response.id)
        expireCalendar(store)
        store.put("calendar-submit", id, { at: this.clock.now(), eventId }, { due: f.end + 86400000 })
      },
      reconcile: async (id, op, signal) => {
        const found = await find(op, signal)
        const submitted = store.get<{ eventId?: string }>("calendar-submit", id)
        if (!submitted) return "absent"
        if (!found) return "unknown"
        if (submitted?.eventId && submitted.eventId !== found.id) return "unknown"
        const version = this.eventVersions.get(found)
        if (version && submitted.eventId === found.id)
          rememberVersion(store, this, target, id, found.id, version)
        const proof: Proof = {
          key: id,
          state: "applied",
          target: target.name,
          at: this.clock.now(),
          ref: found.id,
        }
        return proof
      },
    }
  }
}
const page = z.object({
  items: z.array(loose),
  hasMore: z.boolean(),
  oldestCursor: z.string().nullish(),
  newestCursor: z.string().nullish(),
})
export class Beeper {
  api: Http
  chats: Map<string, Set<string>>
  constructor(api: Http, bindings: Record<string, string[]>) {
    this.api = api
    this.chats = new Map(Object.entries(bindings).map(([k, v]) => [k, new Set(v)]))
  }
  async history(
    person: string,
    chat: string,
    since: number,
    signal: AbortSignal,
    only?:
      { account: string; peer: string; until?: number } | { account: string; group: true; until: number },
  ) {
    requireThat(this.chats.get(person)?.has(chat) && chat.length && ![".", ".."].includes(chat), "auth")
    const seen = new Set<string>(),
      versions = new Map<string, string>(),
      results = new Map<string, { id: string; at: number; text: string; actor: string }>()
    let cursor = "",
      account = only?.account
    const group = !only || "group" in only
    const senders = new Map<string, boolean>()
    for (let i = 0; i < 25; i++) {
      const query = cursor ? "?" + new URLSearchParams({ cursor, direction: "before" }) : ""
      const r = await this.api.json(
        "v1/chats/" + encodeURIComponent(chat) + "/messages" + query,
        { signal },
        page,
      )
      let oldest = Infinity
      for (const item of r.items) {
        const id = text.parse(item.id),
          at = Date.parse(text.parse(item.timestamp))
        requireThat(Number.isFinite(at), "partial")
        oldest = Math.min(oldest, at)
        if (group) {
          requireThat(
            item.chatID === chat &&
              typeof item.isSender === "boolean" &&
              typeof item.accountID === "string" &&
              item.accountID.length &&
              typeof item.senderID === "string" &&
              item.senderID.length,
            "partial",
          )
          account ??= item.accountID
          requireThat(
            item.accountID === account &&
              (!senders.has(item.senderID) || senders.get(item.senderID) === item.isSender) &&
              (item.isSender || item.senderID !== "owner") &&
              at <= (only?.until ?? Infinity),
            "partial",
          )
          senders.set(item.senderID, item.isSender)
        }
        if (at > (only?.until ?? Infinity)) continue
        // The API can overlap pages. A changed author, deletion or edit
        // for one message cannot be resolved by page order.
        const stamp = key(
          at,
          item.accountID,
          item.chatID,
          item.senderID,
          item.isSender,
          item.type,
          item.editedTimestamp,
          item.sendStatus,
          !!item.isHidden,
          !!item.isDeleted,
          item.text,
        )
        requireThat(!versions.has(id) || versions.get(id) === stamp, "partial")
        versions.set(id, stamp)
        if (
          group &&
          (item.type !== "TEXT" ||
            (item.isSender &&
              item.sendStatus &&
              (item.sendStatus as { status?: unknown }).status !== "SUCCESS"))
        )
          continue
        if (
          at < since ||
          item.isHidden ||
          item.isDeleted ||
          typeof item.text !== "string" ||
          sensitive(item.text)
        )
          continue
        if (
          only &&
          "peer" in only &&
          (item.accountID !== only.account ||
            item.chatID !== chat ||
            item.senderID !== only.peer ||
            item.isSender !== false ||
            item.type !== "TEXT" ||
            item.text.length > 1800)
        )
          continue
        const actor = item.isSender === true ? "owner" : text.parse(item.senderID)
        results.set(id, { id, at, text: item.text.slice(0, 1800), actor })
      }
      if (!r.hasMore || oldest < since) return [...results.values()].sort((a, b) => b.at - a.at)
      requireThat(r.oldestCursor && !seen.has(r.oldestCursor), "partial")
      seen.add(r.oldestCursor)
      cursor = r.oldestCursor
    }
    throw Error("Incomplete chat pagination")
  }
}
