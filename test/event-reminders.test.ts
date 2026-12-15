import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { fixture } from "../src/fixture/app.ts"
import { day, ManualClock, minute } from "../src/core/util.ts"
import { revisionOf } from "../src/core/inbox.ts"
import type { Rule } from "../src/ops/wakes.ts"
const setup = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), "attache-watch-")),
    clock = new ManualClock()
  const create = () => fixture(dir, { clock })
  let lab = create()
  t.after(() => {
    lab.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    clock,
    lab,
    restart: () => {
      lab.close()
      return (lab = create())
    },
  }
}
test("one conversational reminder survives restart, a corrected event and a lost send receipt", async (t) => {
  const { clock, lab, restart } = setup(t)
  const event = lab.world.turn("Let me know when the print is done.")
  const r = await lab.app.receive(event)
  assert.equal(r.state, "waiting")
  assert.equal(r.intent, "reminder")
  assert.equal(lab.provider.calls, 0)
  await lab.install.poll()
  assert.equal(lab.world.board.items().length, 1)
  const e = {
    source: "printer",
    id: "job",
    subject: "studio",
    kind: "completion",
    revision: 1,
    at: clock.now(),
    fields: { verified: true, state: "complete" },
  }
  assert.equal(lab.install.wakes.ingest({ ...e, id: "early", at: e.at - 1 }), 0)
  assert.equal(lab.install.wakes.ingest({ ...e, id: "foreign", subject: "spare" }), 0)
  assert.equal(lab.install.wakes.ingest(e), 1)
  assert.equal(lab.install.wakes.ingest(e), 0)
  assert.equal(lab.install.wakes.ingest({ ...e, revision: 2, fields: { verified: false } }), 0)
  clock.advance(1500)
  const second = restart()
  await second.install.poll(true)
  assert.equal(second.app.inbox.get(r.id)?.state, "waiting")
  assert.equal(second.install.wakes.ingest({ ...e, revision: 3 }), 1)
  second.world.transport.disconnect = 1
  clock.advance(1000)
  await second.install.poll()
  assert.equal(second.app.inbox.get(r.id)?.state, "delivering")
  const third = restart()
  await third.install.poll(true)
  assert.equal(third.app.inbox.get(r.id)?.state, "done")
  await third.app.receive(event)
  clock.advance(minute)
  await third.install.poll()
  assert.equal(third.store.get<Rule>("rule", revisionOf(r))?.enabled, false)
  assert.equal(third.install.wakes.ingest({ ...e, id: "other" }), 0)
  assert.equal(
    third.world.transport
      .messages(r.id)
      .filter((m) => m.kind === "answer" && m.text.includes("print is ready")).length,
    1,
  )
  assert.equal(third.world.board.items().length, 1)
  assert.equal(third.world.board.items()[0].projection.state, "done")
})
test("presence requires the right person and a stable fix, keeps the task out of a shared room", async (t) => {
  const { clock, lab } = setup(t)
  const r = await lab.app.receive(
    lab.world.turn("When I get home, remind me to read the lease.", { audience: "shared" }),
  )
  assert.equal(r.state, "waiting")
  const e = {
    source: "presence",
    id: "one",
    subject: "home",
    kind: "arrival",
    actor: r.origin.principal,
    at: clock.now(),
    revision: 1,
    fields: { stable: true, confidence: 0.96 },
  }
  assert.equal(lab.install.wakes.ingest({ ...e, id: "guest", actor: "guest" }), 0)
  assert.equal(lab.install.wakes.ingest({ ...e, id: "maybe", fields: { stable: true, confidence: 0.71 } }), 0)
  assert.equal(lab.install.wakes.ingest(e), 1)
  assert.equal(lab.install.wakes.ingest({ ...e, id: "two" }), 1)
  clock.advance(2000)
  await Promise.all([lab.install.poll(), lab.install.wakes.poll()])
  const replies = lab.world.transport.messages(r.id)
  assert.equal(replies.filter((x) => x.kind === "answer").length, 1)
  assert.equal(replies.find((x) => x.text.includes("lease"))?.origin.venue, lab.app.settings.privateVenue)
  assert.ok(!replies.some((x) => x.origin.audience === "shared" && x.text.includes("lease")))
})
test("unknown, withdrawn and expired event subscriptions cannot dispatch", async (t) => {
  const { clock, lab } = setup(t)
  const send = (q: string) => lab.app.receive(lab.world.turn(q))
  assert.equal((await send("Notify me when something good happens")).state, "failed")
  assert.equal(lab.store.rows("rule").length, 0)
  const old = await send("Notify me when the printer finishes")
  const next = await send("Actually, remind me when I get home")
  assert.equal(next.revision, 2)
  assert.ok(!lab.store.get("rule", revisionOf(old)))
  await send("/stop")
  assert.equal(lab.app.inbox.get(next.id)?.state, "cancelled")
  assert.equal(lab.store.get<Rule>("rule", revisionOf(next))?.enabled, false)
  const watch = await send("Remind me to check the nozzle when my print finishes.")
  clock.advance(8 * day)
  await lab.install.poll()
  assert.equal(lab.app.inbox.get(watch.id)?.state, "failed")
  assert.equal(lab.store.get<Rule>("rule", revisionOf(watch))?.enabled, false)
  assert.equal(lab.provider.calls, 0)
})
