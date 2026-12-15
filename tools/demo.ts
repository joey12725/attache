import { exportResult } from "../src/fixture/export.ts"
import { mkdtempSync, readFileSync, mkdirSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import assert from "node:assert/strict"
import { ManualClock, minute } from "../src/core/util.ts"
import { fixture } from "../src/fixture/app.ts"
process.umask(0o077)
const output = resolve(process.env.ATTACHE_DEMO_DIR ?? "runs/demo")
mkdirSync(output, { recursive: true, mode: 0o700 })
const root = mkdtempSync(join(output, "run-")),
  clock = new ManualClock(Date.now())
const open = () => fixture(root, { clock, auto: false })
let system = open()
try {
  const { app, world } = system
  world.board.loseAck = 1
  const first = world.turn("Make a page for Saturday")
  const initial = await app.receive(first)
  const correction = world.turn("Sunday*")
  app.accept(correction)
  const speaker = {
    source: "speaker" as const,
    venue: "bedroom",
    thread: "wake",
    room: "Bedroom",
    audience: "shared" as const,
  }
  const question = await app.receive(world.turn("How many qts is 1.5l + 1 gallon?", speaker))
  assert.equal(question.outcome?.text, "5.59 US liquid quarts")
  assert.equal(system.provider.calls, 0)
  const lights = await app.receive(world.turn("Turn off the bedroom lights.", speaker))
  assert.equal(lights.state, "done")
  assert.equal((await world.home.read("bedroom_lamp")).on, false)
  assert.equal((await world.home.read("living_room_lamp")).on, true)
  const reminder = await app.receive(
    world.turn("Remind me in 2 minutes to check the proof.", { thread: "elsewhere" }),
  )
  assert.equal(reminder.state, "waiting")
  system.close()
  system = open()
  await system.install.poll(true)
  const { id } = initial
  await system.app.receive(first)
  await system.app.receive(correction)
  const current = system.app.inbox.get(id)!
  system.world.runner.complete(initial.worker!)
  await system.app.wake(id)
  assert.equal(system.world.transport.messages(id).length, 0)
  system.world.runner.complete(current.worker!)
  system.world.transport.disconnect = 1
  await system.app.wake(id)
  assert.equal(system.app.inbox.get(id)?.state, "delivering")
  system.close()
  clock.advance(2 * minute)
  system = open()
  await system.install.poll(true)
  const result = system.app.inbox.get(id)!
  const { path } = exportResult(system.world, result, output, "sunday")
  assert.match(readFileSync(path, "utf8"), /<h1>Sunday\./)
  assert.equal(system.world.transport.messages(id).length, 1)
  assert.equal(result.state, "done")
  assert.equal(system.app.inbox.get(reminder.id)?.state, "done")
  assert.equal(system.world.board.items().filter((x) => x.issue.request === id).length, 1)
  assert.equal(system.store.rows("run", { status: "running" }).length, 0)
  console.log("Attaché · isolated fixture run")
  console.log(question.outcome!.text + " · no model calls")
  console.log(lights.outcome!.text + " Other rooms unchanged.")
  console.log(
    "Sunday replaced Saturday. Two restarts, one delivered page, one work item, reminder delivered.",
  )
  console.log(path)
} finally {
  system.close()
  rmSync(root, { recursive: true, force: true })
}
