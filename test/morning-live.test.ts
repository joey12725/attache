import { test } from "node:test"
import assert from "node:assert/strict"
import { ManualClock, day, hour, minute } from "../src/core/util.ts"
import { Store } from "../src/core/store.ts"
import { Attention } from "../src/reports/attention.ts"
import { Compiler } from "../src/reports/compiler.ts"
import { Contacts } from "../src/reports/contacts.ts"
import { renderText } from "../src/reports/output.ts"
import { ComposioConnect, outcomes } from "../src/reports/live/connect.ts"
import {
  calendarEvents,
  destination,
  moneyFrom,
  parseFeed,
  summarizeForecast,
  type Read,
} from "../src/reports/live/collect.ts"
import { assemble, type Gathered } from "../src/reports/live/assemble.ts"
import { scrub } from "../src/reports/live/editor.ts"
import { assistantName } from "../src/core/names.ts"

const zone = "America/Menominee"
const now = Date.parse("2026-12-14T22:00:00Z") // 16:00 local, the day before the edition
const date = "2026-12-15"

test("Composio results keep request order and a lossy preview is a failure", () => {
  const text = JSON.stringify({
    successful: true,
    data: {
      results: [
        { response: { successful: true, data: { items: [] } } },
        { response: { successful: true, data_preview: "{'messages': [...]" } },
        { response: { successful: false, error: "no account" } },
      ],
    },
  })
  const r = outcomes(text, 3)
  assert.deepEqual(r[0], { ok: true, data: { items: [] } })
  assert.deepEqual(r[1], { ok: false, error: "preview only" })
  assert.equal(r[2].ok, false)
  assert.throws(() => outcomes(text, 2))
})

test("Composio Connect executes only allowlisted read tools and never reaches the network otherwise", async () => {
  let calls = 0
  const cc = new ComposioConnect(async () => "k", "https://connect.example.test/mcp", (async () => {
    calls++
    throw new Error("network")
  }) as typeof fetch)
  await assert.rejects(
    cc.run([{ tool: "GMAIL_SEND_EMAIL", account: "gmail_a", args: {} }], AbortSignal.timeout(1000)),
    /Not a morning read/,
  )
  await assert.rejects(
    cc.run([{ tool: "GMAIL_FETCH_EMAILS", account: "", args: {} }], AbortSignal.timeout(1000)),
  )
  assert.equal(calls, 0)
})

test("newsletter links resolve to the destination and drop chrome", () => {
  assert.equal(
    destination(
      "https://tracking.tldrnewsletter.com/CL0/https:%2F%2Fexample.com%2Fstory%3Futm_source=tldr/1/0100-abcdef0123456789abcdef/xyz",
    ),
    "https://example.com/story",
  )
  assert.equal(destination("https://example.com/unsubscribe?u=1"), undefined)
  assert.equal(destination("http://example.com/a"), undefined)
  const xml = `<feed><entry><id>a</id><title>Daily &amp; Co</title><updated>2026-12-14T15:00:00Z</updated>
<content type="html">&lt;p&gt;Big news &lt;a href="https://example.com/story?utm_source=x"&gt;Read the story&lt;/a&gt; and
&lt;a href="https://example.com/unsubscribe"&gt;Unsubscribe here&lt;/a&gt;&lt;/p&gt;</content></entry>
<entry><id>b</id><title>Old</title><updated>2026-12-10T15:00:00Z</updated><content type="html">old</content></entry></feed>`
  const entries = parseFeed(xml, Date.parse("2026-12-13T12:00:00Z"))
  assert.equal(entries.length, 1)
  assert.equal(entries[0].title, "Daily & Co")
  assert.deepEqual(entries[0].links, [{ n: 1, url: "https://example.com/story", label: "Read the story" }])
  assert.match(entries[0].text, /Read the story \[L1\]/)
  assert.doesNotMatch(entries[0].text, /\[L2\]/)
})

test("calendar rows: timed, all-day in the owner's zone, cancelled dropped", () => {
  const rows = calendarEvents(
    "acct",
    "Friends",
    {
      items: [
        {
          id: "1",
          summary: "DIY night",
          start: { dateTime: "2026-12-17T19:00:00-06:00" },
          end: { dateTime: "2026-12-17T22:00:00-06:00" },
        },
        { id: "2", summary: "Party", start: { date: "2026-12-19" }, end: { date: "2026-12-20" } },
        {
          id: "3",
          status: "cancelled",
          summary: "Gone",
          start: { date: "2026-12-18" },
          end: { date: "2026-12-19" },
        },
      ],
    },
    zone,
  )
  assert.deepEqual(
    rows.map((r) => [r.title, r.allDay, new Date(r.start).toISOString()]),
    [
      ["DIY night", false, "2026-12-18T01:00:00.000Z"],
      ["Party", true, "2026-12-19T06:00:00.000Z"],
    ],
  )
})

test("forecast summary covers the local day only", () => {
  const slot = (iso: string, t: number, d = "clear sky", pop = 0) => ({
    dt: Date.parse(iso) / 1000,
    main: { temp: t, temp_min: t, temp_max: t },
    weather: [{ description: d }],
    pop,
    wind: { speed: 3 },
  })
  const raw = {
    city: { name: "X", timezone: -21600 },
    list: [
      slot("2026-12-15T03:00:00Z", 99), // Dec 14 local, excluded
      slot("2026-12-15T09:00:00Z", 37),
      slot("2026-12-15T12:00:00Z", 40),
      slot("2026-12-15T18:00:00Z", 55, "few clouds", 0.3),
      slot("2026-12-15T21:00:00Z", 58),
      slot("2026-12-16T03:00:00Z", 45),
    ],
  }
  const w = summarizeForecast(raw, date, zone, "Riverton")
  assert.deepEqual([w.high, w.low, w.rainChance, w.morning], [58, 37, 30, 40])
})

test("money rows never carry account numbers", () => {
  const m = moneyFrom(
    {
      accounts: [
        {
          name: "Example Bank Checking (0000)",
          currency: "USD",
          balance: "10.00",
          "balance-date": now / 1000,
          transactions: [{ posted: now / 1000 - 3600, amount: "-12.50", description: "CORNER BAKERY" }],
        },
      ],
    },
    now - day,
  )
  assert.equal(m.accounts[0].name, "Example Bank Checking")
  assert.equal(m.transactions.length, 1)
})

test("editor input is scrubbed of anything credential-shaped", () => {
  const out = scrub({ text: "Authorization: Bearer abcdefghijkl" })
  assert.doesNotMatch(JSON.stringify(out), /abcdefghijkl/)
})

function read<T>(id: string, value: T | undefined, over: Partial<Read<T>> = {}): Read<T> {
  return {
    id,
    label: id,
    state: value === undefined ? "unavailable" : "fresh",
    checked: now - minute,
    asOf: now - minute,
    count: 1,
    ms: 1,
    value,
    ...over,
  }
}
function gathered(): Gathered {
  const t = (h: number) => Date.parse(`2026-12-15T${String(h).padStart(2, "0")}:00:00-06:00`)
  return {
    date,
    zone,
    from: now - day,
    through: now,
    calendar: read("calendar", {
      events: [
        {
          account: "a",
          calendar: "c",
          id: "e1",
          title: "Dentist",
          start: t(9),
          end: t(10),
          allDay: false,
          attendees: 0,
        },
      ],
      calendars: 1,
      failures: [],
    }),
    weather: read("weather", {
      date,
      high: 58,
      low: 37,
      conditions: ["clear sky"],
      rainChance: 0,
      windMax: 3,
      morning: 40,
      city: "Riverton",
    }),
    // Oura stopped two weeks ago: a dark input with its age, not a guess.
    health: read(
      "health",
      { day: "2026-11-30", sleep: 80, readiness: 70, at: Date.parse("2026-11-30T12:00:00Z") },
      { asOf: Date.parse("2026-11-30T12:00:00Z") },
    ),
    mail: read("mail", {
      mail: [
        {
          account: "g",
          id: "m1",
          at: now - hour,
          from: "Ainsley",
          subject: "Guide",
          preview: "shared",
          labels: [],
        },
      ],
      failures: [],
    }),
    chats: read(
      "chats",
      [
        {
          thread: 7,
          channel: "sms",
          title: "Reese",
          people: 1,
          last: now - 2 * hour,
          lastFromOwner: false,
          messages: [{ owner: false, at: now - 2 * hour, text: "ever been to vegas?" }],
        },
      ],
      { asOf: now - 2 * hour },
    ),
    wave: read("wave", { sessions: [], newest: now - day }, { state: "empty" }),
    plane: read(
      "plane",
      [
        {
          project: "DEMO",
          code: "DEMO-1",
          name: "Answer: Why is the light green?",
          state: "Done",
          group: "completed",
          updated: now - hour,
          completed: now - hour,
          url: "https://plane.example.com/w/projects/p/issues/1",
          deliverables: ["https://result-page-a1b2.here.now/"],
        },
        {
          project: "PROJ",
          code: "PROJ-9",
          name: "Order parts",
          state: "Backlog",
          group: "backlog",
          updated: now - day,
          target: date,
          url: "https://plane.example.com/w/projects/q/issues/9",
          deliverables: [],
        },
      ],
      { state: "partial", reason: "not readable with the assistant's key: SCR" },
    ),
    money: read("money", { accounts: [], transactions: [] }),
    news: read("news", [
      {
        id: "n",
        title: "TLDR",
        at: now - 3 * hour,
        text: "Astra ships [L1]",
        links: [{ n: 1, url: "https://example.com/astra", label: "Astra" }],
      },
    ]),
    music: read("music", { artists: [], played: [] }),
    events: read("events", {
      answers: [
        { query: "q", answer: "a", sources: [{ url: "https://venue.example.com/show", title: "Show" }] },
      ],
    }),
    xkcd: read("xkcd", { num: 1, title: "T", date: "2026-12-11", alt: "", url: "https://xkcd.com/1/" }),
    reach: read("reach", {
      id: "p9",
      label: "Emery",
      kind: "stalled",
      evidence: ["they wrote last 3 days ago"],
      score: 0.7,
      checked: now - minute,
    }),
  }
}

test("a live edition compiles for the next date, accounts for dark inputs and drops unreferenced edits", () => {
  const g = gathered()
  const a = assemble(
    g,
    {
      news: [
        {
          entry: 0,
          link: 1,
          title: "Astra ships",
          card: "Astra ships at the old price.",
          desk: "stack",
          impact: "Cheaper long tasks.",
          daily_ground: false,
          contributors: 0,
        },
        // No such link: dropped, never invented.
        {
          entry: 0,
          link: 9,
          title: "Ghost",
          card: "Ghost story.",
          desk: "world",
          impact: "",
          daily_ground: false,
          contributors: 0,
        },
      ],
      events: [
        {
          title: "Jazz night",
          start: "2026-12-18T20:00:00-06:00",
          end: "",
          venue: "Club",
          city: "Riverton",
          price: "$10",
          fit: "Live jazz.",
          url: "https://venue.example.com/show",
          artist: false,
          time_known: true,
          source: 0,
        },
        // A URL the search never returned is not a source.
        {
          title: "Made up",
          start: "2026-12-18T20:00:00-06:00",
          end: "",
          venue: "Nowhere",
          city: "Riverton",
          price: "Free",
          fit: "x",
          url: "https://invented.example.com/",
          artist: false,
          time_known: true,
          source: 0,
        },
      ],
      day: {
        headline: { text: "The parts order is due today.", refs: ["task:0"] },
        loose: [
          { ref: "chat:0", who: "Reese", card: "Reese asked if you've been to Vegas.", due: "", kind: "ask" },
          { ref: "chat:5", who: "Nobody", card: "A thread that does not exist.", due: "", kind: "ask" },
        ],
        odds: [{ ref: "mail:0", card: "Ainsley shared her trail guide." }],
        made: [
          {
            ref: "done:0",
            card: "The green light means the controller restarted, not that charging resumed.",
          },
        ],
        draft: "hey emery, what happened next?",
        reach_reason: "they wrote last three days ago",
        proactive: [],
      },
    },
    "DEMO",
  )
  assert.equal(a.edition, date)
  const store = new Store(":memory:", new ManualClock(now))
  const report = new Compiler(new Attention(store, zone), new Contacts(store)).compile(a)
  assert.equal(report.date, date)
  const text = renderText(report, "archive")
  assert.match(text, /# Morning · 2026-12-15/)
  assert.match(text, /The parts order is due today/)
  assert.match(text, /Reese asked/)
  assert.doesNotMatch(text, /does not exist|Ghost|Made up/)
  assert.match(text, /Jazz night · Fri, Dec 18, 8 PM · Club · \$10/)
  assert.match(text, /Emery — they wrote last three days ago “hey emery, what happened next\?”/)
  assert.match(text, /green light means the controller restarted.*result-page-a1b2/)
  // Dark and unreadable inputs are named, with the real age.
  assert.ok(text.includes("Plane SCR not shared with " + assistantName()))
  assert.match(text, /Sleep and readiness|health \(14d\)/)
  assert.equal(report.sections.today, "degraded")
  // The calendar shown is the one read at compile: a stale read is refused.
  const stale = gathered()
  stale.calendar.checked = stale.calendar.asOf = now - 10 * minute
  const late = new Compiler(new Attention(store, zone), new Contacts(store)).compile(
    assemble(stale, {}, "DEMO"),
  )
  assert.doesNotMatch(renderText(late, "archive"), /Dentist/)
})

test("an advance edition cannot be dated before the day it is compiled", () => {
  const store = new Store(":memory:", new ManualClock(now))
  const a = { ...assemble(gathered(), {}, "DEMO"), edition: "2026-12-13" }
  assert.throws(() => new Compiler(new Attention(store, zone), new Contacts(store)).compile(a))
})
