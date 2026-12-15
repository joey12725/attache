import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Runtime } from "../src/core/runtime.ts"
import { loadSettings, settings } from "../src/core/settings.ts"
import { Store, verifySnapshot } from "../src/core/store.ts"
import { ManualClock, minute, token } from "../src/core/util.ts"
import { World } from "../src/fixture/world.ts"
import { directAnswer } from "../src/core/fast.ts"
import { StreamRenderer, splitChat } from "../src/delivery/render.ts"

test("the first slice survives lost Plane and delivery acknowledgments across two hard restarts", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "attache-")),
    path = join(dir, "local.sqlite"),
    clock = new ManualClock(),
    world = new World(clock)
  const start = () => new Runtime(new Store(path, clock), loadSettings(), world)
  let app = start()
  t.after(() => {
    app.store.close()
    world.close()
    rmSync(dir, { recursive: true, force: true })
  })
  world.board.loseAck = 1
  const ask = world.turn("Make a page for Saturday")
  const old = await app.receive(ask)
  assert.ok(old.worker)
  assert.equal(world.board.creates, 1)
  const fix = world.turn("Sunday*")
  assert.equal(app.accept(fix).revision, 2)
  assert.equal(app.inbox.get(old.id)?.text, "Make a page for Sunday")
  const voice = {
    source: "speaker" as const,
    venue: "kitchen",
    thread: undefined,
    room: "Kitchen",
    audience: "shared" as const,
  }
  const math = await app.receive(world.turn("How many qts is 1.5l + 1 gallon?", voice))
  assert.equal(math.outcome?.text, "5.59 US liquid quarts")
  assert.equal(world.home.writes, 0)
  const lights = world.turn("Turn off the bedroom lights.", voice)
  assert.equal((await app.receive(lights)).state, "done")
  assert.equal(world.home.writes, 2)
  for (const room of world.home.rooms)
    for (const lamp of room.lights) assert.equal((await world.home.read(lamp)).on, room.name !== "Bedroom")
  app.store.close()
  app = start()
  await app.tick(true)
  await app.receive(ask)
  await app.receive(fix)
  await app.receive(lights)
  const current = app.inbox.get(old.id)!
  assert.equal(current.revision, 2)
  assert.ok(current.worker && current.worker !== old.worker)
  assert.equal(world.runner.starts, 2)
  assert.equal(world.home.writes, 2)
  assert.equal(world.board.creates, 1)
  world.runner.complete(old.worker)
  await app.wake(old.id)
  assert.equal(world.transport.messages(old.id).length, 0)
  world.runner.complete(current.worker)
  world.transport.disconnect = 1
  await app.wake(current.id)
  assert.equal(app.inbox.get(old.id)?.state, "delivering")
  assert.equal(world.transport.messages(old.id).length, 1)
  app.store.close()
  app = start()
  await app.tick(true)
  const done = app.inbox.get(old.id)!
  assert.equal(done.state, "done")
  assert.ok(done.proof)
  assert.equal(done.lease, undefined)
  assert.equal(world.board.items().length, 1)
  const item = world.board.items()[0]
  assert.equal(item.projection.excerpt, "Make a page for Sunday")
  assert.equal(item.projection.state, "done")
  assert.equal(item.projection.receipt, done.proof)
  const results = world.transport.messages(old.id)
  assert.equal(results.length, 1)
  assert.equal(results[0].origin.thread, "main")
  assert.match(results[0].text, /Sunday/)
  assert.doesNotMatch(results[0].text, /Saturday/)
  assert.match(world.db.get<string>("artifacts", done.outcome!.url!)!, /Sunday/)
  assert.equal(world.transport.sends, 3)
  assert.equal(world.db.get<{ state: string }>("workers", current.worker)?.state, "settled")
  assert.equal(app.store.rows("run", { status: "running" }).length, 0)
  const backup = join(dir, "copy.sqlite")
  await app.store.snapshot(backup)
  assert.ok(verifySnapshot(backup) > 0)
  const restored = new Store(backup, clock)
  assert.deepEqual(restored.get("run", done.id), done)
  restored.close()
})

test("AT01 repeated intent is distinct, transport replay collapses and unknown actors are rejected", async (t) => {
  const clock = new ManualClock(),
    world = new World(clock),
    app = new Runtime(new Store(":memory:", clock), loadSettings(), world)
  t.after(() => {
    world.close()
    app.store.close()
  })
  const turn = world.turn("A little quieter here.", { room: "Kitchen" })
  await Promise.all([app.receive(turn), app.receive(turn)])
  assert.equal(world.home.writes, 1)
  await app.receive({ ...turn, message: token(), event: token() })
  assert.equal(world.home.writes, 2)
  assert.equal((await world.home.read("kitchen_speaker")).volume, 0.3)
  assert.throws(() => app.accept({ ...turn, actor: "someone else" }))
  assert.throws(() => app.accept({ ...turn, direct: false }))
  assert.throws(() => app.accept({ ...turn, source: "peer" }))
  assert.equal(app.store.rows("inbox").length, 2)
})
test("AT02 stale output loses to an edit during review and cancellation survives a late callback", async (t) => {
  const clock = new ManualClock(),
    world = new World(clock),
    app = new Runtime(new Store(":memory:", clock), loadSettings(), world)
  t.after(() => {
    world.close()
    app.store.close()
  })
  const ask = world.turn("Build a page for Monday")
  const r = await app.receive(ask)
  world.runner.complete(r.worker!)
  world.runner.reviewHook = async () => {
    app.accept({ ...ask, revision: 2, event: token(), text: "Build a page for Tuesday" })
    return true
  }
  await app.wake(r.id)
  assert.equal(world.transport.messages(r.id).length, 0)
  const revised = app.inbox.get(r.id)!
  assert.equal(revised.revision, 2)
  await app.process(r.id)
  await app.receive(world.turn("/stop"))
  world.runner.complete(app.inbox.get(r.id)!.worker!)
  await app.wake(r.id)
  assert.equal(app.inbox.get(r.id)?.state, "cancelled")
  assert.equal(world.transport.messages(r.id).length, 0)
})
test("AT04 and AT11 direct controls complete while the runner is blocked, stale lease resumes once", async (t) => {
  const clock = new ManualClock(),
    world = new World(clock),
    app = new Runtime(new Store(":memory:", clock), loadSettings(), world)
  t.after(() => {
    world.close()
    app.store.close()
  })
  let unblock!: () => void
  const blocked = new Promise<void>((resolve) => {
    unblock = resolve
  })
  const start = world.runner.start.bind(world.runner)
  world.runner.start = async (id, brief) => {
    await blocked
    return start(id, brief)
  }
  const job = app.receive(world.turn("Have T3 fix a bug"))
  const answer = await app.receive(
    world.turn("Turn off the bedroom TV.", { source: "glasses", venue: "glass" }),
  )
  assert.equal(answer.state, "done")
  assert.equal((await world.home.read("bedroom_tv")).on, false)
  unblock()
  const run = await job
  world.runner.complete(run.worker!)
  clock.advance(2 * minute)
  await Promise.all([app.tick(), app.tick()])
  assert.equal(world.transport.messages(run.id).length, 1)
  assert.equal(world.runner.starts, 1)
})
test("AT14 buffered rendering preserves code, emoji, signed URLs, unicode and a 2001-character fence", () => {
  const renderer = new StreamRenderer()
  const sample =
    "A \uE200cite\uE202turn0search0\uE201 <a:Wave:123> \x60turn1search2\x60 https://example.org/a?utm_source=chat&x=4 https://b.net/?sig=a&utm_source=signed"
  for (const c of sample) renderer.append(c)
  assert.equal(
    renderer.finish(),
    "A  <a:Wave:123> \x60turn1search2\x60 https://example.org/a?x=4 https://b.net/?sig=a&utm_source=signed",
  )
  const parts = splitChat("\x60\x60\x60js\n" + "x".repeat(1991) + "\n\x60\x60\x60")
  assert.equal(parts.length, 2)
  assert.ok(
    parts.every((s) => s.length <= 2000 && s.startsWith("\x60\x60\x60js\n") && s.endsWith("\x60\x60\x60")),
  )
  assert.equal(parts.join("").match(/x/g)?.length, 1991)
  assert.equal(splitChat("😀".repeat(2001)).join(""), "😀".repeat(2001))
})
test("settings fail closed and local reasoning does not evaluate code", () => {
  const s = loadSettings()
  assert.throws(() => settings({ ...s, mode: "live" }))
  assert.throws(() => settings({ ...s, profile: { ...s.profile, timeZone: "Mars/Chicago" } }))
  assert.throws(() => settings({ ...s, memory: { ...s.memory, feedbackMonthlyUsd: 1.01 } }))
  assert.throws(() => settings({ ...s, bindings: {} }))
  const direct = (s: string) => directAnswer(s, 0, "UTC")
  assert.equal(direct("Half of 37.50?"), "18.75")
  assert.equal(direct("How many feet in two miles?"), "10,560 ft")
  assert.equal(direct("What month comes before January?"), "December")
  assert.equal(direct("What's the capital of Portugal?"), "Lisbon")
  assert.equal(direct("5 + 3 * (4 - 1)"), "14")
  assert.equal(direct("10% of 70"), "7")
  assert.equal(direct("1 / 0"), undefined)
  assert.equal(direct("1 + arbitraryCode()"), undefined)
})
