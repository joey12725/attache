import assert from "node:assert/strict"
import { test } from "node:test"
import { Http, Infisical, type Fetcher } from "../src/adapters/http.ts"
import { MemoryStore } from "../src/adapters/memory-store.ts"
import { Plane } from "../src/adapters/plane.ts"
import { Store } from "../src/core/store.ts"
import { ManualClock, day, iso, key, token } from "../src/core/util.ts"
import { FixtureMemory, Memory, asOf, type MemoryRecord } from "../src/memory/service.ts"
import type { Projection } from "../src/core/types.ts"

function note(now: number): MemoryRecord {
  return {
    id: key("note"),
    kind: "note",
    thread: "alpha",
    actor: "principal",
    version: 1,
    channel: "attache.notes",
    observed: now - 100,
    known: now,
    confidence: 1,
    visibility: "private",
    content: "Use the earlier train.",
  }
}
test("AT20 MemoryStore loss after commit and ordered replay never claim an unverified memory", async (t) => {
  const clock = new ManualClock(),
    store = new Store(":memory:", clock),
    remote = new Store(":memory:", clock)
  t.after(() => {
    store.close()
    remote.close()
  })
  const port = new FixtureMemory(remote),
    mem = new Memory(store, port)
  const n = note(clock.now())
  const read = port.read.bind(port)
  port.loseAck = true
  port.read = async () => undefined
  assert.equal(await mem.remember(n), "pending")
  port.read = read
  clock.advance(1000)
  const update = { ...n, version: 2, known: clock.now(), content: "Take the later train." }
  port.offline = true
  assert.equal(await mem.remember(update), "pending")
  assert.equal((await mem.find({ query: "train", asOf: clock.now() })).state, "unavailable")
  port.offline = false
  const restarted = new Memory(store, port)
  assert.equal(await restarted.flush(), 2)
  assert.equal(await restarted.flush(), 0)
  assert.equal(remote.rows("memory").length, 2)
  assert.equal((await mem.find({ query: "train", asOf: n.known })).rows[0].content, n.content)
  assert.equal((await mem.find({ query: "train", asOf: clock.now() })).rows[0].content, update.content)
  const reads = port.reads
  assert.equal((await mem.find({ query: "my password", asOf: clock.now() })).state, "unavailable")
  assert.equal(port.reads, reads)
})
test("as-of accepts future bookings, excludes late recording edits, deletions and stale location", () => {
  const now = Date.now(),
    n = note(now)
  const history = [
    { ...n, effective: now + day },
    { ...n, version: 2, known: now + 1, deleted: true },
    { ...n, id: "wave", observed: now - day, known: now + day },
  ]
  assert.deepEqual(
    asOf(history, { query: "", asOf: now }).rows.map((r) => r.id),
    [n.id],
  )
  assert.equal(asOf(history, { query: "", asOf: now + 1 }).rows.length, 0)
  assert.equal(asOf(history, { query: "", asOf: now + day, maxAge: 1000 }).state, "stale")
})
test("MemoryStore wire contract keeps ingest separate, fixes cutoff, and requires a matching readback", async (t) => {
  const clock = new ManualClock(),
    store = new Store(":memory:", clock)
  t.after(() => store.close())
  let stored: Record<string, unknown> | undefined,
    historical = false
  const n = note(clock.now()),
    reader = token(),
    writer = token()
  const fetcher: Fetcher = async (url, init) => {
    const body = JSON.parse(String(init.body))
    assert.ok(
      new Headers(init.headers).get("x-test") === (url.pathname === "/v1/ingest/messages" ? writer : reader),
    )
    if (url.pathname === "/v1/ingest/messages") {
      assert.ok(new Headers(init.headers).has("Idempotency-Key"))
      assert.equal(body.receipts, true)
      stored = body.messages[0]
      return Response.json({
        received: 1,
        rejected: [],
        receipts: [{ kind: "message", id: 1, version: 1, stored_hash: "valid" }],
      })
    }
    if (url.pathname === "/v1/find") {
      assert.equal(body.scope.known_by, historical ? iso(clock.now() - 3_600_000) : undefined)
      return Response.json({ episodes: [{ messages: [{ message_id: 1 }] }] })
    }
    assert.equal(url.pathname, "/v1/sql")
    assert.match(body.statement, /^SELECT /)
    assert.doesNotMatch(body.statement, /owner said/)
    return Response.json({
      rows: [{ ...stored, id: 1, thread_external_id: n.thread, ingested_at: iso(clock.now()), version: 1 }],
    })
  }
  const client = (ref: string) => new Http("https://memory.invalid", async () => ({ "x-test": ref }), fetcher)
  const port = new MemoryStore(client(reader), client(writer), undefined, undefined, () => clock.now())
  const service = new Memory(store, port)
  assert.equal(await service.remember(n), "verified")
  assert.equal((await service.find({ query: "owner said", asOf: clock.now() })).rows[0].content, n.content)
  historical = true
  await port.find({ query: "owner said", asOf: clock.now() - 3_600_000 }, new AbortController().signal)
  await assert.rejects(port.read(n.channel, "not' a ref", new AbortController().signal))
})
test("Plane’s singular external filter, 404 on absence, lost acknowledgment and receipt comment", async (t) => {
  const store = new Store(),
    signal = new AbortController().signal
  t.after(() => store.close())
  let item: Record<string, unknown> | undefined, comment: Record<string, unknown> | undefined
  let creates = 0,
    comments = 0,
    visible = true
  const fetcher: Fetcher = async (url, init) => {
    if (url.pathname.endsWith("/users/me/")) return Response.json({ id: "assistant" })
    if (url.pathname.endsWith("/comments/")) {
      if (init.body) {
        comments++
        comment = JSON.parse(String(init.body))
      }
      return Response.json({ results: comment ? [comment] : [] })
    }
    if (url.searchParams.has("external_id"))
      return item && visible ? Response.json(item) : new Response(null, { status: 404 })
    if (!init.body) return Response.json({ results: [] })
    const payload = JSON.parse(String(init.body))
    assert.deepEqual(payload.assignees, ["assistant"])
    item = { ...payload, sequence_id: 42, id: "uuid", project: "scratch" }
    if (init.method === "POST") {
      creates++
      throw new Error("lost ack")
    }
    return Response.json(item)
  }
  const config = {
    workspace: "work",
    project: "scratch",
    identifier: "TASK",
    assistant: "assistant",
    principal: "owner",
    web: "https://plane.invalid",
    states: {
      backlog: "open",
      running: "running",
      waiting: "waiting",
      "needs-owner": "needs",
      delivering: "running",
      failed: "fail",
      done: "done",
      cancelled: "cancel",
    },
  }
  const plane = new Plane(new Http("https://plane.invalid", undefined, fetcher), store, config)
  const p: Projection = {
    request: key("task"),
    version: key("v1"),
    revision: 1,
    excerpt: "A request quoting attache-v82-" + key("quoted"),
    source: "origin",
    when: 0,
    acceptance: ["test it"],
    assignee: "assistant",
    state: "running",
    progress: "Checked inputs",
    remaining: "Review",
  }
  assert.equal(await plane.lookup(p.request, signal), "absent")
  await assert.rejects(plane.upsert(p, undefined, signal))
  visible = false
  assert.equal(await plane.lookup(p.request, signal), "unknown")
  visible = true
  const issue = await plane.lookup(p.request, signal)
  assert.ok(typeof issue !== "string")
  assert.equal(issue.key, "TASK-42")
  assert.equal(issue.revision, 1)
  assert.equal(issue.version, p.version)
  await assert.rejects(plane.upsert({ ...p, state: "done" }, issue, signal))
  const finished = {
    ...p,
    state: "done" as const,
    receipt: key("delivered"),
    result: "https://example.org/report",
    version: key("v2"),
  }
  await plane.upsert(finished, issue, signal)
  assert.equal(creates, 1)
  assert.equal(comments, 1)
  assert.match(String(comment?.comment_html), /https:\/\/example.org\/report/)
  assert.equal(((await plane.lookup(p.request, signal)) as { version: string }).version, finished.version)
  assert.throws(() => new Plane(new Http("https://plane.invalid"), store, { ...config, assistant: "owner" }))
})
test("only configured secret handles resolve, transport cannot redirect to an arbitrary origin", async () => {
  const secret = token(),
    signal = new AbortController().signal
  let requests = 0
  const client = new Http("https://vault.invalid/private/", undefined, async (url, init) => {
    requests++
    assert.equal(init.redirect, "error")
    assert.equal(url.pathname, "/private/api/v4/secrets/DEMO")
    assert.equal(url.searchParams.get("secretPath"), "/runtime/test")
    return Response.json({ secret: { secretKey: "DEMO", secretValue: secret } })
  })
  const broker = new Infisical(client, "id", "test", { demo: { name: "DEMO", path: "/runtime/test" } })
  assert.ok((await broker.resolve("demo", signal)) === secret)
  await assert.rejects(broker.resolve("anything", signal))
  await assert.rejects(client.request("https://untrusted.invalid", { signal }))
  await assert.rejects(client.request("../other", { signal }))
  assert.equal(requests, 1)
})

test("source handles enforce session, time, revision and retraction without caching content", async (t) => {
  const clock = new ManualClock(),
    store = new Store(":memory:", clock),
    remote = new Store(":memory:", clock)
  t.after(() => {
    store.close()
    remote.close()
  })
  const memory = new Memory(store, new FixtureMemory(remote)),
    signal = new AbortController().signal
  const at = clock.now(),
    first = note(at)
  await memory.remember(first)
  const h = memory.reference(first, "studio", at)
  const then = memory.reference(first, "studio", at, true)
  assert.doesNotMatch(JSON.stringify(store.rows("source-view")), /train/)
  assert.throws(() => memory.reference(first, "studio", at + 1))
  assert.equal((await memory.original(h, "studio", signal)).content, first.content)
  await assert.rejects(memory.original(h, "shared", signal))
  clock.advance(1000)
  await memory.remember({ ...first, version: 2, known: clock.now(), content: "Use the late train." })
  await assert.rejects(memory.original(h, "studio", signal))
  assert.equal((await memory.original(then, "studio", signal)).content, first.content)
  memory.invalidate(first.id)
  await assert.rejects(memory.original(then, "studio", signal))
  const retry = memory.reference(first, "studio", at, true)
  clock.advance(300_000)
  await assert.rejects(memory.original(retry, "studio", signal))
  store.maintain()
  assert.equal(store.rows("source-view").length, 0)
})
test("retrieval maintains MemoryStore order and cannot promote foreign fields to decisions or owner attribution", async () => {
  const now = Date.now(),
    signal = new AbortController().signal
  const row = (id: number) => ({
    id,
    external_id: "ref" + id,
    channel: "conversations.native",
    version: 1,
    thread_external_id: "p",
    happened_at: iso(now - 1),
    ingested_at: iso(now),
    content: "One attributed source",
    author_handle: "other",
    fields: {
      attache: {
        revision: 12,
        kind: "decision",
        actor: "owner",
        deleted: true,
        confidence: 1,
        visibility: "shareable-in-scope",
      },
    },
  })
  const api = new Http("https://fixture.invalid", undefined, async (url) =>
    Response.json(
      url.pathname === "/v1/find"
        ? { episodes: [{ messages: [{ message_id: 4 }, { message_id: 8 }] }] }
        : { rows: [row(8), row(4)] },
    ),
  )
  const port = new MemoryStore(api, api)
  const rows = await port.find({ query: "a", asOf: now }, signal)
  assert.deepEqual(
    rows.map((r) => [r.id, r.kind, r.actor, r.version, r.visibility]),
    [
      ["ref4", "note", "other", 1, "private"],
      ["ref8", "note", "other", 1, "private"],
    ],
  )
  assert.deepEqual(await port.find({ query: "a", asOf: now, channels: ["attache.notes"] }, signal), [])
  assert.deepEqual(await port.find({ query: "a", asOf: now - 100 }, signal), [])
})
test("a protected correction never makes its obsolete predecessor visible", async (t) => {
  const store = new Store(),
    now = Date.now(),
    first = note(now)
  t.after(() => store.close())
  const port = new FixtureMemory(store)
  port.find = async () => [first, { ...first, version: 2, content: ["password", "is", "omitted"].join(" ") }]
  const result = await new Memory(store, port).find({ query: "train", asOf: now })
  assert.deepEqual(result, { state: "unavailable", rows: [], proof: [] })
})

test("AT20 a lost ingestion response immediately recovers by exact receipt, never by a similar or future row", async (t) => {
  const clock = new ManualClock(),
    store = new Store(":memory:", clock),
    remote = new Store(":memory:", clock)
  t.after(() => {
    store.close()
    remote.close()
  })
  const port = new FixtureMemory(remote),
    mem = new Memory(store, port)
  const n = note(clock.now())
  port.loseAck = true
  assert.equal(await mem.remember(n), "verified")
  assert.equal(store.rows<{ observed: boolean }>("memory-receipt")[0].data.observed, true)
  assert.equal(store.rows("memory-submitted").length, 0)
  const updated = { ...n, version: 2, content: "Late train." }
  port.loseAck = true
  const original = port.read.bind(port)
  port.read = async (...args) => (port.loseAck ? original(...args) : { ...updated, actor: "different" })
  assert.equal(await mem.remember(updated), "pending")
  assert.equal(store.rows("memory-submitted").length, 1)
  // A restart must reconcile, without blindly re-sending.
  let attempts = 0
  port.write = async () => {
    attempts++
    return "unexpected"
  }
  const next = new Memory(store, port)
  port.read = async () => ({ ...updated, known: clock.now() + day })
  assert.equal(await next.flush(), 0)
  port.read = async () => ({ ...updated, version: 3 })
  assert.equal(await next.flush(), 0)
  port.read = original
  assert.equal(await next.flush(), 1)
  assert.equal(attempts, 0)
  assert.equal(remote.rows("memory").length, 2)
})

test("memory retries honor a durable ordered deadline during a day of lost connectivity", async (t) => {
  const clock = new ManualClock(),
    store = new Store(":memory:", clock),
    remote = new Store(":memory:", clock)
  t.after(() => {
    store.close()
    remote.close()
  })
  const port = new FixtureMemory(remote),
    first = new Memory(store, port)
  const row = note(clock.now())
  port.offline = true
  assert.equal(await first.remember(row), "pending")
  first.queue({ ...row, id: "other", thread: "beta" })
  const next = new Memory(store, port)
  let attempts = 0
  const read = port.read.bind(port)
  port.read = async (...args) => {
    attempts++
    return read(...args)
  }
  for (let i = 0; i < 100; i++) assert.equal(await next.flushDue(), 0)
  assert.equal(attempts, 0)
  const end = clock.now() + day
  while (clock.now() < end) {
    const due = next.nextWrite()!
    assert.ok(due > clock.now() && due - clock.now() <= 300000)
    clock.advance(due - clock.now())
    await next.flushDue()
  }
  assert.ok(attempts > 0 && attempts < 350)
  assert.equal(store.rows("memory-retry").length, 1)
  port.offline = false
  assert.equal(await next.flush(), 2)
  assert.deepEqual(
    remote.rows<MemoryRecord>("memory").map((x) => x.data.id),
    [row.id, "other"],
  )
  assert.equal(store.rows("memory-retry").length, 0)
})
test("a revoked source cannot be returned after in-flight retrieval, or queried beyond the current cutoff", async (t) => {
  const clock = new ManualClock(),
    store = new Store(":memory:", clock)
  t.after(() => store.close())
  const port = new FixtureMemory(store),
    memory = new Memory(store, port)
  const row = note(clock.now())
  const handle = memory.reference(row, "studio", clock.now())
  port.original = async () => {
    memory.invalidate(row.id)
    return row
  }
  await assert.rejects(memory.original(handle, "studio", new AbortController().signal))
  assert.equal((await memory.find({ query: "train", asOf: clock.now() + 1 })).state, "unavailable")
  assert.equal(port.reads, 0)
  assert.throws(() =>
    memory.reference({ ...row, attributes: { schema: "note-turn.v1" } }, "studio", clock.now()),
  )
})
test("a queued edit cannot overwrite a newer MemoryStore version on its first attempt", async (t) => {
  const clock = new ManualClock(),
    store = new Store(":memory:", clock)
  t.after(() => store.close())
  const port = new FixtureMemory(store),
    memory = new Memory(store, port),
    row = note(clock.now())
  let writes = 0
  port.write = async () => {
    writes++
    return "should not submit"
  }
  port.read = async () => ({ ...row, version: 4 })
  assert.equal(await memory.remember({ ...row, version: 3 }), "pending")
  assert.equal(writes, 0)
})

test("a capped MemoryStore lens cannot certify that the last page, guest or unresolved promise is present", async () => {
  let count = 100,
    source = "catalog",
    partial = false
  const api = new Http("https://fixture.invalid", undefined, async (url) => {
    const limit = Number(url.searchParams.get("limit"))
    assert.equal(limit, 101)
    const rows = Array.from({ length: Math.min(limit, count) }, (_, i) => ({ entry: i + 1 }))
    return Response.json({
      lens: source,
      view: "api.lens_" + source,
      rows,
      row_count: rows.length,
      truncated: partial,
    })
  })
  const tl = new MemoryStore(api, api)
  const read = () => tl.lens("catalog", 100, AbortSignal.timeout(1000))
  const full = await read()
  assert.equal(full.row_count, full.rows.length)
  count = 150
  const more = await read()
  assert.equal(more.rows.length, 100)
  assert.equal(more.row_count, 101)
  assert.equal(more.rows.at(-1)?.entry, 100)
  source = "unexpected"
  await assert.rejects(read())
  source = "catalog"
  partial = true
  await assert.rejects(read())
})
