import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Http, type Fetcher } from "../src/adapters/http.ts"
import { canonical, fuse, FusedSearch, Octen, type Evidence } from "../src/adapters/octen.ts"
import { ComposioConnect, ConnectTools, connectHttp, errorText } from "../src/adapters/composio-connect.ts"
import { EffectGate } from "../src/lab/effects.ts"
import { connectRanks, fusedSearchTool, registerConnectTools } from "../src/lab/connect-tools.ts"
import { labToolOrder } from "../src/lab/tools.ts"
import { Fault } from "../src/core/util.ts"

const signal = () => AbortSignal.timeout(2000)
const json = (v: unknown, type = "application/json") =>
  new Response(typeof v === "string" ? v : JSON.stringify(v), {
    status: 200,
    headers: { "content-type": type },
  })
function gateFor(t: { after: (fn: () => void) => void }, allow: string[] = []) {
  const d = mkdtempSync(join(tmpdir(), "attache-connect-"))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  return { gate: new EffectGate({ dir: d, session: "s", allow }), dir: d }
}
const lines = (file: string) =>
  readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))

// ---- Octen ----
function octenWith(reply: (body: Record<string, unknown>, path: string) => unknown, cap = 0.01) {
  const sent: { path: string; body: Record<string, unknown>; key?: string }[] = []
  const fetcher: Fetcher = async (url, init) => {
    const body = JSON.parse(String(init.body))
    sent.push({ path: url.pathname, body, key: (init.headers as Record<string, string>)["x-api-key"] })
    return json(reply(body, url.pathname))
  }
  const spends: number[] = []
  const octen = new Octen(
    new Http("https://api.octen.ai", async () => ({ "x-api-key": "k" }), fetcher),
    cap,
    (u) => spends.push(u),
  )
  return { octen, sent, spends }
}
const page = (url: string, extra: Record<string, unknown> = {}) => ({
  title: "T " + url,
  url,
  highlight: "h",
  full_content: "full text of " + url,
  time_published: "2026-12-01T00:00:00Z",
  ...extra,
})

test("Octen sends the key header, asks for highlights and free full text, and keeps only public pages", async () => {
  const { octen, sent, spends } = octenWith(() => ({
    code: 0,
    data: {
      results: [
        page("https://example.com/a"),
        page("http://10.0.0.1/admin"),
        page("https://example.com/b", { full_content: "api_key: " + "x".repeat(12) }),
      ],
    },
  }))
  const r = await octen.search("node lts release", { count: 8 }, signal())
  assert.equal(sent[0].path, "/search")
  assert.equal(sent[0].key, "k")
  assert.deepEqual(sent[0].body.full_content, { enable: true, max_tokens: 1600 })
  assert.equal(sent[0].body.count, 8)
  assert.deepEqual(
    r.hits.map((h) => h.url),
    ["https://example.com/a", "https://example.com/b"],
  )
  assert.equal(r.hits[0].excerpt, "full text of https://example.com/a")
  assert.equal(r.hits[0].published, "2026-12-01")
  // A page carrying a credential keeps its link but not its text.
  assert.equal(r.hits[1].excerpt, undefined)
  assert.deepEqual(spends, [0.001])
})

test("Octen news costs more, and the session cap refuses the call before it is sent", async () => {
  const { octen, sent } = octenWith(() => ({ code: 0, data: { results: [] } }), 0.004)
  await octen.search("fed rates", { kind: "news" }, signal())
  assert.equal(sent[0].path, "/news-search")
  assert.equal(octen.spent, 0.003)
  await assert.rejects(
    octen.search("fed rates", { kind: "news" }, signal()),
    (e: Fault) => e.code === "quota",
  )
  assert.equal(sent.length, 1)
  await assert.rejects(octen.search("my password reset", {}, signal()), (e: Fault) => e.code === "auth")
})

test("an Octen business error is not reported as results", async () => {
  const { octen } = octenWith(() => ({ code: 500, msg: "boom" }))
  await assert.rejects(octen.search("anything here", {}, signal()), (e: Fault) => e.code === "partial")
})

test("fusion dedupes the same page across engines and lifts pages both found", () => {
  const a: Evidence[] = [
    { title: "A", url: "https://www.site.com/x/?utm_source=openai", snippet: "", engines: ["codex"] },
    { title: "B", url: "https://b.com/", snippet: "", engines: ["codex"] },
  ]
  const o: Evidence[] = [
    { title: "C", url: "https://c.com/", snippet: "c", excerpt: "C text", engines: ["octen"] },
    { title: "X", url: "https://site.com/x", snippet: "x", excerpt: "X text", engines: ["octen"] },
  ]
  assert.equal(canonical(a[0].url), canonical(o[1].url))
  const f = fuse([o, a])
  assert.deepEqual(
    f.map((e) => e.title),
    ["X", "C", "B"],
  )
  assert.deepEqual(f[0].engines, ["octen", "codex"])
  assert.equal(f[0].excerpt, "X text")
})

test("Octen first, Codex only when Octen fails; fused runs both", async () => {
  let codexCalls = 0
  const codex = {
    async search() {
      codexCalls++
      return {
        answer: "ans",
        sources: [{ url: "https://z.com/", title: "Z" }],
        searches: 1,
        model: "m",
        ref: "r",
      }
    },
  }
  const ok = octenWith(() => ({ code: 0, data: { results: [page("https://y.com/")] } }), 1)
  const s = new FusedSearch(ok.octen, codex, "octen")
  const r1 = await s.search("query words", {}, signal())
  assert.equal(codexCalls, 0)
  assert.equal(r1.answer, undefined)
  assert.equal(r1.engines.octen.state, "ok")
  const r2 = await s.search("query words", { mode: "fused" }, signal())
  assert.equal(codexCalls, 1)
  assert.equal(r2.answer, "ans")
  assert.deepEqual(
    r2.results.map((x) => x.url),
    ["https://y.com/", "https://z.com/"],
  )
  const broke = octenWith(() => ({ code: 500, msg: "down" }), 1)
  const r3 = await new FusedSearch(broke.octen, codex, "octen").search("query words", {}, signal())
  assert.equal(r3.engines.octen.state, "partial")
  assert.equal(r3.engines.codex.state, "ok")
  assert.equal(codexCalls, 2)
})

// ---- Composio Connect ----
type Item = { tool_slug: string; arguments: Record<string, unknown>; account?: string }
function connectWith(
  handle: (name: string, args: Record<string, unknown>) => { text: unknown; isError?: boolean },
) {
  const calls: { name: string; args: Record<string, unknown> }[] = []
  let key: string | undefined
  const fetcher: Fetcher = async (url, init) => {
    assert.equal(url.href, "https://connect.composio.dev/mcp")
    key = (init.headers as Record<string, string>)["x-consumer-api-key"]
    const m = JSON.parse(String(init.body))
    if (m.method === "initialize") return json({ jsonrpc: "2.0", id: m.id, result: { serverInfo: {} } })
    calls.push({ name: m.params.name, args: m.params.arguments })
    const out = handle(m.params.name, m.params.arguments)
    const payload = {
      jsonrpc: "2.0",
      id: m.id,
      result: { content: [{ type: "text", text: JSON.stringify(out.text) }], isError: !!out.isError },
    }
    return json("event: message\ndata: " + JSON.stringify(payload) + "\n\n", "text/event-stream")
  }
  const c = new ComposioConnect(
    new Http("https://connect.composio.dev/", async () => ({ "x-consumer-api-key": "ck" }), fetcher),
  )
  return { c, calls, key: () => key }
}
const ok = (data: unknown) => ({ response: { successful: true, data } })
const accounts = {
  successful: true,
  data: {
    results: {
      googlecalendar: {
        accounts: [
          { id: "gc_a", status: "active", is_default: true, alias: "me" },
          { id: "gc_b", status: "active", user_info: { summary: "Friends" } },
        ],
      },
      gmail: { accounts: [{ id: "gm_a", status: "active", user_info: { email: "a@example.com" } }] },
      spotify: { accounts: [{ id: "sp", status: "active" }] },
    },
  },
}
const calendars = (rows: unknown[]) => ok({ calendars: rows })
function world() {
  const created: Item[] = []
  const deleted: Item[] = []
  const conn = connectWith((name, args) => {
    if (name === "COMPOSIO_MANAGE_CONNECTIONS") return { text: accounts }
    const tools = args.tools as Item[]
    const results = tools.map((t) => {
      if (t.tool_slug === "GOOGLECALENDAR_LIST_CALENDARS")
        return t.account === "gc_a"
          ? calendars([{ id: "me", summary: "me", accessRole: "owner", primary: true }])
          : calendars([
              {
                id: "assistant",
                summary: "Scheduled by Attaché",
                accessRole: "owner",
                timeZone: "America/Menominee",
              },
              { id: "fr", summary: "Friends", accessRole: "owner" },
            ])
      if (t.tool_slug === "GOOGLECALENDAR_EVENTS_LIST")
        return t.arguments.calendarId === "fr"
          ? { response: { successful: false, data: { message: "Quota exceeded for quota metric" } } }
          : ok({
              items: [
                {
                  id: "e1",
                  status: "confirmed",
                  summary: "Dinner",
                  start: { dateTime: "2026-12-15T18:00:00-06:00" },
                  end: { dateTime: "2026-12-15T19:00:00-06:00" },
                  attendees: [{ self: true }, { email: "x" }],
                },
              ],
            })
      if (t.tool_slug === "GOOGLECALENDAR_CREATE_EVENT") {
        created.push(t)
        return ok({ id: "new1" })
      }
      if (t.tool_slug === "GOOGLECALENDAR_DELETE_EVENT") {
        deleted.push(t)
        return ok({})
      }
      if (t.tool_slug === "SPOTIFY_GET_PLAYBACK_STATE") return ok({})
      return { response: { successful: false, data: { message: "unexpected " + t.tool_slug } } }
    })
    const failed = results.some((r) => !r.response.successful)
    return { text: { successful: !failed, data: { results } }, isError: failed }
  })
  return { ...conn, tools: new ConnectTools(conn.c), created, deleted }
}

test("Connect reads all calendars in one batch per step and reports a failed one instead of hiding it", async () => {
  const w = world()
  const r = await w.tools.events({ from: "2026-12-15T00:00:00Z", to: "2026-12-16T00:00:00Z" }, signal())
  assert.equal(w.key(), "ck")
  assert.deepEqual(r.calendars, ["me", "Scheduled by Attaché", "Friends"])
  assert.equal(r.complete, false)
  assert.deepEqual(r.missing, ["Friends"])
  assert.equal(r.events.length, 2)
  assert.equal(r.events[0].guests, 1)
  const batch = w.calls.find(
    (c) => (c.args.tools as Item[] | undefined)?.[0]?.tool_slug === "GOOGLECALENDAR_EVENTS_LIST",
  )!
  assert.deepEqual(
    (batch.args.tools as Item[]).map((t) => t.account),
    ["gc_a", "gc_b", "gc_b"],
  )
})

test("calendar writes go only to the assistant's calendar, with no guests, and only this session's entries are deleted", async () => {
  const w = world()
  const r = await w.tools.createOnAssistant(
    { title: "Lab", start: "2026-12-20T15:00:00Z", end: "2026-12-20T15:15:00Z" },
    signal(),
  )
  assert.equal(r.id, "new1")
  const sent = w.created[0]
  assert.equal(sent.account, "gc_b")
  assert.equal(sent.arguments.calendar_id, "assistant")
  assert.deepEqual(sent.arguments.attendees, [])
  assert.equal(sent.arguments.send_updates, "none")
  assert.equal(sent.arguments.exclude_organizer, true)
  assert.equal(sent.arguments.visibility, "private")
  await assert.rejects(w.tools.deleteOnAssistant("someone-else", signal()), (e: Fault) => e.code === "auth")
  await w.tools.deleteOnAssistant("new1", signal())
  assert.equal(w.deleted[0].arguments.event_id, "new1")
  await assert.rejects(w.tools.deleteOnAssistant("new1", signal()), (e: Fault) => e.code === "auth")
})

test("a provider quota error surfaces as quota with Google's own words", async () => {
  assert.equal(
    errorText({
      message:
        '{"error":{"message":"The request cannot be completed because you have exceeded your \\u003ca\\u003equota\\u003c/a\\u003e."}}',
    }),
    "The request cannot be completed because you have exceeded your quota.",
  )
  const conn = connectWith(() => ({
    text: {
      successful: false,
      data: { results: [{ response: { successful: false, data: { message: "429 Too Many Requests" } } }] },
    },
    isError: true,
  }))
  await assert.rejects(
    conn.c.one({ tool: "GOOGLE_MAPS_TEXT_SEARCH", args: {} }, signal()),
    (e: Fault) => e.code === "quota",
  )
})

test("lab tools: invitations and mail go to the sink, other calendars are not written, playback needs the allowlist", async (t) => {
  const w = world()
  const { gate, dir } = gateFor(t)
  const tools = new Map<string, { execute: (q: unknown, ctx: unknown) => Promise<unknown> }>()
  const names = registerConnectTools(
    { register: (x: never) => tools.set((x as { name: string }).name, x) } as never,
    w.tools,
    gate,
  )
  assert.ok(names.includes("calendar_events") && names.includes("mail_send"))
  const ctx = { signal: signal(), run: { id: "r", text: "x" } }
  const call = (n: string, q: unknown) => tools.get(n)!.execute(q, ctx) as Promise<Record<string, unknown>>
  const invite = await call("calendar_add", {
    title: "Party",
    start: "2026-12-20T15:00:00Z",
    end: "2026-12-20T16:00:00Z",
    guests: ["friend@example.com"],
  })
  assert.equal(invite.verdict, "sink")
  const other = await call("calendar_add", {
    title: "Party",
    start: "2026-12-20T15:00:00Z",
    end: "2026-12-20T16:00:00Z",
    calendar: "Friends",
  })
  assert.equal(other.verdict, "sink")
  assert.equal(w.created.length, 0)
  const own = await call("calendar_add", {
    title: "Mine",
    start: "2026-12-20T15:00:00Z",
    end: "2026-12-20T16:00:00Z",
  })
  assert.equal(own.id, "new1")
  const mail = await call("mail_send", { to: ["a@example.com"], subject: "hi", body: "hello" })
  assert.equal(mail.sent, false)
  const play = await call("spotify_control", { action: "pause" })
  assert.equal(play.done, false)
  const receipts = lines(join(dir, "effects.jsonl")).map((r) => [r.tool, r.class, r.verdict])
  assert.deepEqual(receipts, [
    ["calendar_add", "CP", "sink"],
    ["calendar_add", "RIW", "sink"],
    ["calendar_add", "RIW", "allowed"],
    ["mail_send", "CP", "sink"],
    ["spotify_control", "PHY", "denied"],
  ])
})

test("the fused web_search tool lets web_read follow its links and ranks Composio tools by request words", async (t) => {
  const { gate } = gateFor(t)
  const { octen } = octenWith(() => ({ code: 0, data: { results: [page("https://y.com/")] } }), 1)
  const hits = new Map<string, Set<string>>()
  const tool = fusedSearchTool(new FusedSearch(octen, undefined), gate, hits)
  await (tool as unknown as { execute: (q: unknown, c: unknown) => Promise<unknown> }).execute(
    { query: "query words" },
    { signal: signal(), run: { id: "run1", text: "q" } } as never,
  )
  assert.ok(hits.get("run1")?.has("https://y.com/"))
  assert.equal(connectRanks.length, 5)
  const all = ["web_search", "calendar_events", "mail_search", "places", "route", "spotify", "youtube"]
  assert.deepEqual(labToolOrder("what's on my calendar tomorrow", all).slice(0, 1), ["calendar_events"])
  assert.ok(labToolOrder("any unread email from Delta?", all).includes("mail_search"))
  assert.ok(labToolOrder("how long to get to the airport with traffic", all).includes("route"))
  assert.ok(labToolOrder("what am I listening to on spotify", all).includes("spotify"))
})

test("connectHttp pins the Connect host", () => {
  assert.equal(connectHttp(async () => "k").base.href, "https://connect.composio.dev/")
  assert.throws(() => new ComposioConnect(new Http("https://evil.example/")))
})

test("the production Composio adapter runs its actions through Connect when bound to it", async () => {
  const { Composio } = await import("../src/adapters/communication.ts")
  const seen: Item[] = []
  const conn = connectWith((_name, args) => {
    const tools = args.tools as Item[]
    seen.push(...tools)
    return {
      text: {
        successful: true,
        data: {
          results: tools.map(() =>
            ok({
              items: [
                {
                  id: "e",
                  status: "confirmed",
                  summary: "Standup",
                  start: { dateTime: "2026-12-15T15:00:00Z" },
                  end: { dateTime: "2026-12-15T15:30:00Z" },
                },
              ],
            }),
          ),
        },
      },
    }
  })
  const zone = "America/Menominee"
  const c = new Composio(
    conn.c.api,
    {
      identity: "unused",
      version: "unused",
      mail: { work: "gmail_a" },
      calendars: [
        { name: "Owner", account: "googlecalendar_a", calendar: "primary", zone, role: "owner" },
        { name: "Friends", account: "googlecalendar_b", calendar: "primary", zone, role: "owner" },
        { name: "Attaché", account: "googlecalendar_b", calendar: "assistant-cal", zone, role: "assistant" },
      ],
    },
    { now: () => Date.parse("2026-12-15T00:00:00Z") },
  )
  assert.ok(c.connect)
  const cal = await c.calendar(
    Date.parse("2026-12-15T00:00:00Z"),
    Date.parse("2026-12-16T00:00:00Z"),
    signal(),
  )
  assert.equal(cal.complete, true)
  assert.equal(cal.events.length, 3)
  assert.deepEqual(
    seen.map((t) => [t.tool_slug, t.account, t.arguments.calendarId]),
    [
      ["GOOGLECALENDAR_EVENTS_LIST", "googlecalendar_a", "primary"],
      ["GOOGLECALENDAR_EVENTS_LIST", "googlecalendar_b", "primary"],
      ["GOOGLECALENDAR_EVENTS_LIST", "googlecalendar_b", "assistant-cal"],
    ],
  )
})
