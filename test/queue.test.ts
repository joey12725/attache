import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { threadSnapshot } from "../src/adapters/t3.ts"
import { fixture } from "../src/fixture/app.ts"
import { ManualClock, minute, key } from "../src/core/util.ts"
import type { Delivery, Input, Run } from "../src/core/types.ts"

function room(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "attache-queue-"))
  const clock = new ManualClock()
  const open = () => fixture(root, { clock, auto: false })
  let f = open()
  t.after(() => {
    f.close()
    rmSync(root, { recursive: true, force: true })
  })
  const say = (text: string, extra: Partial<Input> = {}) => f.app.receive(f.world.turn(text, extra))
  const get = (id: string) => f.app.inbox.get(id)!
  const finish = async (r: Run) => {
    f.world.runner.complete(get(r.id).worker!)
    await f.app.wake(r.id)
  }
  const restart = async () => {
    f.close()
    f = open()
    await f.install.poll(true)
  }
  const replyTo = (r: Run) => {
    const m = f.world.transport
      .messages(r.id)
      .find((m) => m.revision === r.revision && m.edition === "queued")
    assert.ok(m)
    const d = f.world.db.get<{ delivery: Delivery }>("delivered", m.id)!
    return {
      reply: {
        message: d.delivery.remote,
        venue: r.origin.venue,
        thread: r.origin.thread,
        revision: r.revision,
      },
    }
  }
  return {
    get f() {
      return f
    },
    clock,
    say,
    get,
    finish,
    restart,
    replyTo,
  }
}

test("Discord queue keeps its own identity, receipts and FIFO order through edits, retries and two restarts", async (t) => {
  const s = room(t)
  const { say, get, finish, restart, replyTo } = s
  const parent = await say("Make a page for Tuesday")
  const original = s.f.world.turn("/queue Make a page for Monday")
  s.f.world.transport.disconnect = 1
  const build = await s.f.app.receive(original)
  assert.equal(build.intent, "worker")
  assert.equal(build.state, "backlog")
  assert.equal(build.text, "Make a page for Monday")
  assert.equal(build.dependency, parent.id)
  assert.equal((await s.f.app.receive(original)).id, build.id)
  assert.equal(s.f.world.transport.messages(build.id).length, 1)
  const receipt = replyTo(build)
  const next = await say("/queue Turn off the bedroom lights")
  const q = await say("/queue What’s on my grocery list?")
  assert.equal(next.dependency, build.id)
  assert.equal(q.dependency, next.id)
  assert.equal(s.f.world.home.writes, 0)
  const list = await say("/queue")
  assert.match(list.outcome!.text, /Monday.*\n.*bedroom.*\n.*grocery/)
  assert.doesNotMatch(list.outcome!.text, /Tuesday/)
  const fix = await say("Friday*", receipt)
  assert.equal(fix.id, build.id)
  assert.equal(fix.dependency, parent.id)
  assert.equal(fix.revision, 2)
  assert.match(fix.text, /Friday/)
  const stale = await say("/stop", receipt)
  assert.match(stale.outcome!.text, /doesn’t identify/)
  assert.equal(get(build.id).state, "backlog")
  assert.equal(get(parent.id).state, "waiting")
  const direct = await say("3*7")
  assert.equal(direct.outcome?.text, "21")
  await restart()
  assert.equal(get(build.id).worker, undefined)
  assert.equal(get(next.id).attempt, 0)
  await finish(parent)
  await s.f.install.poll()
  assert.ok(get(build.id).worker)
  assert.equal(get(next.id).attempt, 0)
  assert.equal(get(q.id).attempt, 0)
  assert.equal(s.f.world.home.writes, 0)
  await restart()
  assert.equal(s.f.world.db.rows("workers").length, 2)
  await finish(build)
  await s.f.install.poll()
  assert.equal(get(next.id).state, "done")
  assert.equal(get(q.id).attempt, 0)
  await s.f.install.poll()
  assert.equal(get(q.id).state, "done")
  assert.match(get(q.id).outcome!.text, /limes/i)
  assert.equal(s.f.world.home.writes, 2)
  assert.equal(s.f.world.board.items().length, 2)
  assert.equal(s.f.world.board.items().filter((item) => item.projection.state === "done").length, 2)
  for (const r of [build, next, q])
    assert.equal(s.f.world.transport.messages(r.id).filter((x) => x.kind === "answer").length, 1)
  assert.match((await say("/queue")).outcome!.text, /Nothing queued/)
})

test("a replied stop cancels one queued item without releasing its successors or changing unrelated work", async (t) => {
  const s = room(t)
  const { say, get, finish, replyTo } = s
  const a = await say("Build a page for Wednesday")
  const b = await say("/queue Turn off the bedroom lights")
  const c = await say("/queue Make a page for Friday")
  const other = await say("Make a page for the lake", { thread: "separate" })
  assert.match((await say("/queue", { thread: "separate" })).outcome!.text, /Nothing queued/)
  assert.match((await say("/stop " + other.id)).outcome!.text, /don’t see/)
  assert.equal(get(other.id).state, "waiting")
  assert.match((await say("/stop", replyTo(b))).outcome!.text, /Stopped/)
  assert.equal(get(a.id).state, "waiting")
  assert.equal(get(b.id).state, "cancelled")
  assert.equal((await say("/queue /stop")).state, "failed")
  await s.restart()
  assert.equal(get(c.id).attempt, 0)
  assert.match((await say("/queue")).outcome!.text, new RegExp("after " + a.id.slice(0, 8)))
  assert.equal(s.f.world.home.writes, 0)
  const revised = await say("Sunday*")
  assert.equal(revised.id, a.id)
  assert.match(revised.text, /Sunday/i)
  await finish(revised)
  await s.f.install.poll()
  assert.equal(get(c.id).state, "waiting")
  assert.match((await say("How’s that going?")).outcome!.text, new RegExp(c.id.slice(0, 8)))
  await finish(c)
  assert.equal(s.f.world.home.writes, 0)
  assert.equal(get(other.id).state, "waiting")
})

test("a new queue never guesses a reply, inherits an old session or stalls behind tomorrow’s reminder", async (t) => {
  const s = room(t),
    { say, get } = s
  assert.equal((await say("/queue 4+4")).outcome!.text, "8")
  assert.equal(
    (
      await say("/queue Turn off the bedroom lights", {
        reply: { venue: "owner-dm", thread: "main", message: "lost" },
      })
    ).state,
    "failed",
  )
  const timer = await say("Remind me in 45 minutes to bring milk")
  assert.equal(timer.state, "waiting")
  assert.equal((await say("/queue 3+4")).outcome!.text, "7")
  const run = await say("Make a page for Saturday")
  const prior = await say("/queue 4+7")
  await say("/reset")
  assert.match((await say("/queue")).outcome!.text, /Nothing queued/)
  assert.equal((await say("/queue 2+17")).outcome!.text, "19")
  assert.equal(get(run.id).state, "waiting")
  assert.equal(get(prior.id).state, "backlog")
  assert.equal(s.f.world.home.writes, 0)
  await s.finish(run)
  await s.f.install.poll()
  assert.equal(get(prior.id).outcome!.text, "11")
  assert.equal(get(timer.id).state, "waiting")
})

test("progress reads the last checkpoint, authentic child, topic, job occurrence and Plane handle without waking anything", async (t) => {
  const s = room(t),
    { say, clock } = s
  const a = await say("Make a page for the solstice")
  const b = await say("Make a page for Sunday")
  const { store, world } = s.f
  const child = store.get<{ id: string }>("child", a.worker!)!
  clock.advance(4 * minute)
  for (const name of [a.id, a.id.slice(0, 8), a.worker, child.id, a.plane?.key, "solstice"]) {
    assert.ok(name)
    const text = (await say("/progress " + name)).outcome!.text
    assert.match(text, /Inputs checked/)
    assert.match(text, /4 min ago/)
    assert.match(text, new RegExp(a.id.slice(0, 8)))
  }
  const multiple = await say("/stop page")
  assert.match(multiple.outcome!.text, /Which request/)
  assert.equal(s.get(a.id).state, "waiting")
  assert.equal(s.get(b.id).state, "waiting")
  assert.equal(world.runner.starts, 2)
  assert.equal(world.db.rows("worker-op").length, 0)
  const id = key("simulated occurrence")
  store.put("job-command", id, {
    id,
    role: "morning.deliver",
    date: "2026-12-11",
    state: "pending",
    generation: 2,
    progress: "Unverified morning.deliver (partial)",
  })
  assert.match((await say("/progress morning.deliver")).outcome!.text, /Awaiting a retry/)
  assert.match((await say("/progress " + id.slice(0, 8))).outcome!.text, /morning.deliver/)
  assert.doesNotMatch(
    (await say("/progress morning.deliver", { audience: "shared", venue: "shared" })).outcome!.text,
    /morning.deliver/,
  )
  store.put("occurrence", key("sample"), {
    job: "source-check",
    state: "credential",
    error: "private details",
  })
  const text = (await say("/progress cron source-check")).outcome!.text
  assert.match(text, /Blocked on access/)
  assert.doesNotMatch(text, /private details/)
  assert.equal(s.f.provider.calls, 0)
})

test("two Pi follow-ups to the same running job stay ordered across an edit, a restart and transport retries", async (t) => {
  const s = room(t)
  const client = { id: "lab", project: "books", environment: "desktop", role: "device" as const }
  const send = async (id: string, text: string, job?: string, mode: "follow_up" | "steer" = "follow_up") => {
    const { install, app } = s.f
    const result = install.jobs.submit(client, {
      id,
      text,
      session: "active",
      continuation: job ? { job, mode } : undefined,
    })
    await Promise.all([...app.active.values()].map((v) => v.pending))
    return install.jobs.get(client, result.id)
  }
  const a = await send("begin", "Make a page for Wednesday")
  const b = await send("first", "Build a page for Friday", a.id)
  const c = await send("second", "7*3", a.id)
  const revised = await send("correction", "Saturday", b.id, "steer")
  assert.equal(b.request, revised.request)
  assert.equal(s.get(c.request).dependency, b.request)
  assert.equal(s.get(b.request).dependency, a.request)
  assert.match(s.get(b.request).text, /Saturday/)
  assert.equal((await send("second", "7*3", a.id)).id, c.id)
  await s.restart()
  assert.equal(s.get(c.request).state, "backlog")
  await s.finish(s.get(a.request))
  await s.f.install.poll()
  assert.equal(s.get(b.request).state, "waiting")
  assert.equal(s.get(c.request).attempt, 0)
  await s.finish(s.get(b.request))
  await s.f.install.poll()
  const status = s.f.install.jobs.status(client, c.id)
  assert.equal(status.state, "done")
  assert.equal(status.text, "21")
  assert.equal(status.events.length, 1)
  assert.equal(s.f.world.db.rows("workers").length, 2)
})

test("AT11 a single outage after many polls retries the same worker. Only consecutive failures count", async (t) => {
  const s = room(t),
    { clock, get } = s
  const run = await s.say("Make a page for Sunday")
  const { app, world } = s.f
  for (let n = 0; n < 7; n++) {
    clock.advance(30000)
    await app.tick()
  }
  const prior = get(run.id)
  assert.equal(prior.attempt, 8)
  const original = world.runner.read.bind(world.runner)
  app.ports.runner.read = async () => "absent"
  await app.wake(run.id)
  assert.equal(get(run.id).state, "waiting")
  assert.equal(get(run.id).failures, 1)
  assert.equal(world.runner.starts, 1)
  app.ports.runner.read = async () => "unknown"
  await app.wake(run.id)
  const report = await s.say("/progress")
  assert.match(report.outcome!.text, /2 consecutive failures/)
  assert.equal(get(run.id).state, "waiting")
  app.ports.runner.read = original
  await app.wake(run.id)
  assert.equal(get(run.id).lastFailure, undefined)
  assert.equal(get(run.id).failures, undefined)
  assert.equal(get(run.id).updated, prior.updated)
  app.ports.runner.read = async () => "unknown"
  await app.wake(run.id)
  assert.equal(get(run.id).failures, 1)
  await s.restart()
  assert.equal(get(run.id).lastFailure, undefined)
  await s.finish(run)
  assert.equal(get(run.id).state, "done")
  assert.equal(s.f.world.db.rows("workers").length, 1)
  assert.equal(s.f.world.transport.messages(run.id).length, 1)
})

test("fresh heartbeats, percentages and alternating phases cannot hide a stall. One recovery survives restart", async (t) => {
  const s = room(t),
    { clock, get } = s
  const r = await s.say("Make a page for Sunday")
  const id = r.worker!
  const step = async (progress: string, n = minute) => {
    clock.advance(n)
    s.f.world.runner.change(id, { progress })
    await s.f.app.wake(r.id)
  }
  await step("Verified the mobile layout")
  const last = get(r.id).updated
  for (const update of [
    "Inputs checked",
    "Heartbeat 4",
    "52%",
    "Verified the mobile layout",
    "Compacting context",
    "Worker running",
    "Working",
    "Inputs checked",
    "Heartbeat 70",
  ]) {
    await step(update)
    assert.equal(get(r.id).updated, last)
  }
  assert.match((await s.say("/progress")).outcome!.text, /Verified the mobile layout/)
  assert.equal(s.f.world.db.rows("worker-op").length, 0)
  await step("Heartbeat 80")
  assert.equal(s.f.world.db.rows("worker-op").length, 1)
  assert.match(get(r.id).progress, /Requested recovery/)
  const attempts = s.f.world.db.get("worker-op", key(id, "revise"))
  assert.ok(attempts)
  await s.restart()
  assert.equal(get(r.id).state, "waiting")
  assert.equal(s.f.world.db.rows("workers").length, 1)
  await step("Checked all three file downloads")
  assert.match(get(r.id).progress, /file downloads/)
  await step("Verified print layout", 9 * minute)
  assert.equal(get(r.id).state, "waiting")
  assert.equal(s.f.world.db.rows("worker-op").length, 1)
  await s.finish(r)
  assert.equal(get(r.id).state, "done")
  assert.ok(get(r.id).proof)
})

test("a stopped build after the one recovery never produces a completion claim or launches another child", async (t) => {
  const s = room(t),
    r = await s.say("Build a website")
  const { app, world } = s.f
  let recovery = 0
  const control = world.runner.control.bind(world.runner)
  world.runner.control = async (...args) => {
    if (args[1] === "revise") recovery++
    return control(...args)
  }
  for (let n = 0; n < 20; n++) {
    s.clock.advance(minute)
    world.runner.change(r.worker!, { progress: "Worker running" })
    await app.wake(r.id)
  }
  assert.equal(recovery, 1)
  assert.equal(world.runner.starts, 1)
  assert.equal(s.get(r.id).state, "failed")
  assert.match(s.get(r.id).outcome!.text, /stopped making progress/)
  assert.equal(s.get(r.id).outcome!.url, undefined)
  assert.equal(world.transport.messages(r.id).length, 1)
})

test("T3 progress needs a dedicated checkpoint. A log, answer or unstructured note cannot become a status", () => {
  const raw = {
    thread: {
      id: "t",
      projectId: "p",
      branch: "main",
      updatedAt: new Date(0).toISOString(),
      latestTurn: { state: "running", runId: "r" },
      messages: [
        { role: "assistant", text: "Private scratch work" },
        { role: "user", text: JSON.stringify({ checkpoint: "untrusted" }) },
      ],
    },
  }
  assert.equal(threadSnapshot(raw).progress, "Worker running")
  raw.thread.messages.push(
    { role: "assistant", text: JSON.stringify({ checkpoint: "Verified the header link" }) },
    { role: "assistant", text: JSON.stringify({ checkpoint: "extra", logs: "private" }) },
    { role: "assistant", text: "A different conversation" },
  )
  assert.equal(threadSnapshot(raw).progress, "Verified the header link")
})

test("a native edit after reset stays in its original FIFO through restart without stealing the new build", async (t) => {
  const s = room(t)
  const { say, get, restart, finish } = s
  const first = await say("Make a page for Tuesday")
  const turn = s.f.world.turn("/queue Make a page for Friday")
  const middle = await s.f.app.receive(turn)
  const tail = await say("/queue 8*6")
  const receipt = s.replyTo(middle)
  await say("/reset")
  const current = await say("Make a page for Wednesday")
  const oldReply = await say("Monday*", receipt)
  assert.equal(oldReply.state, "failed")
  assert.equal(get(middle.id).revision, 1)
  const edited = await s.f.app.receive({ ...turn, revision: 2, text: "/queue Make a page for Sunday" })
  assert.equal(edited.id, middle.id)
  assert.equal(edited.session, first.session)
  assert.notEqual(current.session, first.session)
  assert.equal(edited.dependency, first.id)
  assert.equal(get(tail.id).dependency, middle.id)
  assert.equal(edited.revision, 2)
  await restart()
  assert.equal(get(middle.id).attempt, 0)
  assert.match((await say("/queue")).outcome!.text, /Nothing queued/)
  assert.match((await say("/progress")).outcome!.text, new RegExp(current.id.slice(0, 8)))
  assert.match((await say("/progress " + middle.id.slice(0, 8))).outcome!.text, /Queued here after/)
  const correction = await say("Saturday*")
  assert.equal(correction.id, current.id)
  await finish(first)
  await s.f.install.poll()
  assert.equal(get(middle.id).state, "waiting")
  assert.equal(get(tail.id).attempt, 0)
  assert.equal(s.f.app.inbox.focus(current.focus)?.active, current.id)
  await finish(middle)
  await s.f.install.poll()
  assert.equal(get(middle.id).state, "done")
  assert.match(get(middle.id).text, /Sunday/)
  assert.equal(get(tail.id).outcome!.text, "48")
  assert.equal(get(current.id).state, "waiting")
})

test("old command edits and delayed reminder setup cannot change current focus or model", async (t) => {
  const s = room(t),
    { say } = s
  const change = s.f.world.turn("/model sol")
  await s.f.app.receive(change)
  const old = await say("Remind me in 20 minutes to check the oven")
  const reset = s.f.world.turn("/reset")
  await s.f.app.receive(reset)
  const current = await say("Make a page for Saturday")
  const { inbox } = s.f.app
  inbox.activate(old)
  const a = await s.f.app.receive({ ...change, revision: 2, text: "/model luna" })
  const b = await s.f.app.receive({ ...reset, revision: 2 })
  assert.equal(a.state, "failed")
  assert.equal(b.state, "failed")
  assert.equal(inbox.focus(current.focus)?.model, undefined)
  assert.equal(inbox.focus(current.focus)?.session, current.session)
  assert.equal(inbox.focus(current.focus)?.active, current.id)
  assert.equal((await say("Sunday*")).id, current.id)
})

test("a build status question looks past a recent timer, prefers started work and disambiguates unrelated builds", async (t) => {
  const s = room(t),
    { say } = s
  const a = await say("Make a page for the solstice")
  const next = await say("/queue Make a page for Sunday")
  const timer = await say("Remind me in 40 minutes to build the shelf")
  for (const q of [
    "How's the build going?",
    "Any progress on the page?",
    "Where are we with the solstice page?",
    "How’s that project coming along?",
  ]) {
    const answer = (await say(q)).outcome!.text
    assert.match(answer, new RegExp(a.id.slice(0, 8)), q)
    assert.doesNotMatch(answer, new RegExp(next.id.slice(0, 8)), q)
  }
  assert.match((await say("/progress")).outcome!.text, new RegExp(timer.id.slice(0, 8)))
  const b = await say("Build a website for the hike")
  await say("Remind me in 15 minutes to go")
  const choices = (await say("How’s the build going?")).outcome!.text
  assert.match(choices, /Which request/)
  assert.match(choices, new RegExp(a.id.slice(0, 8)))
  assert.match(choices, new RegExp(b.id.slice(0, 8)))
  assert.doesNotMatch(choices, new RegExp(next.id.slice(0, 8)))
  assert.match((await say("How’s the hike website going?")).outcome!.text, new RegExp(b.id.slice(0, 8)))
  assert.equal(s.get(timer.id).state, "waiting")
  assert.equal(s.get(next.id).attempt, 0)
  assert.equal(s.f.world.runner.starts, 2)
})

test("a foreground request between acceptance and handoff has progress and can be stopped", async (t) => {
  const s = room(t)
  const r = s.f.app.accept(s.f.world.turn("Explain the new revision"))
  const id = r.request
  s.f.app.inbox.claim(s.get(id), minute)
  assert.match((await s.say("/progress")).outcome!.text, new RegExp(id.slice(0, 8)))
  assert.match((await s.say("/stop")).outcome!.text, /Stopped/)
  assert.equal(s.get(id).state, "cancelled")
})
