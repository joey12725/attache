import { test, type TestContext } from "node:test"
import { lensRow } from "./helpers/lenses.ts"
import assert from "node:assert/strict"
import { BriefSources, checkPublicLink, readContacts } from "../src/adapters/briefs.ts"
import { MemoryStore } from "../src/adapters/memory-store.ts"
import { Composio } from "../src/adapters/communication.ts"
import { Http, type Fetcher } from "../src/adapters/http.ts"
import { ManualClock, day, hour, iso, minute } from "../src/core/util.ts"
import { Store } from "../src/core/store.ts"
import { Monitor } from "../src/ops/monitor.ts"
import { Contacts } from "../src/reports/contacts.ts"
import { Compiler, jobLine } from "../src/reports/compiler.ts"
import { Attention } from "../src/reports/attention.ts"

const now = Date.parse("2026-12-14T12:00:00Z"),
  zone = "America/Menominee"
const coverage = {
  from: now - day,
  through: now,
  date: "2026-12-14",
  windows: { chat: { from: now - 3 * day, through: now - 2 * day } },
}
const signal = new AbortController().signal
const weather = (summary: string) => ({
  current: { temperature_c: 20, summary },
  daily: [{ date: coverage.date, high_c: 21, low_c: 10 }],
})
function rig(t: TestContext) {
  const clock = new ManualClock(now),
    store = new Store(":memory:", clock)
  t.after(() => store.close())
  const requests: string[] = [],
    accounts: string[] = []
  let fail = false,
    people: unknown[] = [],
    events: unknown[] | undefined
  const api: Fetcher = async (url, init) => {
    const input = init.body ? JSON.parse(String(init.body)) : undefined
    if (url.pathname.startsWith("/v1/lenses/")) {
      assert.equal(init.method, "GET")
      return Response.json({
        row_count: people.length,
        rows: people.map((x, i) => lensRow("people", "contact", x, now, i)),
      })
    }
    if (url.pathname === "/v1/sql") {
      const statement: string = input.statement
      requests.push(statement)
      const channel = statement.match(/channel='([^']+)'/)![1],
        source_name = statement.match(/source_name'='([^']+)'/)![1]
      const snap = (normalized: unknown, version = 1, at = now - minute, external_id = channel) => ({
        channel,
        external_id,
        version,
        ingested_at: iso(at),
        fields: {
          normalized,
          report_date: coverage.date,
          status: "ok",
          source_name,
          collected_at: iso(at - minute),
        },
      })
      if (source_name === "weather")
        return Response.json({
          rows: [
            snap(weather("New clear sky"), 2),
            snap(weather("Old fog")),
            snap(weather("Late update"), 3, now + 1),
          ],
        })
      if (source_name === "news_xml")
        return Response.json({
          rows: [
            snap([
              {
                title: "Important change",
                url: "https://source.invalid/a",
                desk: "national",
                published_at: iso(now - hour),
                daily_ground: true,
                contributors: 110,
              },
              {
                title: "Update",
                url: "https://source.invalid/b",
                desk: "stack",
                published_at: iso(now - hour),
                impact: "This fixes a build error.",
              },
              {
                title: "Forthcoming",
                url: "https://source.invalid/c",
                desk: "local",
                published_at: iso(now + hour),
              },
            ]),
          ],
        })
      if (source_name === "event_discovery") {
        const listing = {
          title: "Bookbinding",
          occurrence_start: iso(now + 2 * day),
          venue: "Studio",
          canonical_url: "https://source.invalid/event",
          price: "Free",
          city: "Home",
          fit: "Make a folio.",
        }
        return Response.json({
          rows: [
            snap({
              items: events ?? [
                { ...listing, radar_checked_at: iso(now - hour) },
                { ...listing, title: "No venue proof" },
              ],
            }),
          ],
        })
      }
      if (source_name === "message_history_activity") {
        const ask = {
          ref: "friend",
          summary: "Quinn needs a head count.",
          observed: iso(now - 2 * day),
          identity_verified: true,
          group_size: 4,
        }
        return Response.json({
          rows: [
            snap([{ ...ask, ref: "other", group_size: 9, summary: "Big chat" }]),
            snap([ask], 1, now - hour, "earlier"),
          ],
        })
      }
      if (source_name === "wave_25h")
        return Response.json({
          rows: [
            snap([{ ref: "promised", summary: "Overheard", observed: iso(now - hour), attributed: false }]),
          ],
        })
      return Response.json({ rows: [] })
    }
    if (url.pathname.endsWith("/GOOGLECALENDAR_EVENTS_LIST")) {
      accounts.push(input.connected_account_id)
      if (fail && input.connected_account_id === "two") return Response.json({ successful: false, data: {} })
      return Response.json({
        successful: true,
        data: {
          items: [
            {
              id: "cross",
              summary: "Design review",
              status: "confirmed",
              start: { dateTime: iso(now + hour) },
              end: { dateTime: iso(now + 2 * hour) },
            },
            {
              id: "draft",
              summary: "A draft",
              status: "tentative",
              start: { dateTime: iso(now + hour) },
              end: { dateTime: iso(now + 2 * hour) },
            },
            ...(input.connected_account_id === "one"
              ? [
                  {
                    id: "overlap",
                    summary: "Dentist",
                    status: "confirmed",
                    start: { dateTime: iso(now + 90 * minute) },
                    end: { dateTime: iso(now + 3 * hour) },
                  },
                ]
              : []),
          ],
        },
      })
    }
    throw Error("Unexpected request")
  }
  const client = new Http("https://fixture.invalid", undefined, api)
  const calendar = new Composio(
    client,
    {
      identity: "person",
      version: "local",
      mail: {},
      calendars: ["one", "two", "three"].map((account, i) => ({
        account,
        name: account,
        role: i === 2 ? ("assistant" as const) : ("owner" as const),
        calendar: i === 2 ? "assistant" : "primary",
        zone,
      })),
    },
    clock,
  )
  const tl = new MemoryStore(client, client),
    monitor = new Monitor(store, [], async () => ({ checked: 0 }))
  const sources = new BriefSources(tl, calendar, zone, { monitor })
  const compiler = new Compiler(new Attention(store, zone), new Contacts(store))
  return {
    accounts,
    requests,
    tl,
    monitor,
    clock,
    store,
    sources,
    compiler,
    events: (rows: unknown[]) => {
      events = rows
    },
    fail: () => {
      fail = true
    },
    contacts: (rows: unknown[]) => {
      people = rows
    },
  }
}
test("a report uses bounded versioned reads, the earlier uncovered window and all three calendars", async (t) => {
  const { requests, accounts, sources, compiler } = rig(t)
  const input = await sources.gather(coverage, signal)
  assert.deepEqual(accounts.sort(), ["one", "three", "two"])
  assert.ok(requests.length >= 8)
  assert.ok(
    requests.every((q) => q.includes("NOT EXISTS") && q.includes(iso(now)) && !/payload|raw_json/i.test(q)),
  )
  assert.ok(requests.find((x) => x.includes("message_history_activity"))!.includes(iso(now - 2 * day)))
  const compiled = compiler.compile({ ...input, from: coverage.from, through: coverage.through })
  const text = compiled.items.map((x) => x.card).join("\n")
  assert.match(text, /New clear sky. 68°F/)
  assert.match(text, /Quinn needs a head count/)
  assert.match(text, /Bookbinding/)
  assert.match(text, /This fixes a build error/)
  assert.match(text, /WATCHER SILENT/)
  assert.doesNotMatch(text, /No venue proof|Old fog|Late update|Big chat|Overheard|A draft|Forthcoming/)
  const lead = compiled.items[0]
  assert.equal(lead.section, "headline")
  assert.match(lead.card, /Design review and Dentist overlap from 7:30 AM to 8:00 AM\./)
  assert.equal(lead.evidence.length, 2)
  assert.equal(new Set(lead.evidence.map((e) => e.ref)).size, 2)
  assert.ok(lead.evidence.every((e) => e.source === "calendar"))
  assert.equal(lead.sensitivity, "owner")
  assert.equal(
    compiled.items.filter((s) => s.section === "today" && s.evidence[0].source === "calendar").length,
    2,
  )
  assert.match(text, /Dentist · 7:30 AM – 9:00 AM/)
  assert.equal(compiled.sections["reach-out"], "degraded")
  assert.equal(compiled.sections.news, "degraded")
  assert.ok(!compiled.watermarks.news)
  assert.equal(compiled.watermarks.weather.through, now - 2 * minute)
})
test("a failed calendar account or a stale observer cannot show a healthy day", async (t) => {
  const { sources, monitor, store, clock } = rig(t)
  assert.match(jobLine(monitor.snapshot(), now, zone), /last check unavailable/)
  store.put("watcher", "sampled", now)
  clock.advance(31 * minute)
  assert.match(jobLine(monitor.snapshot(), clock.now(), zone), /WATCHER SILENT since 06:00/)
  const other = rig(t)
  other.fail()
  const input = await other.sources.gather(coverage, signal)
  assert.equal(input.feeds.find((f) => f.id === "calendar")?.state, "unavailable")
  assert.ok(!input.entries.some((e) => e.source === "calendar"))
  assert.ok((await sources.gather(coverage, signal)).entries.length)
})
test("reach-out read fails closed for unresolved holds or stale exchange records", async (t) => {
  const { tl, contacts } = rig(t)
  const contact = {
    id: "p1",
    label: "Quinn",
    tier: "close",
    circle: "community",
    checked: now,
    draft: "Print night on Tuesday?",
    reason: "The studio just opened.",
    ref: "r",
    resolved: true,
    work: false,
    dating: false,
    hold: false,
    conflict: false,
    space: false,
    knownSilence: false,
    exchanges: [{ direction: "together", at: now - 60 * day, groupSize: 3, ref: "u" }],
  }
  contacts([contact])
  await assert.rejects(readContacts(tl, "people", false)(coverage, signal))
  const allowed = readContacts(tl, "people", true)
  assert.equal((await allowed(coverage, signal)).contacts[0].id, "p1")
  contacts([{ ...contact, checked: now - 49 * hour }])
  await assert.rejects(allowed(coverage, signal))
})
test("link readback rejects unknown origins, redirects and hollow success", async () => {
  const seen: string[] = []
  const check = checkPublicLink(["https://public.invalid"], async (url, init) => {
    assert.equal(init.credentials, "omit")
    assert.equal(init.redirect, "error")
    seen.push(url.pathname)
    return new Response(url.pathname === "/blank" ? "" : "text", {
      status: url.pathname === "/redirect" ? 302 : 200,
    })
  })
  for (const address of [
    "https://public.invalid.other.invalid",
    "file:///fake",
    "http://localhost",
    "https://public.invalid/blank",
    "https://public.invalid/redirect",
  ])
    assert.equal(await check(address, signal), false)
  assert.equal(await check("https://public.invalid/a", signal), true)
  assert.deepEqual(seen, ["/blank", "/redirect", "/a"])
})

test("the overlap headline cannot resurrect private, muted, stale, all-day or nonoverlapping appointments", async (t) => {
  for (const reason of ["muted", "stale", "all day", "touching", "invalid", "explicit"]) {
    const { sources, compiler } = rig(t)
    const input = await sources.gather(coverage, signal)
    const event = input.entries.find((e) => e.source === "calendar" && e.facts.title === "Dentist")!
    switch (reason) {
      case "muted":
        compiler.attention.mute(event.subject)
        break
      case "stale":
        event.observed = now - 6 * minute
        break
      case "all day":
        event.facts.allDay = true
        break
      case "touching":
        event.facts.start = now + 2 * hour
        break
      case "invalid":
        event.card = "Visit [source](https://other.invalid/)"
        break
      case "explicit":
        input.feeds.push({
          id: "changes",
          label: "Changes",
          section: "headline",
          checked: now,
          asOf: now,
          maxAge: hour,
          state: "fresh",
        })
        input.entries.push({
          ...event,
          source: "changes",
          ref: "deadline",
          section: "headline",
          kind: undefined,
          subject: "work",
          card: "Pickup moved to noon.",
          facts: { hour: 12 },
        })
        break
    }
    const edition = compiler.compile({ ...input, from: coverage.from, through: coverage.through })
    const headlines = edition.items.filter((x) => x.section === "headline")
    if (reason === "explicit")
      assert.deepEqual(
        headlines.map((x) => x.card),
        ["Pickup moved to noon."],
      )
    else assert.deepEqual(headlines, [], reason)
    if (["invalid", "stale", "muted"].includes(reason))
      assert.ok(!edition.items.some((x) => x.card.includes("Dentist")))
  }
})

test("event snapshots distinguish doors, public start and an independently confirmed set. Inconsistent or guessed times degrade coverage", async (t) => {
  const { sources, events } = rig(t)
  sources.inputs = sources.inputs.filter((i) => i.name === "event_discovery")
  const start = now + 2 * day
  const set = { name: "Last Thursday", at: iso(start + hour), interest_verified: true, confirmed: true }
  const listing = {
    title: "Courtyard",
    occurrence_start: iso(start),
    occurrence_end: iso(start + 3 * hour),
    doors_at: iso(start - 45 * minute),
    liked_set: set,
    radar_checked_at: iso(now - hour),
    venue: "Annex",
    canonical_url: "https://source.invalid/annex",
    price: "Free",
    city: "Home",
    fit: "Local music.",
  }
  events([listing])
  const page = await sources.listings(now, signal)
  assert.equal(page.complete, true)
  assert.equal(page.stories.length, 1)
  const e = page.stories[0].event!
  assert.equal(e.at, start)
  assert.equal(e.end, start + 3 * hour)
  assert.equal(e.doors, start - 45 * minute)
  assert.deepEqual(e.likedSet, { name: "Last Thursday", at: start + hour })
  for (const change of [
    { occurrence_end: iso(start) },
    { doors_at: iso(start + minute) },
    { doors_at: iso(start - 7 * hour) },
    { liked_set: { ...set, confirmed: false } },
    { liked_set: { ...set, interest_verified: false } },
    { liked_set: { ...set, at: iso(start + 3 * hour) } },
    { liked_set: { ...set, at: iso(start - minute) } },
    { occurrence_end: undefined },
  ]) {
    events([listing, { ...listing, title: "Unreliable", ...change }])
    const partial = await sources.listings(now, signal)
    assert.equal(partial.complete, false)
    assert.deepEqual(
      partial.stories.map((x) => x.event!.title),
      ["Courtyard"],
    )
  }
})
