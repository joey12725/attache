import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fixture } from "../src/fixture/app.ts"
import { ManualClock, minute } from "../src/core/util.ts"
import { Plane } from "../src/adapters/plane.ts"
import { Http } from "../src/adapters/http.ts"
import { exampleSite } from "../src/fixture/site.ts"
import type { Input } from "../src/core/types.ts"

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "attache-tasks-")),
    clock = new ManualClock()
  const lab = fixture(root, { clock, persist: false, auto: false })
  t.after(() => {
    lab.close()
    rmSync(root, { recursive: true, force: true })
  })
  const row = {
    project: "p",
    name: "Confirm head count",
    target_date: undefined as string | null | undefined,
    id: "one",
    sequence_id: 42,
    state: "a",
    assignees: ["person"],
    updated_at: "before",
  }
  const data = {
    identity: "agent",
    posts: 0,
    reads: 0,
    disconnect: false,
    stale: false,
    changeAt: 0,
    missing: false,
    index: 0,
    duplicate: false,
  }
  const base = "/api/v1/workspaces/lab/",
    items = base + "projects/p/work-items/"
  const port = new Plane(
    new Http("https://fixture.invalid", undefined, async (url, init) => {
      if (url.pathname === "/api/v1/users/me/") return Response.json({ id: data.identity })
      if (url.pathname === base + "work-items/LAB-42/") {
        if (++data.reads === data.changeAt) row.assignees = ["other"]
        return Response.json(row)
      }
      if (url.pathname === items) {
        data.index++
        if (data.missing) return new Response(null, { status: 503 })
        if (!url.searchParams.has("cursor"))
          return Response.json({ results: [row], next_cursor: "1:1:0", next_page_results: true })
        assert.equal(url.searchParams.get("cursor"), "1:1:0")
        return Response.json({
          results: [
            data.duplicate
              ? row
              : { ...row, id: "two", sequence_id: 43, name: "Confidential other", assignees: ["other"] },
          ],
          next_page_results: false,
        })
      }
      assert.equal(url.pathname, items + "one/")
      if (init.method === "PATCH") {
        assert.deepEqual(JSON.parse(String(init.body)), { state: "e" })
        data.posts++
        row.state = "e"
        row.updated_at = "new"
        if (data.disconnect) throw Error("disconnected")
        return Response.json(row)
      }
      return Response.json(data.stale ? { ...row, state: "a" } : row)
    }),
    lab.store,
    exampleSite().plane,
  )
  const ask = (text: string, extra: Partial<Input> = {}) => lab.app.receive(lab.world.turn(text, extra))
  return { ...lab, ask, clock, port, data, row }
}
test("Plane changes just the verified key and state. Losing the PATCH response never repeats a write", async (t) => {
  const { install, port, data, world, app, ask } = setup(t)
  install.tasks.port = port
  data.disconnect = true
  const turn = world.turn("Please mark LAB-42 as done.")
  const done = await app.receive(turn)
  assert.equal(done.state, "done")
  assert.equal(done.outcome?.url, "https://plane.invalid/lab/projects/p/issues/one/")
  assert.match(done.outcome!.text, /Completed LAB-42/)
  assert.equal((await app.receive(turn)).proof, done.proof)
  assert.match((await ask("Close LAB-42")).outcome!.text, /already complete/)
  assert.equal(data.posts, 1)
  assert.equal(world.board.creates, 0)
})
test("direct permission is checked against project, assistant identity, assignment and version at commit", async (t) => {
  const { install, port, data, ask, row } = setup(t)
  install.tasks.port = port
  const text = "Complete LAB-42"
  assert.equal((await ask(text, { audience: "shared" })).state, "failed")
  assert.equal((await ask("Complete XYZ-42")).state, "failed")
  row.project = "other"
  assert.equal((await ask(text)).state, "failed")
  row.project = "p"
  data.identity = "person"
  assert.equal((await ask(text)).state, "failed")
  data.identity = "agent"
  data.changeAt = data.reads + 2
  assert.equal((await ask(text)).state, "failed")
  assert.equal(data.posts, 0)
})
test("stale state after update resumes a read-only verification with no extra Plane work", async (t) => {
  const { install, port, data, ask, app, clock, world } = setup(t)
  install.tasks.port = port
  data.stale = true
  const waiting = await ask("Close LAB-42")
  assert.equal(waiting.state, "waiting")
  clock.advance(minute)
  await app.tick(true)
  assert.equal(app.inbox.get(waiting.id)?.state, "waiting")
  data.stale = false
  clock.advance(minute)
  await app.tick(true)
  assert.equal(app.inbox.get(waiting.id)?.state, "done")
  assert.equal(data.posts, 1)
  assert.equal(world.board.creates, 0)
})
test("open work search uses every page and excludes outsiders. An expired or incomplete view never becomes a clear task list", async (t) => {
  const { install, port, data, ask, clock } = setup(t)
  install.tasks.port = port
  const r = await ask("Show my open tasks about head count")
  assert.equal(r.state, "done")
  assert.match(r.outcome!.text, /LAB-42/)
  assert.doesNotMatch((await ask("Show my tasks")).outcome!.text, /other/)
  assert.equal(data.index, 2)
  data.missing = true
  clock.advance(6 * minute)
  assert.equal((await ask("Show my tasks")).state, "failed")
  data.missing = false
  clock.advance(6 * minute)
  data.duplicate = true
  assert.equal((await ask("Show my tasks")).state, "failed")
})
test("owner confirmation of an actual commitment closes the intake, resolves the Plane projection and cancels the pending reminder", async (t) => {
  const { install, ask, clock, world, app } = setup(t)
  const now = clock.now(),
    owner = app.settings.profile.principalRef
  install.intake.check = async () => ({ complete: true, through: clock.now(), rows: [] })
  const id = install.intake.add({
    ref: "meeting",
    version: 1,
    source: "wave",
    observed: now - minute,
    known: now,
    principal: owner,
    actor: owner,
    counterparty: "friends",
    topic: "event",
    occasion: "friday",
    action: "Check the head count",
    acceptance: "I’ll get it.",
    waitingOn: owner,
    confidence: 1,
    accepted: true,
    due: now + minute,
    remind: true,
  })!
  await install.intake.poll()
  const answer = await ask("I finished LAB-1")
  assert.equal(answer.state, "done")
  assert.equal(app.inbox.get(id)?.state, "done")
  assert.equal(app.inbox.get(id)?.proof, answer.current)
  assert.equal(world.board.items().length, 1)
  assert.equal(world.board.items()[0].projection.state, "done")
  clock.advance(minute)
  await install.poll()
  assert.equal(world.transport.messages(id).length, 0)
})
test("a personal instruction cannot manufacture a completion receipt on ongoing assistant work", async (t) => {
  const { ask, app, world } = setup(t)
  const worker = await ask("Make a page for Friday")
  assert.equal(worker.state, "waiting")
  const answer = await ask("Mark LAB-1 done")
  assert.equal(answer.state, "failed")
  assert.equal(app.inbox.get(worker.id)?.state, "waiting")
  assert.equal(world.board.items()[0].projection.receipt, undefined)
})

test("Plane reserves a submission only after login while both the revision and grant still hold", async (t) => {
  const { install, port, data, ask, store } = setup(t)
  install.tasks.port = port
  port.api.auth = async () => {
    if (data.reads === 2) for (const r of store.rows("grant")) store.remove("grant", r.id)
    return {}
  }
  assert.equal((await ask("Complete LAB-42")).state, "failed")
  assert.equal(data.posts, 0)
  assert.equal(store.rows("task-submit").length, 0)
})

test("delivered ordering survives a changed index and complete rechecks the exact row on Plane", async (t) => {
  const { install, port, ask, data, app, world } = setup(t)
  const open = port.openTasks.bind(port)
  let reverse = false
  port.openTasks = async (signal) => {
    const [real] = await open(signal)
    const other = { ...real, key: "LAB-55", title: "Buy limes", version: "other", id: "limes" }
    return reverse ? [real, other] : [other, real]
  }
  install.tasks.port = port
  const list = await ask("What's on my plate?")
  assert.match(list.outcome!.text, /1\. Buy limes.*\n2\. Confirm head count/)
  reverse = true
  await install.tasks.refresh(true)
  const read = await ask("Who's handling the second one?")
  assert.match(read.outcome!.text, /LAB-42.*assigned to you/)
  const turn = world.turn("Mark that one done.")
  assert.match((await app.receive(turn)).outcome!.text, /Completed LAB-42/)
  await app.receive(turn)
  assert.equal(data.posts, 1)
})

test("a numbered reply to the delivered answer works after a topic change. A free floating or cross-thread number cannot authorize it", async (t) => {
  const { install, port, ask, app, data } = setup(t)
  install.tasks.port = port
  const list = await ask("Show my open tasks")
  const sent = app.outbox.letters(String(list.payload!.group))[0].receipt!
  const reply = { venue: "owner-dm", thread: "main", message: sent.remote }
  await ask("What time is it?")
  assert.equal((await ask("Complete the first one")).state, "failed")
  assert.equal(
    (await ask("Mark task number one as complete", { thread: "different", reply })).state,
    "failed",
  )
  assert.equal((await ask("Mark the first one done", { reply: { ...reply, revision: 8 } })).state, "failed")
  assert.equal(data.posts, 0)
  const done = await ask("Can you mark the first one as done?", { reply })
  assert.match(done.outcome!.text, /Completed LAB-42/)
  assert.equal(data.posts, 1)
})

test("a cached or late task number cannot grant a new target after edits, scope or version changes", async (t) => {
  const { install, port, ask, app, world, data, row, clock } = setup(t)
  install.tasks.port = port
  const source = world.turn("Show my tasks")
  const reply = { venue: "owner-dm", thread: "main", message: source.message, revision: 1 }
  await app.receive(source)
  assert.equal((await ask("Mark the second one done")).state, "failed")
  const instruction = "Mark that task done"
  assert.equal((await ask(instruction, { reply, device: "new" })).state, "failed")
  assert.equal((await ask(instruction, { reply, audience: "shared" })).state, "failed")
  row.name = "Confirm a different delivery"
  assert.match((await ask(instruction, { reply })).outcome!.text, /changed/)
  row.name = "Confirm head count"
  await app.receive(world.turn("What time is it?", { message: source.message, revision: 2 }))
  assert.equal((await ask(instruction, { reply })).state, "failed")
  await ask("Check LAB-42")
  clock.advance(6 * minute)
  assert.equal((await ask(instruction)).state, "failed")
  assert.equal(data.posts, 0)
})

test("a lost delivery receipt cannot turn an unshown task into permission to close it", async (t) => {
  const { install, port, ask, app, world, data, clock } = setup(t)
  install.tasks.port = port
  world.transport.drop = 1
  const list = await ask("Show my tasks")
  assert.equal(list.state, "delivering")
  assert.equal((await ask("Mark that one done")).state, "failed")
  clock.advance(6 * minute)
  await app.tick()
  const expired = world.transport.messages(list.id)
  assert.equal(expired.length, 1)
  assert.match(expired[0].text, /expired/)
  assert.doesNotMatch(expired[0].text, /head count/)
  assert.equal(data.posts, 0)
})

test("a handoff that is actually the owner's promise can be closed from the list without a duplicate issue", async (t) => {
  const { install, ask, clock, app, world } = setup(t)
  const now = clock.now(),
    owner = app.settings.profile.principalRef
  install.intake.check = async () => ({ complete: true, through: clock.now(), rows: [] })
  const id = install.intake.add({
    ref: "dinner",
    version: 1,
    source: "wave",
    observed: now - minute,
    known: now,
    principal: owner,
    actor: owner,
    counterparty: "friends",
    topic: "dinner",
    occasion: "thursday",
    action: "Confirm dinner for six",
    acceptance: "I’ll check.",
    waitingOn: owner,
    confidence: 1,
    accepted: true,
    due: now + minute,
    remind: true,
  })!
  await install.intake.poll()
  const due = await ask("What have I got due today?")
  assert.match(due.outcome!.text, /9:01 AM CST.*Confirm dinner for six.*LAB-1/)
  const list = await ask("What open tasks do I have?")
  assert.match(list.outcome!.text, /LAB-1/)
  const done = await ask("I finished the first one.")
  assert.match(done.outcome!.text, /Completed LAB-1/)
  assert.equal(app.inbox.get(id)?.proof, done.current)
  assert.equal(world.board.items().length, 1)
  clock.advance(2 * minute)
  await install.poll()
  assert.equal(world.transport.messages(id).length, 0)
})

test("an uncertain completion continues to verify its original ID after the list expires and the owner moves on", async (t) => {
  const { install, port, ask, app, data, clock } = setup(t)
  install.tasks.port = port
  await ask("Show me LAB-42")
  data.stale = true
  const closing = await ask("Close it")
  assert.equal(closing.state, "waiting")
  await ask("What time is it?")
  clock.advance(6 * minute)
  data.stale = false
  await app.tick(true)
  assert.equal(app.inbox.get(closing.id)?.state, "done")
  assert.match(app.inbox.get(closing.id)!.outcome!.text, /Completed LAB-42/)
  assert.equal(data.posts, 1)
})

test("a second owner turn during authentication cannot redirect or erase the confirmed target", async (t) => {
  const { install, port, ask, data } = setup(t)
  install.tasks.port = port
  await ask("Show my tasks")
  const held = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>()
  port.api.auth = async () => {
    if (data.reads === 1) {
      held.resolve()
      await resume.promise
    }
    return {}
  }
  const closing = ask("Mark it done")
  await held.promise
  const side = await ask("What is 45 + 2?")
  assert.match(side.outcome!.text, /47/)
  resume.resolve()
  assert.match((await closing).outcome!.text, /Completed LAB-42/)
  assert.equal(data.posts, 1)
})

test("a revision of the source message during the final login prevents dispatch", async (t) => {
  const { install, port, ask, world, app, data } = setup(t)
  install.tasks.port = port
  const source = world.turn("Show my tasks")
  await app.receive(source)
  let edited = false
  port.api.auth = async () => {
    if (data.reads === 2 && !edited) {
      edited = true
      await app.receive(world.turn("What time is it?", { message: source.message, revision: 2 }))
    }
    return {}
  }
  await ask("Mark it done")
  assert.equal(edited, true)
  assert.equal(data.posts, 0)
})

test("Plane due dates are civil days. A follow-up reads only owner tasks and can resolve one by its verified version", async (t) => {
  const { port, install, row, ask, data } = setup(t)
  install.tasks.port = port
  row.target_date = "2026-12-12"
  const now = await ask("What's due today?")
  assert.doesNotMatch(now.outcome!.text, /head count|Confidential|overdue/)
  const due = await ask("What about tomorrow?")
  assert.match(due.outcome!.text, /Sat, Dec 12, 2026.*Confirm head count.*LAB-42/)
  assert.equal(due.outcome?.private, true)
  assert.equal(data.index, 2)
  assert.match((await ask("Mark the first one done")).outcome!.text, /Completed LAB-42/)
  assert.equal(data.posts, 1)
})
test("changed target dates change the task version even with an unchanged updated_at", async (t) => {
  const { port, install, row, ask, data } = setup(t)
  install.tasks.port = port
  row.target_date = "2026-12-10"
  assert.match((await ask("What's overdue?")).outcome!.text, /Dec 10.*overdue.*head count/)
  row.target_date = "2026-12-18"
  const changed = await ask("I finished the first one")
  assert.equal(changed.state, "failed")
  assert.equal(data.posts, 0)
  assert.doesNotMatch((await ask("Any deadlines this week?")).outcome!.text, /Confirm head/)
  assert.match((await ask("And next week?")).outcome!.text, /Dec 18.*Confirm head count/)
})
test("missing fields, conflicts and invalid dates never establish an all-clear", async (t) => {
  const { port, install, row, ask, data } = setup(t)
  install.tasks.port = port
  const unknown = await ask("What tasks are due this week?")
  assert.match(unknown.outcome!.text, /couldn’t verify dates on 1/)
  row.target_date = null
  await install.tasks.refresh(true)
  assert.doesNotMatch((await ask("What’s due today?")).outcome!.text, /couldn’t verify|head count/)
  row.target_date = "2027-02-29"
  await assert.rejects(install.tasks.refresh(true))
  const bad = await ask("What’s due today?")
  assert.equal(bad.state, "failed")
  assert.match(bad.outcome!.text, /couldn’t verify/)
  assert.equal(data.posts, 0)
})
test("when a newer refresh finishes first a late Plane response cannot replace it, including after a discarded read", async (t) => {
  const { port, install, row, ask } = setup(t)
  install.tasks.port = port
  row.target_date = "2026-12-11"
  const original = await port.openTasks(new AbortController().signal)
  let release!: () => void
  const slow = new Promise<void>((ok) => {
    release = ok
  })
  port.openTasks = async () => {
    await slow
    return original
  }
  const old = install.tasks.refresh(true)
  port.openTasks = async () => original.map((r) => ({ ...r, dueDate: "2026-12-12" }))
  await install.tasks.refresh(true)
  release()
  await assert.rejects(old)
  assert.doesNotMatch((await ask("Anything due today?")).outcome!.text, /head count/)
  assert.match((await ask("What about tomorrow?")).outcome!.text, /head count/)
  port.openTasks = async () => original
  const read = install.tasks.refresh(true)
  install.tasks.invalidate()
  await assert.rejects(read)
  assert.equal(install.tasks.store.get("task-cache", "index"), undefined)
})
test("deadlines never cross a private boundary or retain an expired list as a different day", async (t) => {
  const { port, install, row, ask, data, clock, world } = setup(t)
  install.tasks.port = port
  row.target_date = "2026-12-11"
  for (const source of [{ audience: "shared" as const }, { source: "glasses" as const, consent: false }]) {
    assert.doesNotMatch((await ask("What's due today?", source)).outcome!.text, /head count/)
  }
  assert.equal(data.index, 0)
  world.transport.drop = 1
  const r = await ask("What's due today?")
  assert.equal(r.state, "delivering")
  row.assignees = ["other"]
  await install.tasks.refresh(true)
  clock.advance(20_000)
  await install.poll()
  const messages = world.transport.messages(r.id)
  assert.equal(messages.length, 1)
  assert.doesNotMatch(messages[0].text, /head count|LAB-42/)
  assert.equal(data.posts, 0)
})

test("a one-turn rundown connects the next confirmed meeting, a tentative overlap, a planned alert and today's due work", async (t) => {
  const { ask, port, install, row, provider, data, world, app } = setup(t)
  install.tasks.port = port
  row.target_date = "2026-12-11"
  const job = await ask("Make a page for Saturday.")
  const reminder = await ask("Remind me when to leave for my Design review")
  const result = await ask("What's on deck?")
  assert.equal(result.state, "done")
  assert.equal(result.outcome?.private, true)
  const message = result.outcome!.text
  assert.match(message, /Next · Design review at 9:45 AM CST \(in 45 min\)/)
  assert.match(message, /Overlap · Penciled in \(tentative\) and Design review/)
  assert.match(message, /Planned reminder · 9:18 AM CST/)
  assert.match(message, /Due today · Confirm head count \[LAB-42\]/)
  assert.doesNotMatch(message, /Confidential|Saturday|running|LAB-43/)
  assert.equal((await ask("Where is it?")).outcome!.text, "Riverside Studio")
  assert.match((await ask("Can I make it if I leave in twenty minutes?")).outcome!.text, /8 minutes early/)
  assert.equal(provider.calls, 0)
  assert.equal(data.posts, 0)
  assert.equal(world.transport.messages(result.id).length, 1)
  for (const r of [job, reminder]) assert.equal(app.inbox.get(r.id)?.state, "waiting")
})
test("a mixed rundown does not issue task numbers or let an unavailable source imply a clear day", async (t) => {
  const { ask, port, install, row, data } = setup(t)
  install.tasks.port = port
  row.target_date = "2026-12-11"
  const lookup = install.wiring.lookup!
  const original = lookup.calendar
  lookup.calendar = async () => ({ events: [], complete: false, checked: 0 })
  const partial = await ask("Give me a quick rundown of my day.")
  assert.match(partial.outcome!.text, /couldn’t verify your calendar.*\nDue today.*LAB-42/)
  assert.doesNotMatch(partial.outcome!.text, /No more busy/)
  await ask("Mark the first one done.")
  assert.equal(data.posts, 0)
  data.missing = true
  install.tasks.invalidate()
  lookup.calendar = original
  const incomplete = await ask("What's on tap today?")
  assert.match(incomplete.outcome!.text, /Design review/)
  assert.match(incomplete.outcome!.text, /couldn’t check your Plane deadlines/)
  assert.doesNotMatch(incomplete.outcome!.text, /No open Plane/)
  lookup.calendar = async () => {
    throw Error()
  }
  assert.equal((await ask("What's on deck?")).state, "failed")
})
test("tomorrow’s rundown needs a fresh private conversation and keeps undated tasks separate from stale evidence", async (t) => {
  const { ask, port, install, row, data, clock } = setup(t)
  row.target_date = "2026-12-12"
  install.tasks.port = port
  let reads = 0
  const p = install.wiring.lookup!,
    read = p.calendar
  p.calendar = async (s, r) => {
    reads++
    return read(s, r)
  }
  for (const extra of [
    { source: "speaker" as const, audience: "shared" as const, room: "Kitchen" },
    { source: "glasses" as const, consent: false },
  ]) {
    const r = await ask("What's on deck tomorrow?", extra)
    assert.doesNotMatch(r.outcome!.text, /head count|Design review|LAB/)
  }
  assert.equal(data.index, 0)
  assert.equal(reads, 0)
  const first = await ask("What's on deck for me today?")
  assert.match(first.outcome!.text, /No open Plane tasks due today/)
  assert.match((await ask("What about tomorrow?")).outcome!.text, /Due tomorrow · Confirm head count/)
  assert.equal(reads, 2)
  clock.advance(6 * minute)
  assert.doesNotMatch((await ask("How about tomorrow?")).outcome!.text, /head count/)
})
test("an interrupted rundown is refreshed from current receipts before delivery, without repeating a background reminder", async (t) => {
  const { ask, port, install, row, world, clock, app, cal } = setup(t)
  row.target_date = "2026-12-11"
  install.tasks.port = port
  const r = await ask("Remind me in 20 minutes to check the oven")
  world.transport.drop = 1
  const view = await ask("What's on deck?")
  assert.match(view.outcome!.text, /Design review[\s\S]*oven[\s\S]*Confirm head/)
  assert.equal(view.state, "delivering")
  await ask("Cancel my reminder")
  cal.find((e) => e.id === "next")!.title = "Changed appointment"
  row.target_date = "2026-12-12"
  await install.tasks.refresh(true)
  clock.advance(20_000)
  await app.tick()
  await app.tick()
  const delivered = world.transport.messages(view.id)
  assert.equal(delivered.length, 1)
  assert.doesNotMatch(delivered[0].text, /Design review|oven|Confirm head/)
  assert.match(delivered[0].text, /Changed appointment/)
  assert.equal(app.inbox.get(r.id)?.state, "cancelled")
})
