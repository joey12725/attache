import { z } from "zod"
import { hour, instant, offsetDate, redact, requireThat } from "../../core/util.ts"
import type { ComposioConnect, Outcome } from "./connect.ts"

// Deterministic, read-only collectors for the live morning report. Each one
// returns a Read: what it saw, when, and whether the source was fresh, empty,
// stale or dark. Nothing here writes, sends or marks anything read.

export type State = "fresh" | "empty" | "stale" | "unavailable" | "partial"
export type Read<T> = {
  id: string
  label: string
  state: State
  checked: number
  /** Newest record time the source can vouch for. NaN when unknown. */
  asOf: number
  count: number
  ms: number
  reason?: string
  value?: T
}
export async function timed<T>(
  id: string,
  label: string,
  fn: () => Promise<Omit<Read<T>, "id" | "label" | "ms" | "checked"> & { checked?: number }>,
  now: () => number,
): Promise<Read<T>> {
  const t = performance.now()
  try {
    const r = await fn()
    return { id, label, checked: now(), ...r, ms: Math.round(performance.now() - t) }
  } catch (err) {
    return {
      id,
      label,
      state: "unavailable",
      checked: now(),
      asOf: NaN,
      count: 0,
      ms: Math.round(performance.now() - t),
      reason: redact(err instanceof Error ? err.message : String(err)).slice(0, 200),
    }
  }
}
const clip = (s: unknown, n: number) =>
  redact(String(s ?? ""))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, n)

// ---- Calendar (Composio Connect, every accessible calendar of each account)

export type CalendarEvent = {
  account: string
  calendar: string
  id: string
  title: string
  start: number
  end: number
  allDay: boolean
  location?: string
  attendees: number
  link?: string
}
const eventRow = z
  .object({
    id: z.string(),
    status: z.string().optional(),
    summary: z.string().optional(),
    location: z.string().optional(),
    htmlLink: z.string().optional(),
    attendees: z.array(z.object({ self: z.boolean().optional() }).passthrough()).optional(),
    start: z.object({ dateTime: z.string().optional(), date: z.string().optional() }),
    end: z.object({ dateTime: z.string().optional(), date: z.string().optional() }),
  })
  .passthrough()
export function calendarEvents(
  account: string,
  calendar: string,
  data: Record<string, unknown>,
  zone: string,
): CalendarEvent[] {
  const items = z.array(z.unknown()).parse(data.items ?? data.events ?? [])
  const out: CalendarEvent[] = []
  for (const raw of items) {
    const e = eventRow.safeParse(raw)
    if (!e.success || e.data.status === "cancelled") continue
    const allDay = !e.data.start.dateTime
    const start = allDay ? instant(e.data.start.date!, "00:00", zone) : Date.parse(e.data.start.dateTime!)
    const end = allDay
      ? instant(e.data.end.date ?? offsetDate(e.data.start.date!, 1), "00:00", zone)
      : Date.parse(e.data.end.dateTime ?? e.data.start.dateTime!)
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue
    out.push({
      account,
      calendar,
      id: e.data.id,
      title: clip(e.data.summary || "Busy", 140),
      start,
      end: Math.max(end, start),
      allDay,
      location: e.data.location ? clip(e.data.location, 120) : undefined,
      attendees: (e.data.attendees ?? []).filter((a) => !a.self).length,
      link: e.data.htmlLink,
    })
  }
  return out
}
export async function readCalendar(
  cc: ComposioConnect,
  accounts: string[],
  from: number,
  to: number,
  zone: string,
  signal: AbortSignal,
) {
  const lists = await cc.run(
    accounts.map((account) => ({
      tool: "GOOGLECALENDAR_LIST_CALENDARS",
      account,
      args: { max_results: 100 },
    })),
    signal,
  )
  const calendars: { account: string; id: string; name: string }[] = []
  const failures: string[] = []
  lists.forEach((o, i) => {
    if (!o.ok) return failures.push(accounts[i] + ": " + o.error)
    const rows = z
      .array(z.object({ id: z.string(), summary: z.string().optional() }).passthrough())
      .parse(o.data.calendars ?? o.data.items ?? [])
    // Public holiday calendars add no information about the owner's day.
    for (const c of rows)
      if (!/#holiday@group\.v\.calendar\.google\.com$/.test(c.id))
        calendars.push({ account: accounts[i], id: c.id, name: clip(c.summary ?? "", 60) })
  })
  requireThat(calendars.length, "unavailable", "No calendar could be listed")
  const iso = (ms: number) => new Date(ms).toISOString()
  const reads = await cc.run(
    calendars.map((c) => ({
      tool: "GOOGLECALENDAR_EVENTS_LIST",
      account: c.account,
      args: {
        calendarId: c.id,
        timeMin: iso(from),
        timeMax: iso(to),
        singleEvents: true,
        orderBy: "startTime",
        maxResults: 250,
        fields:
          "items(id,status,summary,start,end,location,attendees(self,responseStatus),htmlLink),nextPageToken",
      },
    })),
    signal,
  )
  const events: CalendarEvent[] = []
  reads.forEach((o: Outcome, i) => {
    const c = calendars[i]
    if (!o.ok) return failures.push(c.name + ": " + o.error)
    if (o.data.nextPageToken) failures.push(c.name + ": more than one page")
    events.push(...calendarEvents(c.account, c.name, o.data, zone))
  })
  events.sort((a, b) => a.start - b.start || a.title.localeCompare(b.title))
  return { events, calendars: calendars.length, failures }
}

// ---- Gmail (Composio Connect, metadata and preview only)

export type Mail = {
  account: string
  id: string
  at: number
  from: string
  subject: string
  preview: string
  labels: string[]
  link?: string
}
const mailRow = z
  .object({
    messageId: z.string(),
    messageTimestamp: z.string(),
    sender: z.string().optional(),
    subject: z.string().optional(),
    labelIds: z.array(z.string()).optional(),
    display_url: z.string().optional(),
    preview: z.object({ body: z.string().optional() }).passthrough().optional(),
  })
  .passthrough()
export function mailRows(account: string, data: Record<string, unknown>): Mail[] {
  return z
    .array(z.unknown())
    .parse(data.messages ?? [])
    .flatMap((raw) => {
      const m = mailRow.safeParse(raw)
      if (!m.success) return []
      const at = Date.parse(m.data.messageTimestamp)
      if (!Number.isFinite(at)) return []
      return [
        {
          account,
          id: m.data.messageId,
          at,
          from: clip(m.data.sender, 120),
          subject: clip(m.data.subject, 200),
          preview: clip(m.data.preview?.body, 400),
          labels: m.data.labelIds ?? [],
          link: m.data.display_url,
        },
      ]
    })
}
// Composio returns a lossy preview for large results, so mail is read in
// small pages, every account in parallel, until each account runs out.
export async function readMail(
  cc: ComposioConnect,
  accounts: string[],
  days: number,
  signal: AbortSignal,
  pageSize = 15,
  maxPages = 6,
) {
  const mail: Mail[] = [],
    failures: string[] = []
  // Inbox mail people or services sent the owner. Promotions and social blasts are not loose ends.
  const query = `in:inbox newer_than:${days}d -category:promotions -category:social -category:forums`
  let open = accounts.map((account) => ({ account, token: undefined as string | undefined }))
  for (let page = 0; page < maxPages && open.length; page++) {
    const outcomes = await cc.run(
      open.map(({ account, token }) => ({
        tool: "GMAIL_FETCH_EMAILS",
        account,
        args: {
          query,
          max_results: pageSize,
          verbose: false,
          include_payload: false,
          ...(token ? { page_token: token } : {}),
        },
      })),
      signal,
    )
    const next: typeof open = []
    outcomes.forEach((o, i) => {
      const { account } = open[i]
      if (!o.ok) return failures.push(account + ": " + o.error)
      mail.push(...mailRows(account, o.data))
      const token = typeof o.data.nextPageToken === "string" ? o.data.nextPageToken : undefined
      if (token && page + 1 < maxPages) next.push({ account, token })
      else if (token) failures.push(account + ": more than " + maxPages * pageSize + " messages")
    })
    open = next
  }
  requireThat(failures.length < accounts.length || mail.length, "unavailable", failures.join("; "))
  mail.sort((a, b) => b.at - a.at)
  return { mail, failures }
}

// ---- Weather (OpenWeatherMap 5-day forecast)

export type Weather = {
  date: string
  high: number
  low: number
  conditions: string[]
  rainChance: number
  windMax: number
  morning?: number
  now?: number
  city: string
}
const forecast = z.object({
  city: z.object({ name: z.string(), timezone: z.number() }).passthrough(),
  list: z.array(
    z
      .object({
        dt: z.number(),
        main: z.object({ temp: z.number(), temp_min: z.number(), temp_max: z.number() }).passthrough(),
        weather: z.array(z.object({ description: z.string() }).passthrough()),
        pop: z.number().optional(),
        wind: z.object({ speed: z.number() }).passthrough().optional(),
      })
      .passthrough(),
  ),
})
export function summarizeForecast(raw: unknown, date: string, zone: string, city: string): Weather {
  const f = forecast.parse(raw)
  const start = instant(date, "00:00", zone),
    end = instant(offsetDate(date, 1), "00:00", zone)
  const slots = f.list.filter((x) => x.dt * 1000 >= start && x.dt * 1000 < end)
  requireThat(slots.length >= 4, "partial", "Forecast does not cover the day")
  const temps = slots.flatMap((s) => [s.main.temp_min, s.main.temp_max, s.main.temp])
  const counts = new Map<string, number>()
  for (const s of slots)
    for (const w of s.weather) counts.set(w.description, (counts.get(w.description) ?? 0) + 1)
  const morning = slots.find((s) => {
    const h = new Date(s.dt * 1000).toLocaleString("en-US", {
      timeZone: zone,
      hour: "numeric",
      hour12: false,
    })
    return Number(h) >= 6 && Number(h) <= 9
  })
  return {
    date,
    city,
    high: Math.round(Math.max(...temps)),
    low: Math.round(Math.min(...temps)),
    conditions: [...counts].sort((a, b) => b[1] - a[1]).map(([d]) => d),
    rainChance: Math.round(Math.max(0, ...slots.map((s) => s.pop ?? 0)) * 100),
    windMax: Math.round(Math.max(0, ...slots.map((s) => s.wind?.speed ?? 0))),
    morning: morning ? Math.round(morning.main.temp) : undefined,
  }
}

// ---- News (the canonical newsletter feed, last N hours)

export type NewsEntry = {
  id: string
  title: string
  at: number
  text: string
  links: { n: number; url: string; label: string }[]
}
const entity = (s: string) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, "&")
// Newsletter links are tracking redirects. Keep the embedded destination when
// there is one, and drop sponsor, unsubscribe and account chrome.
export function destination(href: string): string | undefined {
  let url = href.trim()
  const embedded = /\/(https?(?::|%3A)(?:\/|%2F){2}[^\s"'<>]+)/i.exec(url)
  if (embedded) {
    url = decodeURIComponent(embedded[1])
    url = url.replace(/\/\d+\/[0-9a-f-]{20,}.*$/i, "")
  }
  try {
    const u = new URL(url)
    if (u.protocol !== "https:") return
    if (
      /unsubscribe|manage|preferences|advertis|sponsor|referral|signup|subscribe|login|mailto|privacy/i.test(
        u.href,
      )
    )
      return
    for (const p of [...u.searchParams.keys()]) if (/^utm_|^ref$|^mc_|^ck_/i.test(p)) u.searchParams.delete(p)
    return u.toString()
  } catch {
    return
  }
}
export function parseFeed(xml: string, since: number, maxChars = 7000): NewsEntry[] {
  const entries: NewsEntry[] = []
  for (const m of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const body = m[1]
    const at = Date.parse(/<updated>([^<]+)</.exec(body)?.[1] ?? "")
    if (!Number.isFinite(at) || at < since) continue
    const title = entity(/<title[^>]*>([\s\S]*?)<\/title>/.exec(body)?.[1] ?? "").trim()
    const id = /<id>([^<]+)</.exec(body)?.[1] ?? title
    const html = entity(/<content[^>]*>([\s\S]*?)<\/content>/.exec(body)?.[1] ?? "")
    const links: NewsEntry["links"] = []
    const seen = new Set<string>()
    const text = entity(
      html
        .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, " ")
        .replace(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href: string, inner: string) => {
          const label = inner
            .replace(/<[^>]+>/g, " ")
            .replace(/\s+/g, " ")
            .trim()
          const url = destination(entity(href))
          if (!url || !label || label.length < 4 || seen.has(url)) return " " + label + " "
          seen.add(url)
          links.push({ n: links.length + 1, url, label: clip(label, 120) })
          return " " + label + " [L" + links.length + "] "
        })
        .replace(/<br\s*\/?>|<\/(p|div|tr|h\d|li)>/gi, "\n")
        .replace(/<[^>]+>/g, " "),
    )
      .replace(/[ \t ]+/g, " ")
      .replace(/\n\s*\n+/g, "\n")
      .trim()
    entries.push({
      id,
      title: clip(title, 200),
      at,
      text: redact(text).slice(0, maxChars),
      links: links.slice(0, 60),
    })
  }
  return entries.sort((a, b) => b.at - a.at)
}

// ---- Wave recordings with transcripts

export type WaveSession = {
  id: string
  at: number
  title: string
  seconds: number
  summary?: string
  transcript: string
}
const waveList = z.object({
  sessions: z.array(
    z
      .object({
        id: z.string(),
        title: z.string().nullish(),
        timestamp: z.string(),
        duration_seconds: z.number().nullish(),
      })
      .passthrough(),
  ),
})
export async function readWave(
  get: (path: string, signal: AbortSignal) => Promise<unknown>,
  from: number,
  through: number,
  signal: AbortSignal,
) {
  const list = waveList.parse(await get("v1/sessions?limit=50", signal))
  const recent = list.sessions.filter((s) => {
    const at = Date.parse(s.timestamp)
    return at > from && at <= through
  })
  const newest = Math.max(...list.sessions.map((s) => Date.parse(s.timestamp)).filter(Number.isFinite))
  const sessions: WaveSession[] = []
  for (const s of recent.slice(0, 12)) {
    const detail = z
      .object({ summary: z.string().nullish() })
      .passthrough()
      .parse(await get("v1/sessions/" + encodeURIComponent(s.id), signal))
    const t = z
      .object({ transcript: z.unknown() })
      .passthrough()
      .parse(await get("v1/sessions/" + encodeURIComponent(s.id) + "/transcript", signal))
    // Plain strings and structured utterances both occur.
    const transcript =
      typeof t.transcript === "string"
        ? t.transcript
        : Array.isArray(t.transcript)
          ? t.transcript
              .map((u) => {
                const r = u as { speaker?: string; text?: string }
                return (r.speaker ? r.speaker + ": " : "") + (r.text ?? "")
              })
              .join("\n")
          : ""
    sessions.push({
      id: s.id,
      at: Date.parse(s.timestamp),
      title: clip(s.title ?? "Untitled", 120),
      seconds: s.duration_seconds ?? 0,
      summary: detail.summary ? clip(detail.summary, 1200) : undefined,
      transcript: redact(transcript).slice(0, 12000),
    })
  }
  return { sessions, newest }
}

// ---- Direct and small-group chats, from an optional injected source

export type ChatThread = {
  thread: number
  channel: string
  title: string
  people: number
  last: number
  lastFromOwner: boolean
  messages: { owner: boolean; at: number; text: string }[]
}
// A deployment supplies its own chat reader (a memory store, a bridge, an
// export). It returns direct and small-group threads with activity in the
// window, newest first; the owner's own thread with the assistant is skipped
// by title.
export type ChatSource = {
  chats(from: number, through: number, signal: AbortSignal): Promise<ChatThread[]>
}
export async function readChats(
  source: ChatSource | undefined,
  from: number,
  through: number,
  signal: AbortSignal,
  skipTitles: string[] = [],
) {
  requireThat(Number.isFinite(from) && from < through, "bad-input")
  requireThat(source, "partial", "no chat source")
  const skip = new Set(skipTitles.map((x) => x.toLowerCase()))
  return (await source.chats(from, through, signal)).flatMap((t): ChatThread[] => {
    if (skip.has(String(t.title ?? "").toLowerCase())) return []
    if (!Number.isFinite(t.last) || t.last <= from || t.last > through) return []
    const messages = t.messages
      .filter((m) => typeof m.text === "string" && m.text.trim())
      .slice(-8)
      .map((m) => ({ owner: m.owner === true, at: m.at, text: clip(m.text, 400) }))
    if (!messages.length || t.people < 1 || t.people > 6) return []
    return [
      {
        thread: t.thread,
        channel: String(t.channel).replace(/^chat\./, ""),
        title: clip(t.title ?? "", 80),
        people: t.people,
        last: t.last,
        lastFromOwner: messages.at(-1)!.owner,
        messages,
      },
    ]
  })
}

// ---- Plane (the assistant's key, reads only)

export type PlaneItem = {
  project: string
  code: string
  name: string
  state: string
  group: string
  updated: number
  completed?: number
  target?: string
  url: string
  deliverables: string[]
  /** Plain text from the task description, for finished work only. */
  summary?: string
}
const planeList = <T extends z.ZodTypeAny>(row: T) =>
  z.union([
    z
      .object({ results: z.array(row) })
      .passthrough()
      .transform((x) => x.results),
    z.array(row),
  ])
const issueRow = z
  .object({
    id: z.string(),
    name: z.string(),
    sequence_id: z.number(),
    state: z.string().nullish(),
    updated_at: z.string(),
    completed_at: z.string().nullish(),
    target_date: z.string().nullish(),
    description_html: z.string().nullish(),
  })
  .passthrough()
export const deliverableLinks = (html: string) =>
  [
    ...new Set([...html.matchAll(/https:\/\/[^\s"'<>)]+/g)].map((m) => entity(m[0]).replace(/[.,;]+$/, ""))),
  ].filter((u) => /\.here\.now\b|docs\.google\.com|github\.com|\.pdf$/i.test(u))
export async function readPlane(
  get: (path: string, signal: AbortSignal) => Promise<unknown>,
  web: string,
  workspace: string,
  since: number,
  signal: AbortSignal,
) {
  const projects = planeList(
    z.object({ id: z.string(), identifier: z.string(), name: z.string() }).passthrough(),
  ).parse(await get(`workspaces/${workspace}/projects/`, signal))
  const items: PlaneItem[] = []
  const failures: string[] = []
  for (const p of projects) {
    // The assistant's key is not a member of every project. Those stay named as unread.
    const states = await get(`workspaces/${workspace}/projects/${p.id}/states/`, signal)
      .then((x) =>
        planeList(z.object({ id: z.string(), name: z.string(), group: z.string() }).passthrough()).parse(x),
      )
      .catch((err) => {
        failures.push(p.identifier + ": " + (err instanceof Error ? err.message : String(err)))
        return undefined
      })
    if (!states) continue
    const byId = new Map(states.map((s) => [s.id, s]))
    const issues = planeList(issueRow).parse(
      await get(`workspaces/${workspace}/projects/${p.id}/issues/?per_page=100&order_by=-updated_at`, signal),
    )
    for (const i of issues) {
      const state = byId.get(i.state ?? "")
      const updated = Date.parse(i.updated_at)
      const completed = i.completed_at ? Date.parse(i.completed_at) : undefined
      const open = state && !["completed", "cancelled"].includes(state.group)
      const recentDone = state?.group === "completed" && completed !== undefined && completed > since
      if (!recentDone && !(open && (updated > since || i.target_date))) continue
      let deliverables = deliverableLinks(i.description_html ?? "")
      // Finished work: the result and its links usually live in the assistant's closing comment.
      let comments: string[] = []
      if (recentDone) {
        comments = planeList(z.object({ comment_html: z.string().nullish() }).passthrough())
          .parse(await get(`workspaces/${workspace}/projects/${p.id}/issues/${i.id}/comments/`, signal))
          .map((c) => c.comment_html ?? "")
        if (!deliverables.length) deliverables = deliverableLinks(comments.join(" "))
      }
      items.push({
        project: p.identifier,
        code: p.identifier + "-" + i.sequence_id,
        name: clip(i.name, 200),
        state: state?.name ?? "Unknown",
        group: state?.group ?? "unknown",
        updated,
        completed,
        target: i.target_date ?? undefined,
        url: `${web.replace(/\/$/, "")}/${workspace}/projects/${p.id}/issues/${i.id}`,
        deliverables: deliverables.slice(0, 3),
        summary: recentDone
          ? clip(
              entity(
                // The assistant's closing comment carries the result; the request follows it.
                ["Result: " + (comments.at(-1) ?? ""), "Request: " + (i.description_html ?? "")]
                  .join(" ")
                  .replace(/<[^>]+>/g, " "),
              ),
              1600,
            ) || undefined
          : undefined,
      })
    }
  }
  requireThat(failures.length < projects.length, "unavailable", failures.join("; "))
  return { items, failures }
}

// ---- Money (SimpleFIN Bridge, read-only)

export type Money = {
  accounts: { name: string; balance: number; currency: string; asOf: number }[]
  transactions: { account: string; at: number; amount: number; description: string; pending: boolean }[]
}
const sfin = z.object({
  errors: z.array(z.unknown()).optional(),
  accounts: z.array(
    z
      .object({
        name: z.string(),
        currency: z.string(),
        balance: z.string(),
        "balance-date": z.number(),
        transactions: z
          .array(
            z
              .object({
                posted: z.number(),
                amount: z.string(),
                description: z.string().optional(),
                payee: z.string().optional(),
                pending: z.boolean().optional(),
                transacted_at: z.number().optional(),
              })
              .passthrough(),
          )
          .optional(),
      })
      .passthrough(),
  ),
})
export function moneyFrom(raw: unknown, since: number): Money {
  const r = sfin.parse(raw)
  const accounts = r.accounts.map((a) => ({
    // Account labels keep the institution and kind, never the number.
    name: clip(a.name.replace(/\(\s*\d{2,}\s*\)|\b\d{4,}\b/g, ""), 60),
    balance: Number(a.balance),
    currency: a.currency,
    asOf: a["balance-date"] * 1000,
  }))
  const transactions = r.accounts.flatMap((a, i) =>
    (a.transactions ?? [])
      .map((t) => ({
        account: accounts[i].name,
        at: (t.transacted_at ?? t.posted) * 1000,
        amount: Number(t.amount),
        description: clip(t.payee || t.description || "", 80),
        pending: !!t.pending,
      }))
      .filter((t) => t.at > since && Number.isFinite(t.amount)),
  )
  return { accounts, transactions: transactions.sort((a, b) => b.at - a.at) }
}

// ---- Health (Oura daily sleep and readiness)

export type Health = { day: string; sleep?: number; readiness?: number; at: number }
export function healthFrom(sleep: unknown, readiness: unknown): Health | undefined {
  const rows = z.object({
    data: z.array(z.object({ day: z.string(), score: z.number().nullish() }).passthrough()),
  })
  const s = rows.parse(sleep).data.at(-1),
    r = rows.parse(readiness).data.at(-1)
  if (!s && !r) return
  const d = [s?.day, r?.day].filter(Boolean).sort().at(-1)!
  return {
    day: d,
    sleep: s?.day === d ? (s.score ?? undefined) : undefined,
    readiness: r?.day === d ? (r.score ?? undefined) : undefined,
    at: Date.parse(d + "T12:00:00Z"),
  }
}

// ---- Music (Spotify through Composio Connect)

// A large Composio result is only a lossy preview, so artists are read five
// at a time and played tracks in one small page.
export async function readMusic(cc: ComposioConnect, account: string, signal: AbortSignal) {
  const offsets = [0, 5, 10]
  const outcomes = await cc.run(
    [
      ...offsets.map((offset) => ({
        tool: "SPOTIFY_GET_USER_S_TOP_ARTISTS",
        account,
        args: { limit: 5, offset, time_range: "medium_term" },
      })),
      { tool: "SPOTIFY_GET_RECENTLY_PLAYED_TRACKS", account, args: { limit: 5 } },
    ],
    signal,
  )
  const pages = outcomes.slice(0, offsets.length),
    recent = outcomes[offsets.length]
  requireThat(
    pages.some((p) => p.ok),
    "unavailable",
    pages.map((p) => (p.ok ? "" : p.error)).join("; "),
  )
  const artists = pages
    .flatMap((p) => (p.ok ? ((p.data.items as unknown[]) ?? []) : []))
    .flatMap((raw) => {
      const a = z
        .object({ name: z.string(), genres: z.array(z.string()).optional() })
        .passthrough()
        .safeParse(raw)
      return a.success ? [{ name: clip(a.data.name, 80), genres: (a.data.genres ?? []).slice(0, 3) }] : []
    })
  const played = recent.ok
    ? z
        .array(
          z
            .object({
              played_at: z.string(),
              track: z
                .object({ name: z.string(), artists: z.array(z.object({ name: z.string() }).passthrough()) })
                .passthrough(),
            })
            .passthrough(),
        )
        .parse((recent.data.items as unknown[]) ?? [])
        .map((p) => ({
          at: Date.parse(p.played_at),
          track: clip(p.track.name, 80),
          artist: clip(p.track.artists[0]?.name ?? "", 80),
        }))
    : []
  return {
    artists,
    played,
    partial: pages.some((p) => !p.ok) || !recent.ok,
  }
}

// ---- XKCD (publication days only)

export async function readXkcd(fetcher: typeof fetch, signal: AbortSignal) {
  const r = await fetcher("https://xkcd.com/info.0.json", { signal })
  requireThat(r.ok, "unavailable")
  const x = z
    .object({
      num: z.number(),
      safe_title: z.string(),
      year: z.string(),
      month: z.string(),
      day: z.string(),
      alt: z.string(),
    })
    .passthrough()
    .parse(await r.json())
  return {
    num: x.num,
    title: clip(x.safe_title, 80),
    date: `${x.year}-${x.month.padStart(2, "0")}-${x.day.padStart(2, "0")}`,
    alt: clip(x.alt, 300),
    url: "https://xkcd.com/" + x.num + "/",
  }
}
export const ageHours = (now: number, at: number) => Math.round((now - at) / hour)
