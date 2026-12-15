import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ManualClock, minute } from "../src/core/util.ts"
import { fixture } from "../src/fixture/app.ts"
import type { MemoryRecord } from "../src/memory/service.ts"
import type { FixtureBrief } from "../src/fixture/world.ts"

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "attache-learning-")),
    clock = new ManualClock()
  const s = fixture(root, { clock, persist: false })
  t.after(() => {
    s.close()
    rmSync(root, { recursive: true, force: true })
  })
  const learned = () =>
    s.world.db
      .rows<MemoryRecord>("memory")
      .map((r) => r.data)
      .filter((x) => x.kind === "feedback")
  return { ...s, clock, learned }
}
test("explicit feedback follows its actual result and reaches a later relevant build until retracted", async (t) => {
  const { app, world, install, learned } = setup(t)
  const first = await app.receive(world.turn("Make a page for Sunday"))
  const reply = {
    message: world.db.rows<{ delivery: { remote: string } }>("delivered", { group: first.id })[0].data
      .delivery.remote,
    venue: first.origin.venue,
    thread: first.origin.thread,
  }
  await app.receive(world.turn("4+5"))
  const accepted = await app.receive(world.turn("I like this, especially the quiet spacing.", { reply }))
  assert.equal(accepted.state, "done")
  const rows = learned()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].attributes?.result, first.id)
  assert.equal(rows[0].attributes?.feature, "quiet spacing")
  const next = await app.receive(world.turn("Build a page for Friday.", { thread: "new" }))
  assert.match(world.db.get<FixtureBrief>("brief", next.worker!)!.constraints.join(" "), /quiet spacing/)
  install.preferences.retract(rows[0].id)
  const last = await app.receive(world.turn("Make a page for Thursday.", { thread: "later" }))
  assert.doesNotMatch(
    world.db.get<FixtureBrief>("brief", last.worker!)!.constraints.join(" "),
    /quiet spacing/,
  )
  assert.equal(install.learning.meter().realized, 0)
})
test("an absent or expired antecedent, silence and a shared exchange do not change a default", async (t) => {
  const { app, world, clock, learned, install } = setup(t)
  assert.equal((await app.receive(world.turn("I like this"))).state, "failed")
  await app.receive(world.turn("Make a page for Saturday"))
  clock.advance(16 * minute)
  assert.equal((await app.receive(world.turn("I love this."))).state, "failed")
  await app.receive(world.turn("I like this, especially the color.", { audience: "shared" }))
  await install.poll()
  assert.equal(learned().length, 0)
})
test("an item reaction is recorded once with the exact referenced edition and survives a memory outage", async (t) => {
  const { install, world, app, learned, memory } = setup(t)
  const { report } = await install.morning!.run()
  memory.offline = true
  const event = world.turn("Thumbs down on two")
  await app.receive(event)
  await app.receive(event)
  assert.equal(learned().length, 0)
  memory.offline = false
  await install.poll()
  const learnedRows = learned()
  assert.equal(learnedRows.length, 1)
  assert.equal(learnedRows[0].attributes?.result, report.items[1].evidence[0].ref)
  assert.equal(learnedRows[0].attributes?.positive, false)
})
