import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fixture } from "../src/fixture/app.ts"
import { exampleSite } from "../src/fixture/site.ts"
import { companyExample } from "../src/fixture/shared-time.ts"
import { parseSite } from "../src/ops/site.ts"
import { ManualClock, day, iso, minute } from "../src/core/util.ts"
import { Http } from "../src/adapters/http.ts"
import { OpportunityReader } from "../src/adapters/opportunities.ts"
import { sourceAvailable, type SourceHealth } from "../src/discovery/source-health.ts"

const cfg = {
  channel: "community.interests",
  plugin: "community",
  source: "interests",
  seconds: 15,
  maxAgeMinutes: 2,
}
function setup(t: TestContext, config = cfg) {
  const root = mkdtempSync(join(tmpdir(), "attache-feeds-")),
    clock = new ManualClock()
  const f = fixture(root, { clock, persist: false })
  t.after(async () => {
    await f.app.drain()
    f.close()
    rmSync(root, { recursive: true, force: true })
  })
  const example = companyExample(f)
  const { install, app, world, store } = f,
    { radar } = install
  const catalog = [
    {
      name: config.channel,
      plugin: config.plugin,
      record_kind: "derived",
      is_outside: false,
      fields: [{ name: "opportunities", type: "json" }],
    },
  ]
  let captured = 0,
    replies = 0
  const build = (entries: unknown[] = [example.wish], version = 1) => {
    const through = clock.now()
    return {
      version,
      channel: config.channel,
      external_id: "current",
      ingested_at: iso(through),
      happened_at: iso(through),
      snapshot: {
        through,
        entries,
        count: entries.length,
        schema: 1,
        owner: radar.owner,
        source: config.source,
        complete: true,
      },
    }
  }
  const initial = build()
  const state = { catalog, rows: [initial], offline: false, truncated: false }
  const reader = new Http("https://memory.invalid", undefined, async (url, opts) => {
    if (url.pathname === "/v1/channels") {
      captured++
      return Response.json(state.catalog)
    }
    assert.equal(url.pathname, "/v1/sql")
    assert.equal(opts.method, "POST")
    const { statement, row_cap } = JSON.parse(String(opts.body))
    assert.equal(row_cap, 2)
    assert.match(statement, /^SELECT .*fields->'opportunities'/)
    assert.doesNotMatch(statement, /content|payload|raw|author|\*|;/)
    replies++
    if (state.offline) throw Error("disconnected")
    return Response.json({ rows: state.rows, truncated: state.truncated })
  })
  const bind = (feeds = [config]) => new OpportunityReader(radar, reader, feeds)
  const sync = bind()
  const ready = () => sourceAvailable(store, config.source)
  const proof = () => store.get<SourceHealth>("radar-link", config.source)!
  const read = async () => {
    clock.advance(15_000)
    await sync.poll()
    return ready()
  }
  const say = (s: string) => app.receive(world.turn(s))
  return {
    ...f,
    ...example,
    radar,
    bind,
    sync,
    ready,
    proof,
    state,
    read,
    say,
    build,
    initial,
    totals: () => [captured, replies],
    clock,
  }
}

test("a live MemoryStore observation combines with independent company and inventory. Losing contact also blocks follow-ups", async (t) => {
  const { cal, sync, ready, post, window, stock, totals, install, store, ask, say, state, read } = setup(t)
  const next = cal.find((c) => c.id === "next")!
  next.title = "Workshop"
  cal.splice(0, cal.length, next)
  await post("venues", [stock])
  await post("company", [window])
  assert.equal(ready(), false)
  await Promise.all([sync.poll(), sync.poll(), sync.poll()])
  await sync.poll()
  assert.deepEqual(totals(), [1, 1])
  assert.ok(ready())
  await install.poll()
  assert.equal(store.rows("shared-lead").length, 1)
  const offer = await ask()
  assert.match(offer.outcome!.text, /Robin wanted to play Moon Station/)
  assert.match((await say("How much for both of us?")).outcome!.text, /\$4/)
  state.offline = true
  assert.equal(await read(), false)
  assert.doesNotMatch((await say("How much for both of us?")).outcome!.text, /Cedar Hall|\$4/)
  await install.poll()
  assert.equal(store.rows("shared-lead").length, 0)
})

test("omissions, rollback and inconsistent versions suspend a whole source until a complete, verified read. A tombstone retires it", async (t) => {
  const { sync, state, ready, build, initial, read, store, proof, bind, wish, clock, post } = setup(t)
  await sync.poll()
  assert.ok(ready())
  const cursor = proof().cursor
  await assert.rejects(post("interests", [wish]), /auth/)
  const facts = () => store.rows<{ item: { display: string } }>("radar-fact").map((r) => r.data.item.display)
  assert.deepEqual(facts(), ["Robin"])
  state.rows = [build([], 2)]
  assert.equal(await read(), false)
  assert.equal(proof().cursor, cursor)
  assert.deepEqual(facts(), ["Robin"])
  state.rows = [build([{ ...wish, display: "Edited" }], 2)]
  assert.equal(await read(), false)
  state.rows = [build([{ ...wish, rev: 2, display: "R." }], 2)]
  assert.equal(await read(), true)
  assert.deepEqual(facts(), ["R."])
  state.rows = [initial]
  assert.equal(await read(), false)
  assert.deepEqual(facts(), ["R."])
  state.rows = [
    build([{ ref: wish.ref, rev: 3, kind: "remove", observed: clock.now(), known: clock.now() }], 3),
  ]
  assert.equal(await read(), true)
  assert.deepEqual(facts(), [])
  const reset = bind()
  assert.equal(ready(), false)
  await reset.poll()
  assert.ok(ready())
  bind([])
  assert.equal(ready(), false)
  assert.throws(() => bind([{ ...cfg, channel: "another.interests" }]), /conflict/)
})

test("a missing, foreign, stale, incomplete or duplicate proof cannot introduce a private record", async (t) => {
  const { read, initial, build, state, wish, store, clock } = setup(t)
  const { snapshot: s } = initial
  const bad = [
    [],
    [initial, initial],
    [{ ...initial, channel: "other.interests" }],
    [{ ...initial, external_id: "other" }],
    [{ ...initial, ingested_at: iso(clock.now() + day) }],
    [{ ...initial, snapshot: { ...s, owner: "another" } }],
    [{ ...initial, snapshot: { ...s, source: "company" } }],
    [{ ...initial, snapshot: { ...s, complete: false } }],
    [{ ...initial, snapshot: { ...s, count: 2 } }],
    [build([wish, wish])],
    [build([{ ...wish, known: clock.now() + minute }])],
    [build([wish, { ...wish, kind: "remove", ref: "foreign" }])],
  ]
  for (const rows of bad) {
    state.rows = rows
    assert.equal(await read(), false)
    assert.equal(store.rows("radar-fact").length, 0)
  }
  state.rows = [initial]
  assert.equal(await read(), false)
  state.rows = [build()]
  state.truncated = true
  assert.equal(await read(), false)
  state.truncated = false
  state.catalog[0].is_outside = true
  assert.equal(await read(), false)
  state.catalog[0].is_outside = false
  state.catalog[0].plugin = "wrong"
  assert.equal(await read(), false)
  state.catalog[0].plugin = cfg.plugin
  assert.ok(await read())
})

test("a source that goes dark during the fresh calendar read stops the old private offer before any write", async (t) => {
  const config = { ...cfg, channel: "studio.checks", source: "studio" }
  const { state, build, sync, ready, clock, radar, say, world, install, now } = setup(t, config)
  const scope = { scope: "making", occasion: "weekend" }
  const meta = { known: now, observed: now, expires: now + day, rev: 1 }
  const start = clock.now() + 2 * 60 * minute,
    end = start + 45 * minute
  radar.goal({
    ...scope,
    id: "maker",
    rev: 1,
    needs: ["desk", "time"],
    title: "Use the studio",
    checks: ["calendar:open"],
    hold: { title: "Make a bowl", minutes: 45 },
    deadline: now + day,
    benefit: 8,
    urgency: 2,
    effort: 1,
    attention: 1,
    alternative: 3,
  })
  radar.update("calendar", {
    cursor: "one",
    entries: [
      {
        ...meta,
        kind: "fact",
        ref: "slot",
        label: "you have 45 minutes free",
        offers: ["time"],
        opening: { ...scope, subject: "maker", start, end },
      },
      {
        ...meta,
        ...scope,
        kind: "check",
        ref: "time",
        subject: "maker",
        name: "calendar:open",
        state: "yes",
      },
    ],
  })
  radar.update("craft", {
    cursor: "one",
    entries: [{ ...meta, kind: "fact", ref: "supply", label: "the clay is ready", offers: ["clay"] }],
  })
  state.rows = [
    build([
      {
        ...meta,
        kind: "fact",
        ref: "space",
        label: "there is a workbench",
        offers: ["desk"],
        needs: ["clay"],
      },
    ]),
  ]
  await sync.poll()
  assert.ok(ready())
  const suggestion = await say("Any ideas for me?")
  assert.match(suggestion.outcome!.text, /Make a bowl/)
  const cal = install.plans.binding!,
    read = cal.read
  cal.read = async (a, b, s) => {
    clock.advance(31_000)
    assert.equal(ready(), false)
    return read(a, b, s)
  }
  const out = await say("Put it on my calendar.")
  assert.equal(out.state, "failed")
  assert.match(out.outcome!.text, /changed/)
  assert.equal(world.db.rows("private-calendar").length, 0)
})

test("one producer per discovery source, a bound private channel and a safe query name are required", () => {
  const example = exampleSite()
  assert.ok(parseSite({ ...example, opportunityFeeds: [cfg] }))
  assert.throws(() => parseSite({ ...example, opportunityFeeds: [cfg, cfg] }))
  assert.throws(() => parseSite({ ...example, opportunityFeeds: [{ ...cfg, channel: "x.y'" }] }))
  example.clients.find((c) => c.role === "source")!.project = "radar." + cfg.source
  assert.throws(() => parseSite({ ...example, opportunityFeeds: [cfg] }))
})
