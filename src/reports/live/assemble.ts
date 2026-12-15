import { assistantName } from "../../core/names.ts"
import { dateAt, day, hour, instant, key, minute, offsetDate } from "../../core/util.ts"
import type { Assembly, Feed, JobLine, Section, Story } from "../compiler.ts"
import { reportLink } from "../compiler.ts"
import type { Day } from "./editor.ts"
import type { newsPick, eventPick } from "./editor.ts"
import type { z } from "zod"
import type {
  CalendarEvent,
  ChatThread,
  Health,
  Mail,
  Money,
  NewsEntry,
  PlaneItem,
  Read,
  Weather,
  WaveSession,
} from "./collect.ts"

// Turns live reads and the editor's selections into the compiler's feeds and
// stories. Pure: no network, no clock. A source that failed, went stale or
// answered nothing becomes an explicit feed state, never an empty section.

export type Gathered = {
  date: string
  zone: string
  through: number
  from: number
  calendar: Read<{ events: CalendarEvent[]; calendars: number; failures: string[] }>
  weather: Read<Weather>
  health: Read<Health>
  mail: Read<{ mail: Mail[]; failures: string[] }>
  chats: Read<ChatThread[]>
  wave: Read<{ sessions: WaveSession[]; newest: number }>
  plane: Read<PlaneItem[]>
  money: Read<Money>
  news: Read<NewsEntry[]>
  music: Read<{
    artists: { name: string; genres: string[] }[]
    played: { at: number; track: string; artist: string }[]
  }>
  events: Read<{ answers: { query: string; answer: string; sources: { url: string; title: string }[] }[] }>
  xkcd: Read<{ num: number; title: string; date: string; alt: string; url: string }>
  reach: Read<{ id: string; label: string; kind: string; evidence: string[]; score: number; checked: number }>
}
export type Edits = {
  news?: z.infer<typeof newsPick>[]
  events?: z.infer<typeof eventPick>[]
  day?: Day
}
type Part = { feed: Feed; stories: Story[] }

const fmtTime = (ms: number, zone: string) =>
  new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", minute: "2-digit" })
    .format(ms)
    .replace(":00", "")
const fmtDay = (ms: number, zone: string) =>
  new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    weekday: "short",
    month: "short",
    day: "numeric",
  }).format(ms)
export const sentence = (s: string) => {
  const t = s.replace(/\s+/g, " ").trim()
  return /[.!?]["”’)]?$/.test(t) ? t : t + "."
}
const words = (s: string) => s.trim().split(/\s+/).filter(Boolean).length

function feed(
  r: Pick<Read<unknown>, "id" | "label" | "state" | "checked" | "asOf" | "reason">,
  section: Section,
  maxAge: number,
  over: Partial<Feed> = {},
): Feed {
  const state = r.state === "stale" ? "unavailable" : r.state
  return {
    id: over.id ?? r.id,
    label: over.label ?? r.label,
    section,
    checked: r.checked,
    asOf: r.asOf,
    maxAge,
    state,
    canary: state === "empty" ? true : undefined,
    reason: r.reason,
    ...over,
  }
}
const base = (source: string, section: Section, r: Read<unknown>, subject: string, priority = 60) => ({
  source,
  section,
  subject,
  ref: key(source, subject),
  rev: 1,
  observed: r.checked,
  known: r.checked,
  priority,
})

export function calendarPart(g: Gathered): Part {
  const r = g.calendar
  const start = instant(g.date, "00:00", g.zone),
    end = instant(offsetDate(g.date, 1), "00:00", g.zone)
  const events = (r.value?.events ?? []).filter((e) => e.start < end && e.end > start)
  const stories = events.map((e): Story => {
    const conflict =
      !e.allDay && events.some((x) => x !== e && !x.allDay && e.start < x.end && x.start < e.end)
    const when = e.allDay ? "all day" : fmtTime(e.start, g.zone) + " to " + fmtTime(e.end, g.zone)
    const card = sentence(e.title + ", " + when + (e.location ? " at " + e.location.split(",")[0] : ""))
    return {
      ...base("calendar", "today", r, key(e.account, e.id), conflict ? 100 : 90),
      kind: "calendar",
      card,
      facts: { start: e.start, end: e.end, title: e.title, conflict, allDay: e.allDay },
    }
  })
  const state =
    r.state !== "fresh" ? r.state : r.value?.failures.length ? "partial" : stories.length ? "fresh" : "empty"
  return {
    feed: feed({ ...r, state, asOf: r.state === "unavailable" ? NaN : r.checked }, "today", 5 * minute),
    stories,
  }
}

export function weatherPart(g: Gathered): Part {
  const r = g.weather,
    w = r.value
  if (!w) return { feed: feed(r, "today", 3 * hour), stories: [] }
  const sky = w.conditions[0] ?? "mixed skies"
  const card = sentence(
    `${w.city}: ${sky}` +
      (w.morning !== undefined ? `, ${w.morning}°F around 7 AM` : "") +
      `, high ${w.high}°F, low ${w.low}°F` +
      (w.rainChance >= 20 ? `, ${w.rainChance}% chance of rain` : ", dry") +
      (w.windMax >= 7 ? `, wind up to ${Math.round(w.windMax * 2.237)} mph` : ""),
  )
  return {
    feed: feed(r, "today", 3 * hour),
    stories: [
      {
        ...base("weather", "today", r, "weather-" + g.date, 95),
        kind: "weather",
        card,
        facts: { high: w.high, low: w.low, sky, rain: w.rainChance },
      },
    ],
  }
}

// Sleep, readiness and weight must all be within 36 hours. Anything older
// is a dark input with its real age, never a guess.
export function healthPart(g: Gathered): Part {
  const r = g.health
  const h = r.value
  const fresh = h && g.through - h.at <= 36 * hour
  return {
    feed: feed(
      { ...r, state: r.state === "fresh" && !fresh ? "stale" : r.state, asOf: h ? h.at : r.asOf },
      "today",
      36 * hour,
      { reason: fresh ? r.reason : h ? "Oura's latest day is " + h.day : r.reason },
    ),
    stories: [],
  }
}

export function newsPart(g: Gathered, picks: Edits["news"]): Part {
  const r = g.news
  const entries = r.value ?? []
  const stories: Story[] = []
  for (const p of picks ?? []) {
    const e = entries[p.entry]
    const link = e?.links.find((l) => l.n === p.link)
    const url = link && reportLink(link.url)
    if (!e || !url || words(p.card) > 45) continue
    const card = sentence(p.card)
    stories.push({
      ...base("news", "news", r, url, 70),
      observed: Math.min(e.at, r.checked),
      kind: p.daily_ground ? "ground" : undefined,
      short: p.title,
      card,
      // The show voices the headline; the card keeps the detail on screen.
      spoken: sentence(p.title),
      links: [url],
      facts: { title: p.title, card },
      news: {
        desk: p.desk,
        verified: r.checked,
        impact: p.desk === "stack" ? p.impact || undefined : undefined,
        contributors: p.daily_ground ? p.contributors : undefined,
      },
    })
  }
  return {
    feed: feed(
      { ...r, state: r.state === "fresh" && picks && !stories.length ? "partial" : r.state },
      "news",
      6 * hour,
      { reason: picks ? r.reason : (r.reason ?? "News editor unavailable") },
    ),
    stories,
  }
}

export function eventsPart(g: Gathered, picks: Edits["events"], known: Set<string>): Part {
  const r = g.events
  const answers = r.value?.answers ?? []
  const stories: Story[] = []
  for (const p of picks ?? []) {
    const sources = answers[p.source]?.sources ?? []
    const url = sources.some((s) => s.url === p.url) ? reportLink(p.url) : undefined
    const at = Date.parse(p.start),
      end = p.end ? Date.parse(p.end) : undefined
    if (!url || !Number.isFinite(at) || (end !== undefined && !(end > at))) continue
    const days = (Date.parse(dateAt(at, g.zone)) - Date.parse(g.date)) / day
    if (days < 1 || days > 21) continue
    if (known.has(p.title.toLowerCase())) continue
    const when = p.time_known ? `${fmtDay(at, g.zone)}, ${fmtTime(at, g.zone)}` : fmtDay(at, g.zone)
    const short = `${p.title} · ${when} · ${p.venue} · ${p.price}`
    stories.push({
      ...base("events", "events", r, url, 60 - Math.min(days, 21)),
      kind: p.artist ? "artist" : "event",
      short,
      card: sentence(short + ". " + p.fit),
      spoken: sentence(`${p.title}, ${when}, at ${p.venue}, ${p.price}`),
      links: [url],
      facts: { at, price: p.price, venue: p.venue },
      event: {
        at,
        end,
        title: p.title,
        venue: p.venue,
        price: p.price,
        fit: p.fit,
        checked: r.checked,
        radar: r.checked,
        city: p.city,
      },
    })
  }
  return {
    feed: feed(
      { ...r, state: r.state === "fresh" && picks && !stories.length ? "empty" : r.state },
      "events",
      7 * day,
    ),
    stories,
  }
}

// Plane work the assistant finished since the last report, with its deliverable links.
// The editor phrases each result first; the task name is the fallback.
export const finished = (items: PlaneItem[], from: number, project: string) =>
  items.filter((i) => i.project === project && i.group === "completed" && (i.completed ?? 0) > from)
/** Open tasks, in the order the editor saw them as task refs. */
export const openTasks = (items: PlaneItem[]) => items.filter((p) => p.group !== "completed")
export function madePart(g: Gathered, project: string, d?: Day): Part {
  const r = g.plane
  const done = finished(g.plane.value ?? [], g.from, project)
  const phrased = new Map((d?.made ?? []).map((m) => [m.ref, m.card]))
  const stories = done.map((i, n): Story => {
    const edited = phrased.get("done:" + n)
    const name = i.name.replace(/^Answer:\s*/i, "Answered: ")
    const text = edited && words(edited) <= 25 ? edited : name.split(/\s+/).slice(0, 24).join(" ")
    const card = sentence(text)
    return {
      ...base("made", "made", r, i.code, 50),
      observed: Math.min(i.completed!, r.checked),
      card,
      links: [...i.deliverables.map((u) => reportLink(u)).filter((u): u is string => !!u), i.url].slice(0, 2),
      facts: { task: i.code, card },
    }
  })
  return {
    feed: feed(
      {
        ...r,
        id: "made",
        label: "Finished work",
        state: r.state === "fresh" && !stories.length ? "empty" : r.state,
      },
      "made",
      day,
    ),
    stories,
  }
}

// Loose ends come from the editor, each tied to a real mail, chat, Wave or
// Plane row. The row decides the feed, the identity and the group size.
export function loosePart(g: Gathered, d: Day | undefined) {
  const parts: Record<string, Part> = {}
  const mail = g.mail.value?.mail ?? [],
    chats = g.chats.value ?? [],
    wave = g.wave.value?.sessions ?? [],
    tasks = openTasks(g.plane.value ?? [])
  const stamps = chats.map((c) => c.last).filter(Number.isFinite)
  const newestChat = stamps.length ? Math.max(...stamps) : NaN
  const live = (r: Read<unknown>, empty: boolean) => (r.state === "fresh" && empty ? "empty" : r.state)
  const reads = { mail: g.mail, chat: g.chats, wave: g.wave, tasks: g.plane } as const
  parts.mail = {
    feed: feed(
      { ...g.mail, asOf: g.mail.state === "unavailable" ? NaN : g.mail.checked },
      "loose-ends",
      hour,
    ),
    stories: [],
  }
  parts.chat = {
    feed: feed(
      {
        ...g.chats,
        id: "chat",
        state: live(g.chats, !chats.length),
        asOf: Number.isFinite(newestChat) ? newestChat : g.chats.state === "fresh" ? g.chats.checked : NaN,
      },
      "loose-ends",
      day,
    ),
    stories: [],
  }
  parts.wave = {
    feed: feed(
      {
        ...g.wave,
        state: live(g.wave, !wave.length),
        asOf: g.wave.state === "unavailable" ? NaN : g.wave.checked,
      },
      "loose-ends",
      day,
    ),
    stories: [],
  }
  parts.tasks = {
    feed: feed(
      {
        ...g.plane,
        id: "tasks",
        label: "Plane tasks",
        asOf: g.plane.state === "unavailable" ? NaN : g.plane.checked,
      },
      "loose-ends",
      day,
    ),
    stories: [],
  }
  for (const l of d?.loose ?? []) {
    const [kind, idx] = l.ref.split(":")
    const n = Number(idx)
    let at: number | undefined,
      group = 1,
      link: string | undefined,
      id: string | undefined
    if (kind === "mail" && mail[n]) {
      at = mail[n].at
      id = mail[n].account + "/" + mail[n].id
    } else if (kind === "chat" && chats[n]) {
      at = chats[n].last
      group = chats[n].people + 1
      id = "thread/" + chats[n].thread
    } else if (kind === "wave" && wave[n]) {
      at = wave[n].at
      id = "wave/" + wave[n].id
    } else if (kind === "task" && tasks[n]) {
      at = Math.min(tasks[n].updated, g.through)
      link = tasks[n].url
      id = tasks[n].code
    }
    const source = { mail: "mail", chat: "chat", wave: "wave", task: "tasks" }[kind as "mail"]
    if (!id || at === undefined || !source || !parts[source]) continue
    if (words(l.card) > 45) continue
    const card = sentence(l.card)
    const read = reads[source as keyof typeof reads] as Read<unknown>
    parts[source].stories.push({
      ...base(source, "loose-ends", read, id, l.kind === "deadline" ? 75 : l.kind === "ask" ? 72 : 70),
      observed: Math.min(at, read.checked),
      kind: l.kind === "ask" ? "ask" : l.kind === "promise" ? "promise" : undefined,
      card,
      identityVerified: true,
      groupSize: group,
      links: link ? [link] : [],
      facts: { who: l.who, card, due: l.due },
    })
  }
  return Object.values(parts)
}

export function headlinePart(g: Gathered, d: Day | undefined): Part {
  const ok = !!d?.headline.text.trim() && d.headline.refs.length > 0
  const card = ok ? sentence(d!.headline.text) : ""
  return {
    feed: {
      id: "headline",
      label: "Headline",
      section: "headline",
      checked: g.through,
      asOf: ok ? g.through : NaN,
      maxAge: day,
      state: ok ? "fresh" : d ? "empty" : "unavailable",
      canary: !ok && !!d ? true : undefined,
      reason: d ? undefined : "Editor unavailable",
    },
    stories: ok
      ? [
          {
            ...base("headline", "headline", g.calendar, "headline-" + g.date, 100),
            observed: g.through,
            known: g.through,
            card,
            facts: { card, refs: d!.headline.refs.join(",") },
          },
        ]
      : [],
  }
}

export function oddsPart(g: Gathered, d: Day | undefined): Part {
  const stories: Story[] = []
  const x = g.xkcd.value
  // XKCD only on its publication day.
  if (x && x.date === dateAt(g.through, g.zone))
    stories.push({
      ...base("odds", "odds", g.xkcd, "xkcd-" + x.num, 40),
      card: sentence("New XKCD: " + x.title),
      links: [x.url],
      facts: { comic: x.num },
    })
  const money = g.money.value
  for (const o of d?.odds ?? []) {
    const [kind] = o.ref.split(":")
    if (!["money", "mail", "account"].includes(kind) || words(o.card) > 30) continue
    stories.push({
      ...base("odds", "odds", kind === "money" ? g.money : g.mail, o.ref, 45),
      card: sentence(o.card),
      facts: { card: o.card },
    })
  }
  const live = [g.money, g.xkcd, g.mail].some((r) => r.state === "fresh")
  return {
    feed: {
      id: "odds",
      label: "Odds and ends",
      section: "odds",
      checked: g.through,
      asOf: live ? g.through : NaN,
      maxAge: day,
      state: !live ? "unavailable" : stories.length ? (money ? "fresh" : "partial") : "empty",
      canary: stories.length ? undefined : true,
    },
    stories,
  }
}

// What the gather itself saw: fresh sources over all of them, the three
// oldest dark ones by age. The repair count is the number of fallbacks used.
export function watcher(feeds: Feed[], through: number): JobLine {
  const dark = feeds.filter((f) => !["fresh", "empty", "partial"].includes(f.state))
  return {
    at: through,
    fresh: feeds.length - dark.length,
    total: feeds.length,
    exceptions: dark
      .map((f) => ({ name: f.label, since: Number.isFinite(f.asOf) ? f.asOf : through }))
      .sort((a, b) => a.since - b.since)
      .slice(0, 3),
    repairs: 0,
  }
}

export function assemble(g: Gathered, e: Edits, assistantProject: string): Assembly {
  const known = new Set((g.calendar.value?.events ?? []).map((x) => x.title.toLowerCase()))
  const parts = [
    calendarPart(g),
    weatherPart(g),
    healthPart(g),
    headlinePart(g, e.day),
    ...loosePart(g, e.day),
    newsPart(g, e.news),
    eventsPart(g, e.events, known),
    madePart(g, assistantProject, e.day),
    oddsPart(g, e.day),
  ]
  const reach = g.reach.value
  const draft = e.day?.draft.trim()
  parts.push({
    feed: {
      ...feed(g.reach, "reach-out", 48 * hour),
      asOf: reach ? reach.checked : NaN,
      state:
        g.reach.state === "fresh" && !reach
          ? "empty"
          : g.reach.state === "stale"
            ? "unavailable"
            : g.reach.state,
      canary: !reach ? true : undefined,
    },
    stories: [],
  })
  // A Plane project the assistant's key cannot read is a named gap, not a stale source.
  const gaps: string[] = []
  for (const f of parts.map((p) => p.feed))
    if (["tasks", "made"].includes(f.id) && f.state === "partial" && /^not readable/.test(f.reason ?? "")) {
      f.state = "fresh"
      if (f.id === "tasks")
        gaps.push(
          "Plane " +
            f.reason!.replace(/^not readable with [^:]*key: /, "") +
            " not shared with " +
            assistantName(),
        )
    }
  const feeds = parts.map((p) => p.feed)
  return {
    feeds,
    entries: parts.flatMap((p) => p.stories),
    through: g.through,
    from: g.from,
    edition: g.date,
    gaps,
    watcher: watcher(feeds, g.through),
    reachout:
      reach && draft
        ? {
            id: reach.id,
            ref: key("reach", reach.id, g.date),
            label: reach.label,
            circle: reach.kind,
            reason: e.day?.reach_reason.trim() || reach.evidence[0],
            draft,
            checked: reach.checked,
          }
        : undefined,
  }
}
