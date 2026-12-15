import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fixture } from "../src/fixture/app.ts"
import { ManualClock, minute, hour, day, instant, key } from "../src/core/util.ts"
import type { Input } from "../src/core/types.ts"
import type { MemoryRecord } from "../src/memory/service.ts"
import { Venues } from "../src/surfaces/venues.ts"
function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "past-")),
    clock = new ManualClock(instant("2026-12-11", "17:00", "America/Menominee"))
  const lab = fixture(root, { clock, persist: false })
  t.after(async () => {
    await lab.app.drain()
    lab.close()
    rmSync(root, { recursive: true, force: true })
  })
  const { memory, world, app } = lab
  const now = clock.now(),
    owner = app.settings.profile.principalRef
  function row(id: string, content: string, overrides: Partial<MemoryRecord> = {}): MemoryRecord {
    return {
      channel: "attache.turns",
      kind: "owner",
      actor: owner,
      id,
      content,
      thread: "private-roll",
      observed: now - day,
      known: now - hour,
      visibility: "private",
      version: 1,
      confidence: 1,
      ...overrides,
    }
  }
  const write = (r: MemoryRecord) => memory.write(r, key(r))
  const ask = (text: string, extra: Partial<Input> = {}) => app.receive(world.turn(text, extra))
  return { ...lab, clock, now, owner, row, ask, write }
}
test("two dated owner notes lead to the earlier venue's verified closing time and no speculative read", async (t) => {
  const { ask, clock, provider, install, world } = setup(t)
  const read = install.venues!.read
  let checks = 0
  install.venues = new Venues(async (s) => {
    checks++
    return read(s)
  }, install.selections)
  await ask("Remember that my ideal date is drawing at Riverside Studio.")
  clock.advance(day)
  await ask("Remember that my ideal date is coffee at Paper Lantern Books.")
  const latest = await ask("What did I say my ideal date was?")
  assert.match(latest.outcome!.text, /Dec 12, 2026.*Paper Lantern/)
  assert.doesNotMatch(latest.outcome!.text, /Riverside/)
  assert.equal(latest.outcome?.private, true)
  assert.ok(latest.proof)
  const before = await ask("Any earlier mentions?")
  assert.match(before.outcome!.text, /Dec 11, 2026.*Riverside/)
  assert.equal(checks, 0)
  const hours = await ask("When do they close tonight?")
  assert.equal(hours.outcome?.text, "Riverside Studio closes at 9:00 PM CST.")
  assert.equal(checks, 1)
  assert.equal(provider.calls, 0)
  assert.equal(world.home.writes, 0)
})
test("ascribed statements, questions, other people's words and unverified content never become the owner's history", async (t) => {
  const { row, now, write, ask, provider } = setup(t)
  await write(
    row("ok", "A good date for me would be the patio at Riverside Studio.", { observed: now - 2 * day }),
  )
  await write(row("other", "My good date is the library.", { actor: "other" }))
  await write(row("query", "Which good date did I mention?"))
  await write(row("quote", "My good date is the zoo.", { attributes: { quoted: true } }))
  await write(row("assistant", "My good date is the theatre.", { kind: "assistant" }))
  await write(row("possible", "A good date is a salon.", { confidence: 0.99 }))
  await write(row("later", "My good date is swimming.", { known: now + minute }))
  await write(row("early", "A good date idea is climbing.", { observed: now + minute }))
  await write(row("gone", "My good date is a marathon."))
  await write(row("gone", "Retired.", { version: 2, deleted: true }))
  const r = await ask("What did I say about good dates?")
  assert.match(r.outcome!.text, /Riverside/)
  assert.doesNotMatch(r.outcome!.text, /library|zoo|theatre|salon|swimming|marathon|climbing/)
  assert.equal((await ask("Were there earlier mentions?")).state, "failed")
  assert.equal(provider.calls, 0)
})

test("a related search respects the selected statement's event time, even when an older note arrives much later", async (t) => {
  const { now, row, write, ask } = setup(t)
  await write(
    row("earlier", "A good date is sketching at Riverside Studio.", { observed: now - 5 * day, known: now }),
  )
  await write(row("middle", "My ideal date is coffee and records.", { observed: now - 4 * day }))
  await write(row("new", "A good date is supper at Paper Lantern Books.", { observed: now - 3 * day }))
  assert.match((await ask("What did I say my ideal date would be?")).outcome!.text, /coffee and records/)
  const previous = await ask("Any earlier mentions of good dates?")
  assert.match(previous.outcome!.text, /Riverside/)
  assert.doesNotMatch(previous.outcome!.text, /Paper Lantern/)
  assert.match(
    (await ask("What time does that place close tonight?")).outcome!.text,
    /Riverside Studio closes/,
  )
})
test("a private reply identifies its source after a context switch. A shared request never searches or reads it out", async (t) => {
  const { row, write, ask, world, memory, provider, app } = setup(t)
  await write(row("library", "My ideal date is a reading at Paper Lantern Books."))
  const askFor = world.turn("What did I say about my ideal date?")
  const reply = { venue: askFor.venue, thread: askFor.thread, message: askFor.message, revision: 1 }
  const result = await app.receive(askFor)
  assert.match(result.outcome!.text, /Paper Lantern Books/)
  await ask("15+8")
  assert.equal((await ask("When do they close?")).state, "failed")
  assert.match((await ask("When do they close?", { reply })).outcome!.text, /7:30 PM/)
  const before = memory.reads
  const shared = await ask("What did I say about my ideal date?", {
    source: "speaker",
    audience: "shared",
    room: "Living Room",
    venue: "room",
  })
  assert.equal(shared.state, "failed")
  assert.equal(memory.reads, before)
  assert.doesNotMatch(JSON.stringify(world.transport.messages(shared.id)), /Paper Lantern/)
  assert.equal(provider.calls, 0)
  const other = await ask("When do they close?", { thread: "other", reply })
  assert.doesNotMatch(other.outcome!.text, /7:30 PM/)
})
test("a revised or withdrawn original cannot be reopened through a saved result or a delayed private delivery", async (t) => {
  const { row, write, ask, world, install, clock, app } = setup(t)
  const original = row("walk", "My ideal date is a walk to Riverside Studio.")
  await write(original)
  const input = world.turn("What did I say my ideal date was?")
  await app.receive(input)
  await write({ ...original, version: 2, known: clock.now(), content: "My ideal date is a train ride." })
  assert.equal((await ask("When do they close?")).state, "failed")
  const reply = { venue: input.venue, thread: input.thread, message: input.message }
  assert.doesNotMatch((await ask("What exactly did I say?", { reply })).outcome!.text, /Riverside|train ride/)
  world.transport.drop = 1
  const waiting = await ask("What did I say about my ideal date?")
  assert.equal(waiting.state, "delivering")
  install.memory.invalidate("walk")
  clock.advance(minute)
  await app.tick(true)
  const sent = world.transport.messages(waiting.id)
  assert.equal(sent.length, 1)
  assert.doesNotMatch(sent[0].text, /Riverside|train ride/)
  assert.match(sent[0].text, /changed or expired/)
})
test("two places in the same recollection leave an ambiguous question unresolved", async (t) => {
  const { row, write, ask, provider } = setup(t)
  await write(row("both", "An ideal date would start at Riverside Studio and end at Paper Lantern Books."))
  await ask("What did I say my ideal date was?")
  const answer = await ask("What time do they close?")
  assert.match(answer.outcome!.text, /Which location/)
  assert.equal(answer.state, "failed")
  assert.equal(provider.calls, 0)
})

test("a quote already delivered before an outage is reconciled once, even if its source later changes", async (t) => {
  const { row, write, ask, world, install, clock, app } = setup(t)
  await write(row("news", "My ideal date would be a pottery class."))
  world.transport.unavailable = true
  const sent = await ask("What did I say my ideal date was?")
  assert.equal(sent.state, "delivering")
  assert.equal(world.transport.messages(sent.id).length, 1)
  install.memory.invalidate("news")
  world.transport.unavailable = false
  clock.advance(minute)
  await app.tick(true)
  assert.equal(world.transport.messages(sent.id).length, 1)
  assert.equal(app.inbox.get(sent.id)?.state, "done")
})

test("the local correction wins before a delayed MemoryStore write, including already issued handles", async (t) => {
  const { app, world, clock, install, ask } = setup(t)
  const statement = world.turn("For book club I chose Riverside Studio.")
  const source = await app.receive(statement)
  await install.memory.flush()
  clock.advance(minute)
  const response = await ask("What did I say about book club?")
  assert.match(response.outcome!.text, /Riverside Studio/)
  const handle = String(response.payload?.recallSource)
  const before = clock.now()
  clock.advance(minute)
  const correction = app.accept({
    ...statement,
    at: clock.now(),
    revision: 2,
    event: "edit",
    text: "For book club I chose Paper Lantern Books.",
  })
  assert.equal(correction.request, source.id)
  await assert.rejects(install.memory.original(handle, response.session, new AbortController().signal))
  const live = await install.memory.find({
    query: "book club",
    asOf: clock.now(),
    channels: ["attache.turns"],
  })
  assert.equal(
    live.rows.some((r) => r.id === source.id),
    false,
  )
  const past = await install.memory.find({
    query: "book club",
    asOf: before,
    historical: true,
    channels: ["attache.turns"],
  })
  assert.ok(past.rows.some((r) => r.id === source.id))
  await app.process(correction.request)
  await install.memory.flush()
  assert.match((await ask("What did I say about book club?")).outcome!.text, /Paper Lantern Books/)
})
