import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fixture } from "../src/fixture/app.ts"
import { ManualClock, iso, minute, day, key } from "../src/core/util.ts"
import type { Context } from "../src/core/runtime.ts"
import { Http } from "../src/adapters/http.ts"
import { PersonalRecords } from "../src/adapters/personal.ts"
import { lifeTools, selectTools } from "../src/tools/life.ts"
import { registerMemory } from "../src/tools/daily.ts"
import { mirrorAllowed } from "../src/core/private-read.ts"
import { Registry } from "../src/tools/registry.ts"
import { Memory, type MemoryRecord } from "../src/memory/service.ts"
import { personalTurn } from "../src/surfaces/personal.ts"
import { parseSite } from "../src/ops/site.ts"
import { exampleSite } from "../src/fixture/site.ts"

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "attache-life-"))
  const clock = new ManualClock(Date.parse("2026-12-11T05:50:00Z")),
    f = fixture(dir, { clock, persist: false })
  t.after(() => {
    f.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const source = {
    rows: [] as object[],
    statements: [] as string[],
    truncated: false,
    age: 1,
    accuracy: 24,
    id: "person.example",
    state: "north_park",
    calls: 0,
  }
  const reader = new Http("https://records.invalid", undefined, async (url, args) => {
    assert.equal(url.pathname, "/v1/sql")
    source.statements.push(JSON.parse(String(args.body)).statement)
    return Response.json({ rows: source.rows, truncated: source.truncated })
  })
  const home = new Http("https://home.invalid", undefined, async (url, args) => {
    source.calls++
    assert.equal(url.pathname, "/api/states/person.example")
    assert.equal(args.method, "GET")
    return Response.json({
      entity_id: source.id,
      state: source.state,
      last_updated: iso(clock.now() - source.age),
      attributes: { latitude: 39, longitude: -99, gps_accuracy: source.accuracy, owner: "private metadata" },
    })
  })
  const records = new PersonalRecords(
    {
      tracker: "person.example",
      sources: ["balances", "visits", "places", "readiness", "transactions", "listening", "weather"],
    },
    reader,
    home,
    clock,
  )
  f.install.wiring.personal = records
  const reg = new Registry(f.store)
  lifeTools(reg, f.install.tasks, f.install.library, f.install.printing, records)
  const ctx = (text: string): Context => {
    const event = f.app.accept(f.world.turn(text))
    const run = f.app.inbox.get(event.request)!
    const fence = f.app.inbox.claim(run, minute)!
    return {
      run,
      fence,
      runtime: f.app,
      turn: f.app.inbox.source(run)!,
      signal: new AbortController().signal,
    }
  }
  return { ...f, records, clock, source, ctx, reg }
}
test("meal logs use the local date, survive a failed write, keep attribution and replace only the edited entry", async (t) => {
  const { clock, app, world, memory, install, store } = setup(t)
  const input = world.turn("Log lunch: soup and bread")
  const say = (text: string) => app.receive(world.turn(text))
  assert.equal((await app.receive(input)).state, "done")
  await app.receive(input)
  const edit = world.turn("Log lunch: soup and a roll", { message: input.message, revision: 2 })
  assert.equal((await app.receive(edit)).revision, 2)
  assert.equal((await say("What did I have for lunch?")).outcome?.text, "lunch · soup and a roll")
  clock.advance(15 * minute)
  assert.match((await say("Show my meals today")).outcome!.text, /couldn’t find/)
  assert.equal((await say("What did I eat yesterday?")).outcome!.text, "lunch · soup and a roll")
  memory.offline = true
  assert.equal((await say("Log yesterday’s dinner: shepherd’s pie")).state, "failed")
  assert.ok(store.rows("memory-pending").length > 0)
  memory.offline = false
  await install.memory.flush()
  assert.match(
    (await say("List my meals yesterday")).outcome!.text,
    /soup and a roll\ndinner · shepherd’s pie/,
  )
  const logs = world.db.rows<MemoryRecord>("memory").filter((x) => x.data.attributes?.category === "meal")
  assert.deepEqual(
    logs.map((x) => [x.data.version, x.data.attributes?.date, x.data.actor]),
    [
      [1, "2026-12-10", "fixture:owner"],
      [2, "2026-12-10", "fixture:owner"],
      [1, "2026-12-10", "fixture:owner"],
    ],
  )
  assert.equal(
    (await app.receive(world.turn("Log snack: grapes", { source: "speaker", consent: false }))).state,
    "failed",
  )
  assert.equal(
    (await app.receive(world.turn("What did I eat yesterday?", { audience: "shared" }))).state,
    "failed",
  )
  assert.equal(
    world.db.rows<MemoryRecord>("memory").filter((x) => x.data.attributes?.category === "meal").length,
    3,
  )
})
test("an owner fix is on-demand. Old, future, imprecise and misbound tracker readings are never presented as current", async (t) => {
  const { app, world, source, ctx, records, install } = setup(t)
  const ask = () => app.receive(world.turn("Where am I?"))
  const a = await ask()
  assert.equal(a.outcome!.text, "north park · just now")
  assert.doesNotMatch(JSON.stringify(a.outcome), /private metadata|-99/)
  assert.equal((await app.receive(world.turn("Where am I?", { audience: "shared" }))).state, "failed")
  assert.equal(source.calls, 1)
  source.age = 6 * minute
  assert.equal((await ask()).state, "failed")
  source.age = -300
  assert.equal((await ask()).state, "failed")
  source.age = 0
  source.accuracy = 800
  assert.equal((await ask()).state, "failed")
  source.accuracy = 10
  source.id = "person.different"
  assert.equal((await ask()).state, "failed")
  source.id = "person.example"
  source.state = "unavailable"
  assert.equal((await ask()).state, "failed")
  assert.equal(await personalTurn(ctx("Where was the paper?"), install.memory, records), undefined)
})
test("typed personal readings omit raw fields, identify stale and partial coverage, and bind both cutoffs", async (t) => {
  const { source, clock, records } = setup(t),
    signal = new AbortController().signal
  const now = clock.now()
  const row = {
    external_id: "private id",
    channel: "simplefin.accounts",
    happened_at: iso(now - 1),
    version: 2,
    ingested_at: iso(now - 1),
    fields: {
      account_name: "Chequing 987654",
      currency: "USD",
      balance: 150,
      available_balance: 92,
      balance_date: iso(now - 2 * day),
      holdings: "unrelated data",
    },
  }
  source.rows = [row]
  const result = await records.read({ source: "balances" }, signal)
  assert.equal(result.state, "stale")
  assert.equal(result.rows[0].values.balance, 150)
  assert.equal(result.rows[0].values.available_balance, 92)
  assert.doesNotMatch(JSON.stringify(result), /unrelated data|private id|987654/)
  assert.doesNotMatch(source.statements[0], /holdings|payload|account_id|SELECT \*/)
  assert.match(source.statements[0], /api\.message_versions/)
  source.rows = [{ ...row, fields: { ...row.fields, currency: null } }]
  assert.equal((await records.read({ source: "balances" }, signal)).state, "partial")
  source.rows = [row]
  await assert.rejects(records.read({ source: "balances", knownBy: now - 2 }, signal), /partial/)
  await assert.rejects(records.read({ source: "balances", until: now + 2 }, signal), /bad-input/)
  await assert.rejects(records.read({ source: "sleep" }, signal), /missing-capability/)
  source.rows = []
  source.truncated = true
  assert.equal((await records.read({ source: "balances" }, signal)).state, "partial")
  source.truncated = false
  assert.equal((await records.read({ source: "balances" }, signal)).state, "empty")
  source.rows = [{ ...row, channel: "health.oura.daily", fields: { readiness_score: 78, steps: 3000 } }]
  assert.equal((await records.read({ source: "readiness" }, signal)).rows[0].values.steps, 3000)
  await assert.rejects(records.read({ source: "visits" }, signal), /partial/)
  assert.throws(() =>
    parseSite({ ...exampleSite(), personal: { tracker: "sensor.random", sources: ["balances"] } }),
  )
})
test("tool exposure and dispatch both check current intent, available bindings, model and audience", async (t) => {
  const { reg, source, ctx } = setup(t)
  const plain = ctx("What is macrame?")
  const scope = {
    model: "sol" as const,
    allowed: new Set(["personal", "work", "library"]),
    audience: "owner",
    surface: "discord" as const,
  }
  assert.ok(!selectTools(reg, plain).includes("personal_records"))
  assert.ok(!selectTools(reg, plain).includes("location_now"))
  assert.equal(
    (await reg.dispatch("personal_records", { source: "balances" }, plain, scope)).state,
    "bad-input",
  )
  assert.equal((await reg.dispatch("location_now", {}, plain, scope)).state, "auth")
  assert.equal(source.statements.length + source.calls, 0)
  const check = ctx("Can I see my bank balance?")
  assert.ok(!selectTools(reg, check).includes("personal_records"))
  assert.equal(selectTools(reg, ctx("Show my readiness"))[0], "personal_records")
  assert.equal(reg.schemas({ ...scope, audience: "shared" }).length, 0)
  assert.equal(reg.schemas({ ...scope, model: "fallback" }).length, 0)
  assert.equal((await reg.dispatch("personal_records", { source: "readiness" }, check, scope)).state, "auth")
  assert.equal(
    (await reg.dispatch("personal_records", { source: "balances" }, check, scope)).state,
    "bad-input",
  )
  assert.equal(
    (await reg.dispatch("personal_records", { source: "transactions" }, check, scope)).state,
    "bad-input",
  )
  assert.equal(source.statements.length, 0)
  assert.equal((await reg.dispatch("search_work", { query: "" }, check, scope)).state, "empty")
  const library = await reg.dispatch(
    "library_status",
    { item: { kind: "movie", title: "Local Sky", year: 2010 } },
    check,
    scope,
  )
  assert.equal(library.state, "success")
  assert.equal(JSON.parse(library.observation).state, "missing")
})
test("an apparently successful write with a different actor, visibility, attributes or deletion cannot release a queued memory", async (t) => {
  const { store, clock } = setup(t)
  const record: MemoryRecord = {
    channel: "attache.notes",
    thread: "local",
    actor: "principal",
    visibility: "private",
    confidence: 1,
    version: 1,
    content: "Meal · dinner",
    known: clock.now(),
    observed: clock.now(),
    kind: "note",
    id: key("demo"),
    attributes: { category: "meal" },
  }
  let change: Partial<MemoryRecord> = {}
  const mem = new Memory(store, {
    write: async () => key("proof"),
    read: async () => ({ ...record, ...change }),
    find: async () => [],
  })
  for (const mismatch of [
    { actor: "other" },
    { visibility: "owner-renderable" },
    { deleted: true },
    { attributes: { category: "other" } },
  ] as const) {
    change = mismatch
    assert.equal(await mem.remember(record), "pending")
  }
  change = { known: clock.now() + 100 }
  assert.equal(await mem.remember(record), "pending")
  clock.advance(100)
  assert.equal(await mem.remember(record), "verified")
  await assert.rejects(mem.remember({ ...record, deleted: true }), /conflict/)
})

test("a current fix is delivered without a new location history, unrelated prompt, glasses mirror or stale retry", async (t) => {
  const { app, world, store, source, clock, install } = setup(t)
  source.state = "not_home"
  const result = await app.receive(world.turn("Where am I?"))
  assert.match(result.outcome!.text, /39\.0000, -99\.0000/)
  assert.equal(mirrorAllowed(result), false)
  assert.equal(store.rows("history").length, 0)
  assert.equal(store.rows("memory-pending").length, 0)
  assert.equal(store.rows("pending-mirror").length, 0)
  assert.equal(store.rows("prepared").length, 0)
  await install.memory.flush()
  assert.equal(world.db.rows("memory").length, 0)
  source.age = 5 * minute - 100
  world.transport.drop = 1
  const held = await app.receive(world.turn("Where am I now?"))
  assert.equal(held.state, "delivering")
  clock.advance(16_000)
  await app.tick()
  const replacement = world.transport.messages(held.id)
  assert.equal(replacement.length, 1)
  assert.match(replacement[0].text, /expired/)
  assert.doesNotMatch(replacement[0].text, /39\.0000|99\.0000/)
  clock.advance(5 * minute)
  app.retention.sweep()
  assert.equal(app.inbox.get(result.id)?.outcome, undefined)
  assert.ok(app.inbox.get(result.id)?.proof)
  for (const bucket of ["inbox", "outbox", "history", "run", "memory-pending", "result-event", "spill"]) {
    assert.doesNotMatch(JSON.stringify(store.rows(bucket)), /39\.0000|99\.0000/, bucket)
  }
})

test("a T3 device can retrieve its requested answer, but reopening the session omits the earlier fix", async (t) => {
  const { install, app, clock } = setup(t)
  const client = { id: "laptop", project: "personal", environment: "local", role: "device" as const }
  const job = install.jobs.submit(client, { id: "one", text: "Where am I?", session: "day" })
  await app.process(install.jobs.get(client, job.id).request)
  const now = install.jobs.status(client, job.id)
  assert.match(now.text!, /north park/)
  assert.deepEqual(install.jobs.history(client, "day"), [])
  clock.advance(5 * minute)
  app.retention.sweep()
  const later = install.jobs.status(client, job.id)
  assert.deepEqual(later.events, [])
  assert.equal(later.text, undefined)
})

test("where does not imply a location lookup. A personal visit can reveal its name without raw coordinates or home address", async (t) => {
  const { reg, ctx, source, clock } = setup(t)
  const scope = {
    model: "sol" as const,
    allowed: new Set(["personal"]),
    audience: "owner",
    surface: "discord" as const,
  }
  for (const prompt of [
    "Where did Einstein teach?",
    "Where are the instructions?",
    "Is this address valid?",
    "Find an event venue for me",
  ]) {
    const question = ctx(prompt)
    assert.ok(!selectTools(reg, question).includes("personal_records"))
    for (const name of ["visits", "places"])
      assert.equal((await reg.dispatch("personal_records", { source: name }, question, scope)).state, "auth")
  }
  assert.equal(source.calls + source.statements.length, 0)
  source.rows = [
    {
      channel: "location.history",
      external_id: "local",
      version: 1,
      happened_at: iso(clock.now() - minute),
      ingested_at: iso(clock.now()),
      fields: {
        latitude: 39.125,
        longitude: -99.351,
        address: "Private lane",
        place_name: "North park",
        record_type: "stay",
        accuracy_meters: 32,
      },
    },
  ]
  const history = ctx("Where was I an hour ago?")
  const result = await reg.dispatch("personal_records", { source: "visits" }, history, scope)
  assert.equal(result.state, "success")
  assert.match(result.observation, /North park/)
  assert.doesNotMatch(result.observation, /latitude|longitude|39\.125|-99\.351|Private lane/)
  const nearby = await reg.dispatch("location_now", {}, ctx("What's near me?"), scope)
  assert.equal(nearby.state, "success")
  assert.doesNotMatch(nearby.observation, /latitude|longitude/)
  const exact = await reg.dispatch("location_now", {}, ctx("Where am I? Give me the GPS coordinates."), scope)
  assert.match(exact.observation, /"latitude":39/)
})

test("semantic search and a reopened generic reference cannot bypass dedicated financial, health, mail and location readers", async (t) => {
  const { ctx, install, memory, reg, clock, store } = setup(t)
  registerMemory(reg, install.memory)
  const scope = {
    model: "sol" as const,
    allowed: new Set(["memory"]),
    audience: "owner",
    surface: "discord" as const,
  }
  const ask = ctx("Search for lunch")
  const rows = [
    "simplefin.transactions",
    "location.history",
    "health.oura.daily",
    "email.message",
    "imap.message",
    "attache.notes",
  ]
  for (const channel of rows) {
    const row: MemoryRecord = {
      channel,
      id: key(channel),
      version: 1,
      visibility: "private",
      thread: "private",
      kind: "note",
      observed: clock.now(),
      known: clock.now(),
      actor: "owner",
      confidence: 1,
      content: channel === "attache.notes" ? "Lunch notes" : "Lunch hidden payload",
    }
    await memory.write(row, row.id)
    if (channel === "attache.notes") continue
    assert.equal(
      (await reg.dispatch("find", { query: "lunch", channels: [channel] }, ask, scope)).state,
      "auth",
    )
    const ref = install.memory.reference(row, ask.run.session, clock.now(), false)
    assert.equal((await reg.dispatch("original", { ref }, ask, scope)).state, "auth")
    store.remove("source-view", ref)
  }
  const result = await reg.dispatch("find", { query: "lunch" }, ask, scope)
  assert.equal(result.state, "success")
  assert.match(result.observation, /Lunch notes/)
  assert.doesNotMatch(result.observation, /hidden payload/)
  assert.equal(store.rows("source-view").length, 1)
})

test("long protected results can be paged only by the revision that asked, and expire within five minutes", async (t) => {
  const { reg, ctx, source, clock } = setup(t)
  const scope = {
    model: "sol" as const,
    allowed: new Set(["personal"]),
    audience: "owner",
    surface: "discord" as const,
  }
  const ask = ctx("Show my recent visits")
  source.rows = Array.from({ length: 45 }, (_, i) => ({
    channel: "location.history",
    external_id: "item" + i,
    version: 1,
    happened_at: iso(clock.now() - minute),
    ingested_at: iso(clock.now()),
    fields: { place_name: "a".repeat(200), record_type: "stay" },
  }))
  const result = await reg.dispatch("personal_records", { source: "visits", limit: 50 }, ask, scope)
  assert.ok(result.spill)
  const read = (id: string, revision: number) =>
    reg.spill(result.spill!, ask.run.session, 12000, id, revision)
  assert.ok(read(ask.run.id, 1).text.length > 0)
  assert.throws(() => read("other", 1))
  assert.throws(() => read(ask.run.id, 2))
  clock.advance(5 * minute)
  assert.throws(() => read(ask.run.id, 1))
})
