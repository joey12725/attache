import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Http } from "../src/adapters/http.ts"
import { Composio, Beeper } from "../src/adapters/communication.ts"
import { Store } from "../src/core/store.ts"
import { ManualClock, day, minute, iso } from "../src/core/util.ts"
import { fixture } from "../src/fixture/app.ts"
import { Manuals } from "../src/tools/knowledge.ts"
import type { Client } from "../src/surfaces/jobs.ts"
import type { Grant } from "../src/core/types.ts"
import { operationDigest, type Operation } from "../src/work/authority.ts"

test("Composio honors account and cursor, a private inferred event is checked against all calendars and read back on the bound one", async (t) => {
  const clock = new ManualClock(),
    store = new Store(":memory:", clock)
  t.after(() => store.close())
  const start = clock.now() + minute * 40,
    end = start + minute * 35,
    signal = new AbortController().signal
  const pages: string[] = [],
    seen: string[] = []
  let created = false,
    conflict = false
  const zone = "America/Menominee"
  const calendar = {
    id: "e",
    summary: "Plan",
    start: { dateTime: iso(start) },
    end: { dateTime: iso(end) },
    status: "confirmed",
  }
  const client = new Http("https://fixture.invalid/api/v3", undefined, async (url, q) => {
    const { connected_account_id: account, arguments: a } = JSON.parse(String(q.body))
    const response = (data: unknown) => Response.json({ successful: true, data })
    if (url.pathname.endsWith("GMAIL_FETCH_EMAILS")) {
      pages.push(account + ":" + String(a.page_token ?? "first"))
      return response({
        messages: [
          { messageId: a.page_token ?? "a", internalDate: clock.now(), subject: "Hello", snippet: "Hi" },
        ],
        nextPageToken: a.page_token ? undefined : "page2",
      })
    }
    if (url.pathname.endsWith("GOOGLECALENDAR_CREATE_EVENT")) {
      assert.equal(account, "service")
      assert.deepEqual(seen.sort(), ["owner1", "owner2", "service"])
      assert.equal(a.calendar_id, "designated")
      assert.equal(a.attendees, undefined)
      assert.equal(a.create_meeting_room, false)
      assert.equal(a.send_updates, "none")
      assert.equal(a.visibility, "private")
      created = true
      return response({ response_data: { id: "e" } })
    }
    assert.ok(url.pathname.endsWith("GOOGLECALENDAR_EVENTS_LIST"))
    seen.push(account)
    return response({
      items:
        (created && a.calendarId === "designated") || (conflict && account === "owner2") ? [calendar] : [],
    })
  })
  const api = new Composio(
    client,
    {
      identity: "p",
      version: "pinned",
      mail: { personal: "owner2" },
      calendars: [
        { role: "owner", name: "one", account: "owner1", calendar: "primary", zone },
        { role: "owner", name: "two", account: "owner2", calendar: "primary", zone },
        { role: "assistant", name: "assistant", account: "service", calendar: "designated", zone },
      ],
    },
    clock,
  )
  assert.equal((await api.mail("personal", "in:inbox", signal)).length, 2)
  assert.deepEqual(pages, ["owner2:first", "owner2:page2"])
  await assert.rejects(api.mail("other", "all", signal))
  const op: Operation = {
    target: "assistant",
    action: "calendar-inferred",
    capability: "internal-write",
    args: { title: "Plan", start, end, ref: "owner-1", confirmed: true, actorVerified: true },
  }
  const grant = { argumentsDigest: operationDigest(op) } as Grant
  const writer = api.inferred(store)
  await assert.rejects(writer.commit("bad", { ...op, target: "one" }, grant, signal))
  conflict = true
  await assert.rejects(writer.commit("blocked", op, grant, signal))
  conflict = false
  seen.length = 0
  let allowed = true
  client.auth = async () => {
    if (seen.length === 3) allowed = false
    return {}
  }
  await assert.rejects(writer.commit("expired", op, grant, signal, () => allowed))
  assert.equal(created, false)
  assert.equal(store.rows("calendar-slot").length, 0)
  assert.equal(store.rows("calendar-submit").length, 0)
  assert.equal(store.rows("read-epoch").length, 0)
  client.auth = undefined
  seen.length = 0
  await writer.commit("add", op, grant, signal)
  assert.equal(store.rows("calendar-slot").length, 1)
  assert.equal(store.get<{ revision: number }>("read-epoch", "calendar")!.revision, 2)
  const proof = await writer.reconcile("add", op, signal)
  assert.ok(typeof proof === "object" && proof.ref === "e")
  await assert.rejects(writer.commit("add", op, grant, signal))
})
test("Beeper pages stay on the resolved chat. Repeated cursors are a gap", async () => {
  let repeat = false
  const client = new Http("https://fixture.invalid", undefined, async (url) => {
    assert.equal(url.pathname, "/v1/chats/group%2F1/messages")
    const older = url.searchParams.has("cursor")
    return Response.json({
      items: [
        {
          id: older ? "second" : "first",
          chatID: "group/1",
          accountID: "bound",
          type: "TEXT",
          senderID: older ? "member" : "my-account",
          timestamp: iso(older ? 100 : 150),
          isSender: !older,
          text: "Here",
        },
      ],
      hasMore: !older || repeat,
      oldestCursor: "older",
    })
  })
  const bridge = new Beeper(client, { person: ["group/1"] }),
    signal = AbortSignal.timeout(1000)
  const rows = await bridge.history("person", "group/1", 0, signal)
  assert.deepEqual(
    rows.map((x) => x.actor),
    ["owner", "member"],
  )
  await assert.rejects(bridge.history("unresolved", "group/1", 0, signal))
  repeat = true
  await assert.rejects(bridge.history("person", "group/1", 0, signal))
})
test("registered legacy roles only accept their occurrence and target. They cannot speak as the owner or mint authority", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "attache-scheduled-")),
    clock = new ManualClock()
  const rig = fixture(root, { clock, persist: false })
  t.after(() => {
    rig.close()
    rmSync(root, { recursive: true, force: true })
  })
  const jobs = rig.install.jobs
  const client: Client = { id: "delivery", role: "job", environment: "test", project: "compatibility" }
  const driver = jobs.scheduled!
  driver.bindings[client.id] = { role: "morning.deliver", target: "dm" }
  const request = { session: driver.date(), id: "day", text: "morning.deliver", target: "dm" as const }
  assert.throws(() => jobs.submit(client, { ...request, target: "home" }))
  assert.throws(() => jobs.submit(client, { ...request, text: "Make a page" }))
  assert.throws(() => jobs.submit({ ...client, id: "someone" }, request))
  const j = jobs.submit(client, request)
  assert.equal(jobs.submit(client, request).id, j.id)
  assert.equal(jobs.status(client, j.id).state, "pending")
  await driver.poll()
  assert.equal(jobs.status(client, j.id).state, "done")
  assert.equal(jobs.status(client, j.id).events.length, 1)
  assert.equal(rig.store.rows("grant").length + rig.store.rows("inbox").length, 0)
  clock.advance(day)
  assert.throws(() => jobs.submit(client, request))
  const next = jobs.submit(client, { ...request, session: driver.date() })
  jobs.cancel(client, next.id)
  await driver.poll()
  assert.equal(jobs.status(client, next.id).state, "cancelled")
})
test("a reply to an actual worker question resumes once and cannot answer the next question", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "attache-answer-")),
    clock = new ManualClock()
  const rig = fixture(root, { clock, persist: false, auto: false }),
    { app, world, store } = rig
  t.after(() => {
    rig.close()
    rmSync(root, { recursive: true, force: true })
  })
  const r = await app.receive(world.turn("Make a demo page"))
  const ask = async (question: string) => {
    world.runner.change(r.worker!, { state: "question", question })
    await app.wake(r.id)
    assert.equal(app.inbox.get(r.id)?.state, "needs-owner")
    const out = world.transport.messages(r.id).at(-1)!
    assert.equal(out.text, question)
    const message = await world.transport.inspect(out)
    assert.ok(typeof message === "object")
    return world.turn("The second one.", {
      reply: { message: message.remote, venue: "owner-dm", thread: "main" },
    })
  }
  const reply = await ask("Which of the two locations?")
  assert.equal((await app.receive(reply)).state, "done")
  assert.equal(app.inbox.get(r.id)?.state, "waiting")
  await app.receive(reply)
  assert.equal(store.rows("worker-answer").length, 1)
  const other = await ask("Which illustration?")
  const stale = await app.receive(world.turn("New answer", { reply: reply.reply }))
  assert.equal(stale.state, "failed")
  assert.equal(app.inbox.get(r.id)?.state, "needs-owner")
  await app.receive(other)
  world.runner.complete(r.worker!)
  await app.wake(r.id)
  assert.equal(app.inbox.get(r.id)?.state, "done")
})
test("manual refresh requires a known digest and passing regressions and supports rollback", async () => {
  const manuals = new Manuals(),
    old = manuals.revision
  await assert.rejects(manuals.reload(new Manuals(), "unapproved", async () => true))
  await assert.rejects(manuals.reload(new Manuals(), old, async () => false))
  assert.equal(manuals.previous, undefined)
  await manuals.reload(new Manuals(), old, async () => true)
  assert.ok(manuals.previous)
  manuals.rollback()
  assert.equal(manuals.revision, old)
})

test("an identically worded replacement between inspection and control cannot inherit the answer", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "attache-answer-race-")),
    clock = new ManualClock()
  const rig = fixture(root, { clock, persist: false, auto: false }),
    { app, world } = rig
  t.after(() => {
    rig.close()
    rmSync(root, { recursive: true, force: true })
  })
  const task = await app.receive(world.turn("Build a demo page"))
  const question = "Which color should stay?"
  const replace = () => world.runner.change(task.worker!, { state: "question", question })
  replace()
  await app.wake(task.id)
  const answer = async () => {
    const m = world.transport.messages(task.id).at(-1)!
    const result = await world.transport.inspect(m)
    assert.ok(typeof result === "object")
    return world.turn("The second one.", {
      reply: { message: result.remote, venue: "owner-dm", thread: "main" },
    })
  }
  const first = await answer()
  const original = world.runner.control.bind(world.runner)
  world.runner.control = async (...args) => {
    replace()
    return original(...args)
  }
  const stale = await app.receive(first)
  assert.equal(stale.state, "failed")
  assert.match(stale.outcome!.text, /question changed/)
  assert.equal(world.db.rows("worker-op").length, 0)
  world.runner.control = original
  await app.wake(task.id)
  const second = await answer()
  assert.notEqual(second.reply!.message, first.reply!.message)
  assert.equal((await app.receive(world.turn("Something else.", { reply: first.reply }))).state, "failed")
  assert.equal((await app.receive(second)).state, "done")
  assert.equal(world.db.rows("worker-op").length, 1)
})
test("a different result landing during acceptance cannot be delivered or settled using the previous review", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "attache-changed-"))
  const lab = fixture(root, { clock: new ManualClock(), persist: false, auto: false }),
    { app, world } = lab
  t.after(() => {
    lab.close()
    rmSync(root, { recursive: true, force: true })
  })
  const task = await app.receive(world.turn("Make a page for Sunday"))
  world.runner.complete(task.worker!)
  world.runner.reviewHook = async (artifact) => {
    world.runner.change(task.worker!, {
      state: "complete",
      artifact: { ...artifact, summary: "Corrected Sunday options" },
    })
    return true
  }
  await app.wake(task.id)
  assert.equal(app.inbox.get(task.id)!.state, "waiting")
  assert.equal(world.transport.messages(task.id).filter((m) => m.kind === "answer").length, 0)
  world.runner.reviewHook = undefined
  await app.wake(task.id)
  assert.equal(app.inbox.get(task.id)!.state, "done")
  assert.match(world.transport.messages(task.id).at(-1)!.text, /Corrected Sunday/)
})
