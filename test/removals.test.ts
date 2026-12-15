import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { fixture } from "../src/fixture/app.ts"
import { ManualClock, minute } from "../src/core/util.ts"

const plan = "Schedule game night tomorrow from 6 to 8 pm."
const remove = "Take that off my calendar."
const address = { venue: "owner-dm", thread: "main", message: "own" }
function folder(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), "attache-cancel-"))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}
function setup(t: TestContext) {
  const clock = new ManualClock()
  const lab = fixture(folder(t), { clock })
  t.after(() => lab.close())
  return { ...lab, clock, ask: (text: string) => lab.app.receive(lab.world.turn(text)) }
}
test("a process killed immediately after removal recovers the actual result before sending one confirmation", async (t) => {
  const root = folder(t)
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import {fixture} from "./src/fixture/app.ts"
    import {ManualClock} from "./src/core/util.ts"
    const lab=fixture(process.argv[1],{clock:new ManualClock()})
    const port=lab.install.plans.binding.remove
    const commit=port.commit
    port.commit=async(...args)=>{
      await commit(...args)
      process.kill(process.pid,"SIGKILL")
    }
    await lab.app.receive(lab.world.turn(process.argv[2]))
    await lab.app.receive(lab.world.turn(process.argv[3]))
  `,
      root,
      plan,
      remove,
    ],
    { encoding: "utf8", timeout: 25_000 },
  )
  assert.equal(result.signal, "SIGKILL", result.stderr)
  const clock = new ManualClock()
  clock.advance(2 * minute)
  const lab = fixture(root, { clock })
  t.after(() => lab.close())
  const { app, install, world, store } = lab
  const before = store.rows<{ run: string }>("effect", { status: "submitted" })
  assert.equal(before.length, 1)
  assert.equal(world.db.rows("calendar-removal").length, 1)
  assert.equal(world.db.rows("private-calendar").length, 0)
  let commits = 0
  install.plans.binding!.remove!.commit = async () => {
    commits++
  }
  await install.poll(true)
  await install.poll(true)
  const id = before[0].data.run
  const r = app.inbox.get(id)!
  assert.equal(r.state, "done", r.outcome?.text)
  assert.match(r.outcome!.text, /Removed .*game night/)
  assert.equal(commits, 0)
  assert.equal(world.transport.messages(id).filter((m) => m.kind === "answer").length, 1)
  assert.equal(store.rows("effect", { status: "submitted" }).length, 0)
})
test("a receipt check retains the target after a restart and an unrelated question", async (t) => {
  const root = folder(t),
    clock = new ManualClock()
  let lab = fixture(root, { clock })
  t.after(() => lab.close())
  await lab.app.receive(lab.world.turn(plan))
  lab.install.plans.binding!.remove!.reconcile = async () => "unknown"
  const turn = lab.world.turn(remove)
  const initial = await lab.app.receive(turn)
  assert.equal(initial.state, "waiting")
  await lab.app.receive(lab.world.turn("How many cups in 8 pints?"))
  lab.close()
  clock.advance(minute)
  lab = fixture(root, { clock })
  await lab.install.poll(true)
  const r = lab.app.inbox.get(initial.id)!
  assert.equal(r.state, "done", r.outcome?.text)
  await lab.app.receive(turn)
  assert.equal(lab.world.db.rows("calendar-removal").length, 1)
  assert.equal(lab.world.db.rows("private-calendar").length, 0)
  assert.equal(lab.world.transport.messages(r.id).filter((m) => m.kind === "answer").length, 1)
  const same = await lab.app.receive(lab.world.turn(plan))
  assert.equal(same.state, "done")
  assert.equal(lab.world.db.rows("private-calendar").length, 1)
})
test("an explicit reply reaches the exact earlier success and leaves another private appointment alone", async (t) => {
  const { world, app, ask } = setup(t)
  const first = await app.receive(world.turn(plan, { message: "own" }))
  const second = await ask("Schedule dinner tomorrow from 8 to 9 pm")
  assert.equal(first.state, "done")
  assert.equal(second.state, "done")
  const r = await app.receive(world.turn(remove, { reply: address }))
  assert.equal(r.state, "done", r.outcome?.text)
  assert.deepEqual(r.outcome?.evidence, first.outcome?.evidence)
  assert.ok(world.db.get("private-calendar", second.outcome!.evidence![0]))
  assert.equal(world.db.rows("private-calendar").length, 1)
})
test("reading an entry, observing a duplicate, editing a message or selecting a different day cannot authorize deletion", async (t) => {
  for (const kind of ["read", "duplicate", "discord-edit", "edit", "stale", "elapsed"]) {
    const { world, app, clock, ask } = setup(t)
    const r = await app.receive(world.turn(plan, { message: "own" }))
    if (kind === "read") await ask("What's on my calendar tomorrow?")
    if (kind === "duplicate") await ask(plan)
    if (kind === "stale") await ask("Move it half an hour earlier")
    if (kind === "elapsed") clock.advance(10 * minute)
    await app.receive(
      world.turn(remove, {
        reply: kind === "stale" ? { ...address, revision: 1 } : undefined,
        message: kind === "edit" ? "own" : "next",
        revision: ["edit", "discord-edit"].includes(kind) ? 2 : 1,
      }),
    )
    assert.ok(world.db.get("private-calendar", r.outcome!.evidence![0]), kind)
    assert.equal(world.db.rows("calendar-removal").length, 0, kind)
  }
})
test("stopping a request or superseding its source during login blocks a previously authorized removal", async (t) => {
  for (const action of ["stop", "supersede"]) {
    const { world, app, install } = setup(t)
    const created = await app.receive(world.turn(plan, { message: "own" }))
    const port = install.plans.binding!.remove!
    const commit = port.commit
    port.commit = async (...args) => {
      if (action === "stop") {
        const id = app.store.get<{ run: string }>("effect", args[0])!.run
        app.stop(id)
      } else
        app.accept(world.turn("Schedule game night Sunday from 8 to 9 pm.", { message: "own", revision: 2 }))
      await commit(...args)
    }
    const r = await app.receive(world.turn(remove))
    assert.notEqual(r.state, "done")
    assert.equal(world.db.rows("calendar-removal").length, 0)
    assert.ok(world.db.get("private-calendar", created.outcome!.evidence![0]))
  }
})
