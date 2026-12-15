import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fixture } from "../src/fixture/app.ts"
import { ManualClock, minute } from "../src/core/util.ts"
import type { Input } from "../src/core/types.ts"
import { revisionOf } from "../src/core/inbox.ts"
import type { Wake } from "../src/ops/wakes.ts"

function system(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "attache-steer-")),
    clock = new ManualClock()
  const lab = fixture(root, { clock, auto: false, persist: false })
  t.after(async () => {
    await lab.app.drain()
    lab.close()
    rmSync(root, { recursive: true, force: true })
  })
  const send = (text: string, extras?: Partial<Input>) => lab.app.receive(lab.world.turn(text, extras))
  return { ...lab, send, clock }
}
test("a changed duration starts from the correction and only a single reminder survives the original deadline", async (t) => {
  const { send, world, clock, store, install, app } = system(t)
  const first = await send("Remind me in 10 minutes to pack the cables.")
  clock.advance(2 * minute)
  const invalid = await send("Make it 0 minutes")
  assert.equal(invalid.state, "failed")
  assert.ok(store.get("wake", revisionOf(first)))
  const amendment = world.turn("Actually, 15 minutes")
  const next = await app.receive(amendment)
  assert.equal(next.id, first.id)
  assert.equal(next.revision, 2)
  assert.equal(next.text, "Remind me in 15 minutes to pack the cables.")
  assert.equal(store.get("wake", revisionOf(first)), undefined)
  assert.equal(store.get<Wake>("wake", revisionOf(next))?.at, clock.now() + 15 * minute)
  await app.receive(amendment)
  clock.advance(9 * minute)
  await install.poll()
  const delivered = () => world.transport.messages(next.id).filter((m) => m.kind === "answer")
  assert.equal(delivered().length, 0)
  clock.advance(6 * minute)
  await install.poll()
  assert.equal(delivered().length, 1)
  assert.match(delivered()[0].text, /pack the cables/)
  assert.equal(world.board.items().filter((x) => x.issue.request === first.id).length, 1)
})
test("an ambiguous day cannot replace multiple builds or a reminder, and an exact reply selects one current revision", async (t) => {
  const { send, world, app } = system(t)
  const original = world.turn("Build a page for Saturday")
  const first = await app.receive(original)
  const second = await send("Build a site for Friday")
  const reminder = await send("Remind me in 10 minutes to go")
  const question = await send("Sunday*")
  assert.equal(question.state, "failed")
  assert.match(question.outcome!.text, /Which request/)
  for (const r of [first, second, reminder]) assert.equal(app.inbox.get(r.id)?.revision, 1)
  const reply = { message: original.message, venue: original.venue, thread: original.thread, revision: 1 }
  const next = await send("Sunday*", { reply })
  assert.equal(next.id, first.id)
  assert.equal(next.text, "Build a page for Sunday")
  assert.equal(world.runner.starts, 3)
  for (const reference of [reply, { ...reply, message: "unknown" }, { ...reply, venue: "another" }]) {
    const stale = await send("Monday*", { reply: reference })
    assert.equal(stale.state, "failed")
    assert.match(stale.outcome!.text, /Which request/)
  }
  assert.equal(app.inbox.get(first.id)?.revision, 2)
  for (const r of [second, reminder]) assert.equal(app.inbox.get(r.id)?.revision, 1)
  assert.equal(world.runner.starts, 3)
})
test("an addition stays on the build, an unrelated light control runs immediately and reset leaves the prior session isolated", async (t) => {
  const { send, app, world } = system(t)
  const work = await send("Make a page for Saturday")
  const add = await send("Also, include a print version.")
  assert.equal(work.id, add.id)
  assert.match(add.text, /page for Saturday\nAlso, include/)
  const light = await send("Also, turn off the bedroom lights.")
  assert.equal((await world.home.read("bedroom_lamp")).on, false)
  assert.notEqual(light.id, work.id)
  await send("/reset")
  const ambiguous = await send("Monday*")
  assert.equal(ambiguous.state, "failed")
  assert.equal(app.inbox.get(work.id)?.revision, 2)
  assert.equal(world.runner.starts, 2)
})
test("an edit to the preceding note cannot disturb a build that shares its thread", async (t) => {
  const { send, app } = system(t)
  const build = await send("Make a page for Saturday")
  const note = await send("Remember that the blue tent is in the hall closet.")
  const updated = await send("Actually, it’s in the storage room.")
  assert.equal(updated.id, note.id)
  assert.match(updated.outcome!.text, /updated/)
  const date = await send("Sunday*")
  assert.equal(date.id, build.id)
  assert.equal(app.inbox.get(build.id)?.text, "Make a page for Sunday")
})
