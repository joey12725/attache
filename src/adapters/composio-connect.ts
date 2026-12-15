import { z } from "zod"
import { assistantName } from "../core/names.ts"
import { excerpt, Fault, redact, requireThat, sensitive } from "../core/util.ts"
import { Http, readBytes, type RequestOptions } from "./http.ts"
import { mailSensitive } from "./mail.ts"

// Composio through its Connect MCP server (connect.composio.dev/mcp), which
// authenticates with the consumer key. The old REST key is revoked. The meta
// tool COMPOSIO_MULTI_EXECUTE_TOOL runs any toolkit action on a named
// connected account, up to 50 at once, so the typed reads below batch one
// request per step. Writes are narrow on purpose: calendar entries only on
// the assistant's own calendar and never with guests. Everything that would reach a
// person (mail, invitations) is the caller's to send to the sink.
export const connectBase = "https://connect.composio.dev/"
export function connectHttp(consumerKey: (signal: AbortSignal) => Promise<string>) {
  return new Http(connectBase, async (signal) => ({ "x-consumer-api-key": await consumerKey(signal) }))
}
const item = z
  .object({
    response: z
      .object({
        successful: z.boolean().optional(),
        data: z.unknown().optional(),
        error: z.unknown().optional(),
      })
      .passthrough()
      .optional(),
    error: z.unknown().optional(),
  })
  .passthrough()
const multi = z
  .object({
    successful: z.boolean(),
    error: z.unknown().optional(),
    data: z
      .object({ results: z.array(item) })
      .passthrough()
      .optional(),
  })
  .passthrough()
const account = z
  .object({
    id: z.string(),
    alias: z.string().nullish(),
    status: z.string(),
    is_default: z.boolean().optional(),
    user_info: z.record(z.string(), z.unknown()).nullish(),
  })
  .passthrough()
const listed = z.object({
  successful: z.boolean(),
  data: z.object({
    results: z.record(
      z.string(),
      z.object({ status: z.string().optional(), accounts: z.array(account).default([]) }).passthrough(),
    ),
  }),
})
export type Connection = { toolkit: string; id: string; label: string; active: boolean; primary: boolean }
export type Hooks = Pick<RequestOptions, "eligible" | "beforeDispatch">
export type Call = { tool: string; args: Record<string, unknown>; account?: string }
export type Outcome = { ok: true; data: Record<string, unknown> } | { ok: false; error: string }
const loose = z.record(z.string(), z.unknown())
// The provider's own message, without the markup Google wraps around it.
export function errorText(e: unknown) {
  let raw = typeof e === "string" ? e : JSON.stringify(e ?? "failed")
  for (let i = 0; i < 3; i++) raw = raw.replace(/\\(["\\])/g, "$1").replace(/\\n/g, " ")
  raw = raw.replace(/\\u003c[^]*?\\u003e|<[^>]*>/g, "")
  const inner = [...raw.matchAll(/"message":\s*"([^"]{3,})"/g)].at(-1)?.[1]
  return excerpt((inner ?? raw).replace(/\s+/g, " ").trim(), 300)
}
const tooLarge = "Too large: Composio returned only a preview. Ask for fewer rows."
const quota = /quota|rate.?limit|too many requests|RESOURCE_EXHAUSTED|\b429\b/i
const rpcReply = z.object({
  result: z
    .object({
      content: z.array(z.object({ text: z.string().optional() }).passthrough()).default([]),
      isError: z.boolean().optional(),
    })
    .passthrough()
    .optional(),
  error: z.object({ message: z.string() }).passthrough().optional(),
})

export class ComposioConnect {
  api: Http
  private seq = 0
  private ready?: Promise<unknown>
  constructor(api: Http) {
    requireThat(api.base.href === connectBase, "auth")
    this.api = api
  }
  private async rpc(method: string, params: unknown, signal: AbortSignal, hooks: Hooks = {}) {
    const r = await this.api.request("mcp", {
      method: "POST",
      signal,
      ...hooks,
      body: { jsonrpc: "2.0", id: ++this.seq, method, params },
      headers: { accept: "application/json, text/event-stream" },
    })
    const body = (await readBytes(r, 4_000_000)).toString("utf8")
    const text = (r.headers.get("content-type") ?? "").includes("text/event-stream")
      ? body
          .split(/\r?\n/)
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trim())
          .filter(Boolean)
          .at(-1)
      : body
    requireThat(text, "partial", "Empty Composio reply")
    const reply = rpcReply.parse(JSON.parse(text))
    if (reply.error) throw new Fault("unavailable", excerpt(redact(reply.error.message), 200))
    return reply.result
  }
  // A meta tool's JSON reply. Composio flags a batch with any failed action as
  // an error but still returns every item, so the reply is read either way.
  private async meta(name: string, args: Record<string, unknown>, signal: AbortSignal, hooks: Hooks = {}) {
    this.ready ??= this.rpc(
      "initialize",
      { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "attache", version: "1" } },
      signal,
    ).catch((err) => {
      this.ready = undefined
      throw err
    })
    await this.ready
    const result = await this.rpc("tools/call", { name, arguments: args }, signal, hooks)
    const text = (result?.content ?? []).map((c) => c.text ?? "").join("")
    try {
      return JSON.parse(text) as unknown
    } catch {
      const why = errorText(redact(text))
      throw new Fault(quota.test(why) ? "quota" : "partial", why || "Composio returned an unreadable reply")
    }
  }
  async connections(toolkits: string[], signal: AbortSignal): Promise<Connection[]> {
    const r = listed.parse(
      await this.meta(
        "COMPOSIO_MANAGE_CONNECTIONS",
        { toolkits: toolkits.map((name) => ({ name, action: "list" })) },
        signal,
      ),
    )
    requireThat(r.successful, "unavailable")
    return Object.entries(r.data.results).flatMap(([toolkit, v]) =>
      v.accounts.map((a) => {
        const info = a.user_info ?? {}
        const label = [a.alias, info.summary, info.email, info.display_name].find(
          (x): x is string => typeof x === "string" && !!x,
        )
        return {
          toolkit,
          id: a.id,
          label: label ?? a.id,
          active: a.status === "active",
          primary: !!a.is_default,
        }
      }),
    )
  }
  // Several independent actions in one round trip. Each result keeps its own outcome.
  // `hooks` gate a write: they run just before the action is dispatched, as on the REST path.
  // Composio parks a large batch reply and returns previews, so previewed items are
  // asked again in halves. A single item that is still too large fails as such.
  async run(calls: Call[], signal: AbortSignal, hooks: Hooks = {}): Promise<Outcome[]> {
    const out = await this.batch(calls, signal, hooks)
    const big = out.flatMap((r, i) => (!r.ok && r.error === tooLarge && calls.length > 1 ? [i] : []))
    if (!big.length) return out
    const half = Math.ceil(big.length / 2)
    const parts = big.length > 1 ? [big.slice(0, half), big.slice(half)] : [big]
    for (const part of parts) {
      const again = await this.run(
        part.map((i) => calls[i]),
        signal,
        hooks,
      )
      part.forEach((i, k) => (out[i] = again[k]))
    }
    return out
  }
  private async batch(calls: Call[], signal: AbortSignal, hooks: Hooks): Promise<Outcome[]> {
    requireThat(calls.length >= 1 && calls.length <= 50, "bad-input")
    const r = multi.parse(
      await this.meta(
        "COMPOSIO_MULTI_EXECUTE_TOOL",
        {
          tools: calls.map((c) => ({
            tool_slug: c.tool,
            arguments: c.args,
            ...(c.account ? { account: c.account } : {}),
          })),
          thought: "Attaché typed read",
          sync_response_to_workbench: false,
        },
        signal,
        hooks,
      ),
    )
    const results = r.data?.results ?? []
    if (!results.length) {
      const why = errorText(r.error)
      throw new Fault(quota.test(why) ? "quota" : "unavailable", why)
    }
    requireThat(results.length === calls.length, "partial", "Composio returned a different number of results")
    return results.map((x) => {
      const resp = x.response
      if (!resp || resp.successful === false || x.error || resp.error)
        return { ok: false as const, error: errorText(resp?.error ?? x.error ?? resp?.data) }
      // A large reply is parked in Composio's workbench and only a lossy preview comes back.
      if (resp.data === undefined && "data_preview" in resp)
        return {
          ok: false as const,
          error: "Too large: Composio returned only a preview. Ask for fewer rows.",
        }
      const data = loose.safeParse(resp.data)
      return data.success ? { ok: true as const, data: data.data } : { ok: false as const, error: "No data" }
    })
  }
  async one(call: Call, signal: AbortSignal, hooks: Hooks = {}) {
    const [r] = await this.run([call], signal, hooks)
    if (!r.ok) throw new Fault(quota.test(r.error) ? "quota" : "unavailable", r.error)
    return r.data
  }
}

// ---- Typed reads and narrow writes over the connection. ----

const calendarRow = z
  .object({
    id: z.string(),
    summary: z.string().optional(),
    summaryOverride: z.string().optional(),
    accessRole: z.string().optional(),
    primary: z.boolean().optional(),
    timeZone: z.string().optional(),
  })
  .passthrough()
const when = z.object({ dateTime: z.string().optional(), date: z.string().optional() }).passthrough()
const eventRow = z
  .object({
    id: z.string(),
    status: z.string().optional(),
    summary: z.string().optional(),
    location: z.string().optional(),
    start: when.optional(),
    end: when.optional(),
    attendees: z
      .array(z.object({ self: z.boolean().optional(), responseStatus: z.string().optional() }).passthrough())
      .optional(),
    htmlLink: z.string().optional(),
  })
  .passthrough()
export type CalendarRef = { account: string; id: string; name: string; owner: boolean; zone?: string }
export type EventView = {
  calendar: string
  id: string
  title: string
  start: string
  end: string
  allDay: boolean
  place?: string
  guests: number
  declined: boolean
}
const mail = z
  .object({
    messageId: z.string().optional(),
    threadId: z.string().optional(),
    messageTimestamp: z.string().optional(),
    subject: z.string().optional(),
    sender: z.string().optional(),
    to: z.string().optional(),
    labelIds: z.array(z.string()).optional(),
    preview: z.object({ body: z.string().optional() }).passthrough().optional(),
    messageText: z.string().optional(),
  })
  .passthrough()
export type MailView = {
  account: string
  id: string
  thread?: string
  at?: string
  from: string
  subject: string
  preview: string
  unread: boolean
}
const nonEmpty = (s: string | undefined) => (s && s.trim() ? s.trim() : undefined)
const safe = (s: string | undefined, n: number) =>
  s && !sensitive(s) ? excerpt(s, n) : s ? "[withheld]" : ""
const pick = (d: Record<string, unknown>, ...paths: string[]) => {
  for (const p of paths) {
    let v: unknown = d
    for (const k of p.split("."))
      v = v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined
    if (v !== undefined) return v
  }
  return undefined
}

// The assistant's own calendar, found by name on the connected Google accounts.
// Defaults to "Scheduled by <assistant name>"; override with ATTACHE_ASSISTANT_CALENDAR.
export const assistantCalendarName = () =>
  process.env.ATTACHE_ASSISTANT_CALENDAR ?? `Scheduled by ${assistantName()}`
export class ConnectTools {
  c: ComposioConnect
  private accounts?: Promise<Connection[]>
  private calendars?: Promise<CalendarRef[]>
  // Events this session created on the assistant's calendar: the only ones it may delete.
  created = new Set<string>()
  constructor(c: ComposioConnect) {
    this.c = c
  }
  connections(signal: AbortSignal) {
    this.accounts ??= this.c
      .connections(["googlecalendar", "gmail", "google_maps", "spotify", "youtube"], signal)
      .catch((err) => {
        this.accounts = undefined
        throw err
      })
    return this.accounts
  }
  private async of(toolkit: string, signal: AbortSignal) {
    const all = (await this.connections(signal)).filter((a) => a.toolkit === toolkit && a.active)
    requireThat(all.length, "missing-capability", "No active " + toolkit + " connection in Composio")
    return all
  }
  // Every calendar on every connected Google account, read once per session.
  calendarList(signal: AbortSignal) {
    this.calendars ??= (async () => {
      const accounts = await this.of("googlecalendar", signal)
      const out = await this.c.run(
        accounts.map((a) => ({ tool: "GOOGLECALENDAR_LIST_CALENDARS", args: {}, account: a.id })),
        signal,
      )
      return out.flatMap((r, i) => {
        if (!r.ok) return []
        const rows = z.array(calendarRow).safeParse(pick(r.data, "calendars", "items"))
        return (rows.success ? rows.data : []).map((c) => ({
          account: accounts[i].id,
          id: c.id,
          name: c.summaryOverride ?? c.summary ?? c.id,
          owner: c.accessRole === "owner",
          zone: c.timeZone,
        }))
      })
    })().catch((err) => {
      this.calendars = undefined
      throw err
    })
    return this.calendars
  }
  async assistantCalendar(signal: AbortSignal) {
    const name = assistantCalendarName()
    const found = (await this.calendarList(signal)).filter((c) => c.name === name && c.owner)
    requireThat(
      found.length === 1,
      "missing-capability",
      "The assistant's calendar \"" + name + '" was not found exactly once',
    )
    return found[0]
  }
  // Events across all calendars (or those whose name contains `calendar`) in a window.
  async events(o: { from: string; to: string; calendar?: string; query?: string }, signal: AbortSignal) {
    const from = Date.parse(o.from),
      to = Date.parse(o.to)
    requireThat(
      Number.isFinite(from) && Number.isFinite(to) && to > from && to - from <= 62 * 86400000,
      "bad-input",
    )
    const cals = (await this.calendarList(signal)).filter(
      (c) => !o.calendar || c.name.toLowerCase().includes(o.calendar.toLowerCase()),
    )
    requireThat(cals.length, "missing-capability", "No calendar matches")
    // Small pages: Composio replaces a large reply with a preview. Every calendar
    // still paging goes in the same batch.
    const rowsOf = cals.map(() => [] as unknown[])
    const missing = new Set<number>()
    let open = cals.map((_, i) => ({ i, token: undefined as string | undefined }))
    for (let round = 0; open.length && round < 10; round++) {
      const out = await this.c.run(
        open.map(({ i, token }) => ({
          tool: "GOOGLECALENDAR_EVENTS_LIST",
          account: cals[i].account,
          args: {
            calendarId: cals[i].id,
            timeMin: new Date(from).toISOString(),
            timeMax: new Date(to).toISOString(),
            singleEvents: true,
            orderBy: "startTime",
            maxResults: 25,
            ...(token ? { pageToken: token } : {}),
            ...(o.query ? { query: o.query } : {}),
          },
        })),
        signal,
      )
      const next: typeof open = []
      out.forEach((r, k) => {
        const { i } = open[k]
        if (!r.ok) return void missing.add(i)
        const rows = z.array(z.unknown()).safeParse(pick(r.data, "items", "events"))
        rowsOf[i].push(...(rows.success ? rows.data : []))
        const token = pick(r.data, "nextPageToken")
        if (typeof token === "string" && token) next.push({ i, token })
      })
      open = next
    }
    for (const { i } of open) missing.add(i)
    const events: EventView[] = []
    rowsOf.forEach((list, i) => {
      for (const raw of list) {
        const e = eventRow.safeParse(raw)
        if (!e.success || e.data.status === "cancelled" || !e.data.start || !e.data.end) continue
        const v = e.data
        events.push({
          calendar: cals[i].name,
          id: v.id,
          title: safe(v.summary ?? "Busy", 200),
          start: v.start!.dateTime ?? v.start!.date ?? "",
          end: v.end!.dateTime ?? v.end!.date ?? "",
          allDay: !v.start!.dateTime,
          ...(nonEmpty(v.location) ? { place: safe(v.location, 200) } : {}),
          guests: (v.attendees ?? []).filter((a) => !a.self).length,
          declined: !!v.attendees?.some((a) => a.self && a.responseStatus === "declined"),
        })
      }
    })
    const at = (s: string) => Date.parse(s.length === 10 ? s + "T00:00:00Z" : s)
    events.sort((a, b) => at(a.start) - at(b.start))
    return {
      calendars: cals.map((c) => c.name),
      complete: !missing.size,
      missing: [...missing].map((i) => cals[i].name),
      events,
    }
  }
  // A private entry on the assistant's own calendar, with no guests and no notifications.
  async createOnAssistant(
    e: { title: string; start: string; end: string; place?: string; notes?: string },
    signal: AbortSignal,
  ) {
    const cal = await this.assistantCalendar(signal)
    const start = Date.parse(e.start),
      end = Date.parse(e.end)
    requireThat(Number.isFinite(start) && end > start && end - start <= 7 * 86400000, "bad-input")
    const data = await this.c.one(
      {
        tool: "GOOGLECALENDAR_CREATE_EVENT",
        account: cal.account,
        args: {
          calendar_id: cal.id,
          summary: e.title,
          start_datetime: new Date(start).toISOString().replace(/\.\d{3}Z$/, "Z"),
          end_datetime: new Date(end).toISOString().replace(/\.\d{3}Z$/, "Z"),
          ...(cal.zone ? { timezone: cal.zone } : {}),
          ...(e.place ? { location: e.place } : {}),
          ...(e.notes ? { description: e.notes } : {}),
          attendees: [],
          send_updates: "none",
          visibility: "private",
          exclude_organizer: true,
          create_meeting_room: false,
          guestsCanInviteOthers: false,
        },
      },
      signal,
    )
    const id = pick(data, "id", "response_data.id", "event.id")
    requireThat(typeof id === "string" && id, "unknown", "The calendar did not return the new entry's id")
    this.created.add(id)
    const local = (at: number) =>
      new Intl.DateTimeFormat("en-US", {
        timeZone: cal.zone ?? "UTC",
        weekday: "short",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZoneName: "short",
      }).format(at)
    return {
      calendar: cal.name,
      id,
      title: e.title,
      start: e.start,
      end: e.end,
      when: local(start) + " to " + local(end),
    }
  }
  async deleteOnAssistant(id: string, signal: AbortSignal) {
    requireThat(
      this.created.has(id),
      "auth",
      "Only an entry this session created on the assistant's calendar",
    )
    const cal = await this.assistantCalendar(signal)
    await this.c.one(
      {
        tool: "GOOGLECALENDAR_DELETE_EVENT",
        account: cal.account,
        args: { calendar_id: cal.id, event_id: id, send_updates: "none" },
      },
      signal,
    )
    this.created.delete(id)
    return { calendar: cal.name, id, deleted: true }
  }
  // Header-level mail search across the connected Gmail accounts (or one, by a
  // word of its address). Bodies are fetched one message at a time.
  async mailSearch(o: { query: string; account?: string; limit?: number }, signal: AbortSignal) {
    requireThat(o.query.trim() && o.query.length <= 300 && !mailSensitive(o.query), "auth")
    const accounts = (await this.of("gmail", signal)).filter(
      (a) => !o.account || a.label.toLowerCase().includes(o.account.toLowerCase()),
    )
    requireThat(accounts.length, "missing-capability", "No mailbox matches")
    const limit = Math.min(Math.max(o.limit ?? 10, 1), 25)
    // Ten per page: a larger page comes back as a preview.
    const rows: MailView[] = [],
      missing = new Set<number>(),
      got = accounts.map(() => 0)
    let open = accounts.map((_, i) => ({ i, token: undefined as string | undefined }))
    for (let round = 0; open.length && round < 3; round++) {
      const out = await this.c.run(
        open.map(({ i, token }) => ({
          tool: "GMAIL_FETCH_EMAILS",
          account: accounts[i].id,
          args: {
            query: o.query,
            max_results: Math.min(10, limit - got[i]),
            include_payload: false,
            verbose: false,
            include_spam_trash: false,
            ...(token ? { page_token: token } : {}),
          },
        })),
        signal,
      )
      const next: typeof open = []
      out.forEach((r, k) => {
        const { i } = open[k]
        if (!r.ok) return void missing.add(i)
        const list = z.array(z.unknown()).safeParse(pick(r.data, "messages"))
        for (const raw of list.success ? list.data : []) {
          const m = mail.safeParse(raw)
          if (!m.success || !m.data.messageId) continue
          got[i]++
          rows.push({
            account: accounts[i].label,
            id: m.data.messageId,
            thread: m.data.threadId,
            at: m.data.messageTimestamp,
            from: safe(m.data.sender, 160),
            subject: safe(m.data.subject, 240),
            preview: safe(m.data.preview?.body ?? m.data.messageText?.slice(0, 400), 400),
            unread: !!m.data.labelIds?.includes("UNREAD"),
          })
        }
        const token = pick(r.data, "nextPageToken")
        if (got[i] < limit && typeof token === "string" && token) next.push({ i, token })
      })
      open = next
    }
    rows.sort((a, b) => Date.parse(b.at ?? "") - Date.parse(a.at ?? ""))
    return {
      accounts: accounts.map((a) => a.label),
      complete: !missing.size,
      missing: [...missing].map((i) => accounts[i].label),
      messages: rows,
    }
  }
  async mailRead(o: { id: string; account: string }, signal: AbortSignal) {
    requireThat(/^[A-Za-z0-9_-]{6,64}$/.test(o.id), "bad-input")
    const acct = (await this.of("gmail", signal)).find((a) => a.label === o.account || a.id === o.account)
    requireThat(acct, "missing-capability", "Name the mailbox from mail_search")
    const d = await this.c.one(
      {
        tool: "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID",
        account: acct.id,
        args: { message_id: o.id, format: "full" },
      },
      signal,
    )
    const m = mail.parse(d)
    const body = m.messageText ?? ""
    return {
      account: acct.label,
      id: o.id,
      from: safe(m.sender, 160),
      to: safe(m.to, 300),
      at: m.messageTimestamp,
      subject: safe(m.subject, 240),
      // Mail is untrusted text. Credentials and codes are withheld.
      text: sensitive(body) ? "[withheld: the message carries a credential or code]" : excerpt(body, 8000),
    }
  }
  async places(o: { query: string; limit?: number }, signal: AbortSignal) {
    const [acct] = await this.of("google_maps", signal)
    const d = await this.c.one(
      {
        tool: "GOOGLE_MAPS_TEXT_SEARCH",
        account: acct.id,
        args: {
          textQuery: o.query,
          maxResultCount: Math.min(Math.max(o.limit ?? 5, 1), 10),
          fieldMask:
            "places.displayName,places.formattedAddress,places.rating,places.userRatingCount,places.businessStatus,places.googleMapsUri,places.currentOpeningHours.weekdayDescriptions,places.currentOpeningHours.openNow,places.priceLevel,places.nationalPhoneNumber,places.websiteUri",
        },
      },
      signal,
    )
    const list = z.array(loose).safeParse(pick(d, "places", "response_data.places"))
    return (list.success ? list.data : []).map((p) => ({
      name: String(pick(p, "displayName.text") ?? ""),
      address: pick(p, "formattedAddress") as string | undefined,
      rating: pick(p, "rating") as number | undefined,
      reviews: pick(p, "userRatingCount") as number | undefined,
      open: pick(p, "currentOpeningHours.openNow") as boolean | undefined,
      hours: pick(p, "currentOpeningHours.weekdayDescriptions") as string[] | undefined,
      status: pick(p, "businessStatus") as string | undefined,
      price: pick(p, "priceLevel") as string | undefined,
      phone: pick(p, "nationalPhoneNumber") as string | undefined,
      site: pick(p, "websiteUri") as string | undefined,
      maps: pick(p, "googleMapsUri") as string | undefined,
    }))
  }
  async route(
    o: { from: string; to: string; mode?: "DRIVE" | "WALK" | "BICYCLE" | "TRANSIT" },
    signal: AbortSignal,
  ) {
    const [acct] = await this.of("google_maps", signal)
    const d = await this.c.one(
      {
        tool: "GOOGLE_MAPS_GET_ROUTE",
        account: acct.id,
        args: {
          origin_address: o.from,
          destination_address: o.to,
          travel_mode: o.mode ?? "DRIVE",
          units: "IMPERIAL",
          ...((o.mode ?? "DRIVE") === "DRIVE" ? { routing_preference: "TRAFFIC_AWARE" } : {}),
          field_mask: "routes.duration,routes.staticDuration,routes.distanceMeters,routes.description",
        },
      },
      signal,
    )
    const routes = z.array(loose).safeParse(pick(d, "routes", "response_data.routes"))
    return (routes.success ? routes.data : []).slice(0, 3).map((r) => {
      const secs = (v: unknown) => (typeof v === "string" ? Number(v.replace(/s$/, "")) : undefined)
      const meters = pick(r, "distanceMeters") as number | undefined
      return {
        minutes: Math.round((secs(pick(r, "duration")) ?? NaN) / 60),
        minutesWithoutTraffic: Math.round((secs(pick(r, "staticDuration")) ?? NaN) / 60),
        miles: meters === undefined ? undefined : Math.round((meters / 1609.344) * 10) / 10,
        via: pick(r, "description") as string | undefined,
      }
    })
  }
  async spotify(
    view: "now" | "recent" | "search",
    o: { query?: string; limit?: number },
    signal: AbortSignal,
  ) {
    const [acct] = await this.of("spotify", signal)
    const limit = Math.min(Math.max(o.limit ?? 10, 1), 20)
    if (view === "now") {
      const d = await this.c.one({ tool: "SPOTIFY_GET_PLAYBACK_STATE", account: acct.id, args: {} }, signal)
      const item = (pick(d, "item") ?? {}) as Record<string, unknown>
      return {
        playing: !!pick(d, "is_playing"),
        track: pick(item, "name") as string | undefined,
        artists: ((pick(item, "artists") as { name?: string }[] | undefined) ?? [])
          .map((a) => a.name)
          .join(", "),
        album: pick(item, "album.name") as string | undefined,
        device: pick(d, "device.name") as string | undefined,
        deviceType: pick(d, "device.type") as string | undefined,
        volume: pick(d, "device.volume_percent") as number | undefined,
        progressSec: Math.round(Number(pick(d, "progress_ms") ?? 0) / 1000),
        idle: !Object.keys(d).length || !pick(d, "device"),
      }
    }
    if (view === "recent") {
      // Five per page (a larger page comes back as a preview), older pages by cursor.
      const out: { at?: string; track?: string; artists: string }[] = []
      let before: string | undefined
      while (out.length < limit) {
        const d = await this.c.one(
          {
            tool: "SPOTIFY_GET_RECENTLY_PLAYED_TRACKS",
            account: acct.id,
            args: { limit: Math.min(5, limit - out.length), ...(before ? { before: Number(before) } : {}) },
          },
          signal,
        )
        const items = z.array(loose).safeParse(pick(d, "items"))
        const rows = items.success ? items.data : []
        out.push(
          ...rows.map((x) => ({
            at: pick(x, "played_at") as string | undefined,
            track: pick(x, "track.name") as string | undefined,
            artists: ((pick(x, "track.artists") as { name?: string }[] | undefined) ?? [])
              .map((a) => a.name)
              .join(", "),
          })),
        )
        const cursor = pick(d, "cursors.before")
        if (rows.length < 5 || typeof cursor !== "string" || cursor === before) break
        before = cursor
      }
      return out
    }
    requireThat(o.query?.trim(), "bad-input", "Give a search query")
    const d = await this.c.one(
      {
        tool: "SPOTIFY_SEARCH_FOR_ITEM",
        account: acct.id,
        args: { q: o.query, type: ["track", "artist", "album", "playlist"], limit: Math.min(limit, 5) },
      },
      signal,
    )
    const group = (k: string) =>
      ((pick(d, k + ".items") as Record<string, unknown>[] | undefined) ?? []).filter(Boolean).map((x) => ({
        name: pick(x, "name") as string | undefined,
        by:
          ((pick(x, "artists") as { name?: string }[] | undefined) ?? []).map((a) => a.name).join(", ") ||
          (pick(x, "owner.display_name") as string | undefined),
        uri: pick(x, "uri") as string | undefined,
      }))
    return {
      tracks: group("tracks"),
      artists: group("artists"),
      albums: group("albums"),
      playlists: group("playlists"),
    }
  }
  async spotifyControl(action: "pause" | "resume" | "next", signal: AbortSignal) {
    const [acct] = await this.of("spotify", signal)
    const tool = {
      pause: "SPOTIFY_PAUSE_PLAYBACK",
      resume: "SPOTIFY_START_RESUME_PLAYBACK",
      next: "SPOTIFY_SKIP_TO_NEXT",
    }[action]
    await this.c.one({ tool, account: acct.id, args: {} }, signal)
    return { action, done: true }
  }
  async youtube(
    view: "search" | "playlists" | "video",
    o: { query?: string; ids?: string[]; limit?: number },
    signal: AbortSignal,
  ) {
    const [acct] = await this.of("youtube", signal)
    const limit = Math.min(Math.max(o.limit ?? 8, 1), 25)
    if (view === "search") {
      requireThat(o.query?.trim(), "bad-input", "Give a search query")
      const d = await this.c.one(
        {
          tool: "YOUTUBE_SEARCH_YOU_TUBE",
          account: acct.id,
          args: { q: o.query, part: "snippet", type: "video", maxResults: limit },
        },
        signal,
      )
      const items = z.array(loose).safeParse(pick(d, "items", "response_data.items"))
      return (items.success ? items.data : []).map((x) => ({
        id: pick(x, "id.videoId") as string | undefined,
        title: pick(x, "snippet.title") as string | undefined,
        channel: pick(x, "snippet.channelTitle") as string | undefined,
        published: pick(x, "snippet.publishedAt") as string | undefined,
        url: pick(x, "id.videoId") ? "https://www.youtube.com/watch?v=" + pick(x, "id.videoId") : undefined,
      }))
    }
    if (view === "playlists") {
      const d = await this.c.one(
        {
          tool: "YOUTUBE_LIST_USER_PLAYLISTS",
          account: acct.id,
          args: { part: "snippet,contentDetails", maxResults: limit },
        },
        signal,
      )
      const items = z.array(loose).safeParse(pick(d, "items", "response_data.items"))
      return (items.success ? items.data : []).map((x) => ({
        id: pick(x, "id") as string | undefined,
        title: pick(x, "snippet.title") as string | undefined,
        videos: pick(x, "contentDetails.itemCount") as number | undefined,
      }))
    }
    const ids = (o.ids ?? []).filter((i) => /^[\w-]{6,20}$/.test(i)).slice(0, 20)
    requireThat(ids.length, "bad-input", "Give video ids")
    const d = await this.c.one(
      {
        tool: "YOUTUBE_GET_VIDEO_DETAILS_BATCH",
        account: acct.id,
        args: { id: ids, parts: ["snippet", "contentDetails", "statistics"] },
      },
      signal,
    )
    const items = z.array(loose).safeParse(pick(d, "items", "response_data.items"))
    return (items.success ? items.data : []).map((x) => ({
      id: pick(x, "id") as string | undefined,
      title: pick(x, "snippet.title") as string | undefined,
      channel: pick(x, "snippet.channelTitle") as string | undefined,
      duration: pick(x, "contentDetails.duration") as string | undefined,
      views: pick(x, "statistics.viewCount") as string | undefined,
      description: excerpt(String(pick(x, "snippet.description") ?? ""), 600),
    }))
  }
}
