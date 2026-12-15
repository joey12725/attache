import { Interchange } from "../src/ops/interchange.ts"
import type { Composio } from "../src/adapters/communication.ts"
import {
  calendarDigest,
  expireCalendar,
  listDigest,
  sourceScope,
  SourceVersions,
} from "../src/discovery/versions.ts"
import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { setImmediate } from "node:timers/promises"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { ManualClock, minute } from "../src/core/util.ts"
import { fixture } from "../src/fixture/app.ts"
import type { Input } from "../src/core/types.ts"

function lab(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "attache-next-"))
  const clock = new ManualClock(),
    s = fixture(root, { clock, persist: false })
  const ask = async (text: string, extra: Partial<Input> = {}) =>
    (await s.app.receive(s.world.turn(text, extra))).outcome?.text
  const port = s.install.wiring.lookup!,
    calendar = port.calendar,
    list = port.list
  const calls = { calendar: 0, list: 0 }
  port.calendar = async (signal) => {
    calls.calendar++
    return calendar(signal)
  }
  port.list = async (name, signal) => {
    calls.list++
    return list(name, signal)
  }
  t.after(() => {
    s.close()
    rmSync(root, { recursive: true, force: true })
  })
  return { ...s, ask, port, calls, clock }
}
test("two private follow-ups use only the checked calendar version and leave no hidden calls", async (t) => {
  const { ask, calls, provider, store } = lab(t)
  assert.match((await ask("What’s my next event?"))!, /Design review/)
  await setImmediate()
  assert.equal(store.rows("prepared").length, 2)
  assert.match((await ask("When does that end?"))!, /10:00/)
  assert.match((await ask("And what’s after that?"))!, /Santa Fe/)
  assert.equal(calls.calendar, 1)
  assert.equal(provider.calls, 0)
  assert.equal(store.rows("prepared").length, 0)
  assert.equal(
    store.rows<{ name: string }>("metric").filter((x) => x.data.name === "forecast-used").length,
    2,
  )
})
test("an edited, cancelled or unversioned appointment requires fresh evidence on use", async (t) => {
  const { ask, calls, cal, port, store } = lab(t)
  await ask("When is my flight?")
  await setImmediate()
  cal[2].end += 30 * minute
  assert.match((await ask("How long is the flight?"))!, /2 hr 30 min/)
  assert.equal(calls.calendar, 2)
  cal[2].confirmed = false
  assert.match((await ask("When do we land?"))!, /no longer confirmed/)
  assert.equal(calls.calendar, 3)
  delete port.version
  await ask("What’s on my calendar?")
  await setImmediate()
  assert.equal(store.rows("prepared").length, 0)
  assert.match((await ask("When does it end?"))!, /10:00/)
  assert.equal(calls.calendar, 5)
})
test("list answers stay inside the right session, privacy, place and explicit prediction budget", async (t) => {
  const { ask, calls, store, app } = lab(t)
  app.settings.memory.maxPreparations = 1
  await ask("What’s on the grocery list?", { room: "Studio" })
  await setImmediate()
  assert.equal(store.rows("prepared").length, 1)
  assert.notEqual(await ask("How many are left?", { room: "Studio", thread: "other" }), "2 left.")
  assert.notEqual(await ask("How many are left?", { room: "Guest" }), "2 left.")
  assert.equal(await ask("How many are left?", { room: "Studio" }), "2 left.")
  assert.equal(calls.list, 1)
  assert.equal(await ask("What’s checked off?", { room: "Studio" }), "Bread")
  assert.equal(calls.list, 2)
  await ask("What’s on my calendar?", { audience: "shared" })
  await setImmediate()
  assert.equal(store.rows("prepared").length, 0)
  await ask("What's on my calendar?", { source: "speaker", consent: false })
  await setImmediate()
  assert.equal(store.rows("prepared").length, 0)
})
test("a new foreground subject stops idle preparation, corrections invalidate by source and room", async (t) => {
  const { ask, calls, store, install } = lab(t)
  await ask("What’s my next appointment?")
  await ask("4 * 8")
  await setImmediate()
  assert.equal(store.rows("prepared").length, 0)
  await ask("What’s my next appointment?")
  await setImmediate()
  assert.equal(store.rows("prepared").length, 2)
  install.preparation.invalidate("next")
  assert.equal(store.rows("prepared").length, 0)
  assert.match((await ask("When does that end?"))!, /10:00/)
  assert.equal(calls.calendar, 3)
})

test("departure, duration and venue follow the last delivered appointment across a reschedule, including a transition to the following event", async (t) => {
  const { ask, cal, calls, clock, provider } = lab(t)
  await ask("What’s my next appointment?")
  await setImmediate()
  assert.match((await ask("When do I leave?"))!, /9:28 AM.*17 min.*Design review/)
  cal[1].start += 7 * minute
  cal[1].place = "Cedar Hall"
  assert.match((await ask("When should I head out for it?"))!, /9:44 AM.*8 min/)
  assert.match((await ask("Where is it?"))!, /Cedar Hall/)
  cal[2].place = "Studio"
  assert.match((await ask("What’s after that?"))!, /Santa Fe/)
  assert.match((await ask("How long is it?"))!, /2 hr/)
  assert.match((await ask("When should I leave?"))!, /Flight to Santa Fe/)
  assert.equal(calls.calendar, 4)
  assert.equal(provider.calls, 0)
  clock.advance(6 * minute)
  assert.match((await ask("When should I leave?"))!, /Which calendar event/)
})
test("a reference to an event cannot move between rooms, threads, users or subjects, or silently select a replacement", async (t) => {
  const { ask, cal, world, app } = lab(t)
  await ask("When is my next appointment?")
  assert.match((await ask("When do I need to leave?", { room: "studio" }))!, /Which calendar event/)
  assert.match((await ask("When should I leave?", { thread: "side" }))!, /Which calendar event/)
  await assert.rejects(app.receive(world.turn("When should I leave?", { actor: "different" })))
  cal[1].id = "rebooked"
  assert.match((await ask("When do I need to head out?"))!, /didn’t find/)
  await ask("What’s my next appointment?")
  await ask("3 + 5")
  assert.match((await ask("Remind me when to leave"))!, /Which calendar event/)
})
test("a pronoun reminder keeps the verified source after changing topics. Leaving the event out of the calendar closes it", async (t) => {
  const { ask, clock, app, world, cal } = lab(t)
  await ask("What’s my next meeting?")
  const r = await app.receive(world.turn("Remind me to pick up the drawings 10 minutes before it."))
  assert.equal(r.state, "waiting")
  await ask("What’s on my grocery list?")
  cal[1].start += 5 * minute
  clock.advance(35 * minute)
  await app.tick()
  assert.equal(app.inbox.get(r.id)?.state, "waiting")
  clock.advance(5 * minute)
  await app.tick()
  assert.match(app.inbox.get(r.id)!.outcome!.text, /pick up the drawings.*Design review.*9:50 AM/)
})

function marked(t: TestContext) {
  const s = lab(t)
  const names = ["owner", "secondary", "assistant"]
  const accounts = { accounts: { calendars: names.map((name) => ({ name })) } } as Composio
  const hub = new Interchange(s.store, accounts, {}, s.app.settings.profile.timeZone)
  const post = hub.bind(s.install)
  s.port.version = hub.versions.version
  s.port.revision = hub.versions.revision
  const send = (kind: "calendar" | "list", body: unknown, role: "source" | "owner" = "source") =>
    post("/v1/followups/version", body, {
      id: "sample",
      role,
      environment: "private",
      project: "fresh." + kind,
    })
  const marker = (sequence = 1) => ({
    at: s.clock.now(),
    sequence,
    state: "current",
    digest: calendarDigest(s.cal),
    scope: sourceScope("calendar", "", names),
  })
  return { ...s, send, marker, names, hub }
}
test("only the assigned source can confirm a complete calendar view. Identical updates extend its lifetime, unrelated bindings do not", async (t) => {
  const { ask, clock, send, marker, store, calls, hub, names, provider } = marked(t)
  const event = marker()
  await assert.rejects(send("calendar", event, "owner"))
  await assert.rejects(send("calendar", { ...event, scope: sourceScope("calendar", "", names.slice(1)) }))
  await assert.rejects(send("calendar", { ...event, at: event.at + 1 }))
  await assert.rejects(send("calendar", { ...event, title: "No titles on this route" }))
  assert.deepEqual(await send("calendar", event), { accepted: true })
  assert.deepEqual(await send("calendar", event), { accepted: false })
  await assert.rejects(send("calendar", { ...event, digest: "a".repeat(64) }))
  assert.ok(hub.versions.version("calendar", "next"))
  assert.equal(new SourceVersions(store, names, "elsewhere").version("calendar", "next"), undefined)
  await ask("What's my next appointment?")
  await setImmediate()
  assert.equal(store.rows("prepared").length, 2)
  clock.advance(20_000)
  await send("calendar", marker(2))
  await assert.rejects(send("calendar", event))
  clock.advance(15_000)
  assert.match((await ask("When does that end?"))!, /10:00/)
  assert.equal(calls.calendar, 1)
  clock.advance(15_000)
  assert.match((await ask("What's after that?"))!, /Santa Fe/)
  assert.equal(calls.calendar, 2)
  assert.equal(provider.calls, 0)
})
test("missing coverage, a gap, local writes or a changed calendar cause a fresh read. Restoring an old digest never restores its cache", async (t) => {
  for (const scenario of ["change", "gap", "missing", "write", "new version", "lapse"]) {
    const { ask, clock, send, marker, store, calls, cal } = marked(t)
    const original = marker()
    await send(
      "calendar",
      scenario === "missing" ? { ...original, digest: calendarDigest(cal.slice(1)) } : original,
    )
    await ask("What's my next appointment?")
    await setImmediate()
    assert.equal(store.rows("prepared").length, scenario === "missing" ? 0 : 2)
    if (scenario === "gap") {
      await send("calendar", { scope: original.scope, at: clock.now(), sequence: 2, state: "incomplete" })
      await send("calendar", marker(3))
    } else if (scenario === "write") {
      expireCalendar(store)
      await assert.rejects(send("calendar", marker(2)))
    } else if (scenario === "lapse") {
      clock.advance(30_000)
      await send("calendar", marker(2))
    } else if (scenario !== "missing") {
      cal[1].end += minute * 10
      await send("calendar", marker(2))
      if (scenario === "new version") {
        cal[1].end -= minute * 10
        await send("calendar", marker(3))
      }
    }
    assert.match((await ask("When does that end?"))!, scenario === "change" ? /10:10/ : /10:00/)
    assert.equal(calls.calendar, 2, scenario)
  }
})
test("an edit during a live read causes one bounded retry and answers with the corrected event", async (t) => {
  const { ask, send, marker, port, cal, calls } = marked(t)
  await send("calendar", marker())
  await ask("When is my flight?")
  await setImmediate()
  cal[2].end += 5 * minute
  await send("calendar", marker(2))
  const read = port.calendar
  port.calendar = async (s) => {
    const copy = structuredClone(await read(s))
    if (calls.calendar === 2) {
      cal[2].end += 10 * minute
      await send("calendar", marker(3))
    }
    return copy
  }
  assert.match((await ask("How long is it?"))!, /2 hr 15 min/)
  assert.equal(calls.calendar, 3)
})
test("a list source proves only the named list and exact row order. Unrelated updates do not invalidate it", async (t) => {
  const { ask, send, port, calls, store, clock } = marked(t)
  const rows = await port.list("grocery", AbortSignal.timeout(100))
  calls.list = 0
  const marker = {
    scope: sourceScope("list", "grocery", []),
    at: clock.now(),
    state: "current",
    digest: listDigest(rows),
    sequence: 1,
  }
  await send("list", { ...marker, scope: sourceScope("list", "errands", []) })
  await ask("What's on the grocery list?")
  await setImmediate()
  assert.equal(store.rows("prepared").length, 0)
  await send("list", marker)
  await ask("What's on my grocery list?")
  await setImmediate()
  assert.equal(store.rows("prepared").length, 2)
  await send("list", {
    ...marker,
    sequence: 2,
    scope: sourceScope("list", "errands", []),
    digest: listDigest(rows.slice(1)),
  })
  assert.equal(await ask("How many are left?"), "2 left.")
  assert.equal(calls.list, 2)
  await send("list", { ...marker, sequence: 2, digest: listDigest(rows.toReversed()) })
  assert.equal(await ask("What's checked off?"), "Bread")
  assert.equal(calls.list, 3)
})
test("a verified explicit reply resolves its own live appointment and supersedes the latest subject without crossing a venue or revision", async (t) => {
  const { ask, world, clock, calls } = lab(t)
  await ask("When is my flight?")
  const message = world.db.rows<{ delivery: { remote: string } }>("delivered")[0].data.delivery.remote
  const reply = { venue: "owner-dm", thread: "main", message, revision: 1 }
  await ask("What's my next event?")
  assert.match(
    (await ask("When does it end?", { reply: { ...reply, revision: 2 } }))!,
    /Which calendar event/,
  )
  assert.match(
    (await ask("When does it end?", { reply: { ...reply, thread: "side" } }))!,
    /Which calendar event/,
  )
  assert.equal(calls.calendar, 2)
  assert.match((await ask("How long is it?", { reply }))!, /2 hr/)
  assert.match((await ask("When does it end?"))!, /5:30 PM/)
  clock.advance(6 * minute)
  assert.match((await ask("How long is it?", { reply }))!, /Which calendar event/)
})
test("an absent prepared reply rechecks its subject before delivery. An accepted reply with a lost receipt is reconciled once", async (t) => {
  for (const lost of [false, true]) {
    const { app, world, ask, send, marker, cal, clock, calls } = marked(t)
    await send("calendar", marker())
    await ask("What’s my next meeting?")
    await setImmediate()
    if (lost) world.transport.disconnect = 1
    else world.transport.drop = 1
    const answer = await app.receive(world.turn("When does it end?"))
    assert.equal(answer.state, "delivering")
    assert.equal(calls.calendar, 1)
    cal[1].end += minute * 20
    await send("calendar", marker(2))
    clock.advance(16_000)
    await app.tick()
    await app.tick()
    const messages = world.transport.messages(answer.id)
    assert.equal(messages.length, 1)
    assert.match(messages[0].text, lost ? /10:00/ : /10:20/)
    assert.equal(calls.calendar, lost ? 1 : 2)
    assert.equal(app.inbox.get(answer.id)?.state, "done")
  }
})
test("a delivery retry cannot borrow a new calendar focus", async (t) => {
  const { app, world, ask, send, marker, cal, clock } = marked(t)
  await send("calendar", marker())
  await ask("What’s my next meeting?")
  await setImmediate()
  world.transport.drop = 1
  const answer = await app.receive(world.turn("When does it end?"))
  cal[1].end += minute * 20
  await send("calendar", marker(2))
  await ask("When is my flight?")
  clock.advance(16_000)
  await app.tick()
  await app.tick()
  const messages = world.transport.messages(answer.id)
  assert.equal(messages.length, 1)
  assert.match(messages[0].text, /Which calendar event/)
})
test("if the process exits before delivery, the follow-up resumes from a scoped pointer and a fresh foreground read", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "attache-restart-subject-"))
  const clock = new ManualClock()
  let s = fixture(root, { clock })
  t.after(() => {
    s.close()
    rmSync(root, { recursive: true, force: true })
  })
  s.world.transport.drop = 1
  const request = await s.app.receive(s.world.turn("When is my flight?"))
  assert.equal(request.state, "delivering")
  s.close()
  clock.advance(16_000)
  s = fixture(root, { clock })
  await s.app.tick()
  assert.equal(s.app.inbox.get(request.id)?.state, "done")
  assert.equal(s.store.rows("prepared").length, 0)
  s.cal[2].end += minute * 15
  const answer = await s.app.receive(s.world.turn("How long is it?"))
  assert.match(answer.outcome!.text, /2 hr 15 min/)
})

test("a cache lookup earns a single use only after the actual owner answer is read back", async (t) => {
  const { app, install, world, clock, store, ask } = lab(t)
  await ask("When is my flight?")
  await setImmediate()
  const metrics = (metric: string) =>
    store.rows<{ name: string; leadMs: number }>("metric").filter((x) => x.data.name === metric)
  world.transport.unavailable = true
  clock.advance(1300)
  const query = await app.receive(world.turn("How long is the flight?"))
  assert.equal(query.state, "delivering")
  assert.equal(metrics("forecast-hit").length, 1)
  assert.equal(metrics("forecast-used").length, 0)
  world.transport.unavailable = false
  clock.advance(2 * minute)
  await app.tick()
  const result = app.inbox.get(query.id)!
  assert.equal(result.state, "done")
  assert.equal(metrics("forecast-used").length, 1)
  assert.equal(metrics("forecast-used")[0].data.leadMs, 1300)
  install.preparation.delivered(app, result)
  install.preparation.delivered(app, result)
  assert.equal(metrics("forecast-used").length, 1)
  assert.equal(world.transport.messages(query.id).length, 1)
})
test("a dropped prepared answer replaced by a fresh read does not count toward useful preparations", async (t) => {
  const { app, ask, clock, cal, world, store } = lab(t)
  await ask("When is my flight?")
  await setImmediate()
  world.transport.drop = 1
  const query = await app.receive(world.turn("How long is the flight?"))
  assert.equal(query.state, "delivering")
  cal[2].end += 45 * minute
  clock.advance(16000)
  for (let i = 0; i < 3; i++) await app.tick()
  const messages = world.transport.messages(query.id)
  assert.equal(messages.length, 1)
  assert.match(messages[0].text, /2 hr 45 min/)
  const names = store.rows<{ name: string }>("metric").map((r) => r.data.name)
  assert.ok(names.includes("forecast-hit"))
  assert.ok(!names.includes("forecast-used"))
})

test("two different delivered occasions promote an unusual next question, even with one slot and an intervening quiet turn", async (t) => {
  const { ask, calls, app, cal, store, provider, clock } = lab(t)
  app.settings.memory.maxPreparations = 1
  const episode = async (id: string, read: boolean) => {
    cal[1].id = id
    cal[1].place = "Studio " + id
    const before = calls.calendar
    assert.match((await ask("What’s my next event?"))!, /Design review/)
    await setImmediate()
    assert.equal(calls.calendar, before + 1)
    clock.advance(500)
    assert.equal(await ask("Where is it?"), "Studio " + id)
    assert.equal(calls.calendar, before + (read ? 2 : 1))
    clock.advance(500)
  }
  await episode("alpha", true)
  await episode("alpha", true)
  await episode("beta", true)
  await ask("What’s on my grocery list?")
  await setImmediate()
  await episode("gamma", false)
  assert.equal(provider.calls, 0)
  const count = (name: string) =>
    store.rows<{ name: string }>("metric").filter((x) => x.data.name === name).length
  assert.equal(count("forecast-reordered"), 1)
  assert.equal(count("forecast-used"), 1)
  assert.doesNotMatch(JSON.stringify(store.rows("metric")), /Studio|alpha|beta|Where is it/)
  await ask("/reset")
  await episode("delta", true)
})
test("time, account, delivery receipts, edited originals and device boundaries limit preparation hints", async (t) => {
  for (const why of [
    "account",
    "device",
    "room",
    "edit",
    "late",
    "expiry",
    "reply",
    "disabled",
    "changed",
    "intervening",
  ]) {
    const { ask, calls, app, world, cal, clock } = lab(t)
    app.settings.memory.maxPreparations = 1
    for (let i = 0; i < 3; i++) {
      cal[1].id = String(i)
      const input: Partial<Input> =
        i === 1 && why === "device"
          ? { device: "watch" }
          : i === 1 && why === "room"
            ? { room: "lounge" }
            : {}
      if (why === "account") cal[1].account = i === 1 ? "other" : "secondary"
      if (why === "disabled") app.settings.memory.maxPreparations = i === 1 ? 0 : 1
      const message = world.turn("What's my next meeting?", input)
      const original = await app.receive(message)
      await setImmediate()
      if (i === 2) {
        const n = calls.calendar
        assert.equal(await ask("Where is it?", input), "Riverside Studio", why)
        assert.equal(calls.calendar, n + 1, why)
        break
      }
      if (i === 1 && why === "changed") cal[1].end += minute
      if (i === 1 && why === "intervening") {
        await ask("When does it end?")
        await ask("How long is it?")
      }
      if (i === 1 && why === "late") world.transport.drop = 1
      const reply =
        i === 1 && why === "reply"
          ? { message: message.message, venue: message.venue, thread: message.thread, revision: 1 }
          : undefined
      assert.equal(await ask("Where is it?", { ...input, reply }), "Riverside Studio", why)
      if (i === 1 && why === "late") {
        clock.advance(61_000)
        await app.tick()
        await app.tick()
      }
      if (i === 1 && why === "edit") {
        await app.receive({ ...message, text: "When is my flight?", revision: 2 })
        assert.equal(app.inbox.get(original.id)?.revision, 2)
      }
      if (i === 1 && why === "expiry") {
        clock.advance(25 * 60 * minute)
        cal[1].start += 26 * 60 * minute
        cal[1].end += 26 * 60 * minute
        cal[2].start += 26 * 60 * minute
        cal[2].end += 26 * 60 * minute
      }
    }
  }
})
test("a proved preference cannot place a missing detail in either slot or displace a valid default", async (t) => {
  const { ask, cal, calls, app } = lab(t)
  app.settings.memory.maxPreparations = 1
  for (const id of ["bbb", "ccc"]) {
    cal[1].id = id
    await ask("What's my next meeting?")
    await setImmediate()
    assert.equal(await ask("Where is it?"), "Riverside Studio")
  }
  delete cal[1].place
  cal[1].id = "ddd"
  await ask("What's my next meeting?")
  await setImmediate()
  const n = calls.calendar
  assert.match((await ask("When does it end?"))!, /10:00/)
  assert.equal(calls.calendar, n)
  assert.match((await ask("Where is it?"))!, /isn’t in the current entry/)
})
