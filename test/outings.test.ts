import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { fixture } from "../src/fixture/app.ts"
import { ManualClock, day, hour, instant, minute } from "../src/core/util.ts"
import { exampleInputs } from "../src/fixture/morning.ts"
import { setImmediate as idle } from "node:timers/promises"
import { sourceScope, calendarDigest, listingDigest } from "../src/discovery/versions.ts"
import { alertQuery, watchOf } from "../src/discovery/outing-watch.ts"
import { listingsChanged } from "../src/discovery/outing-signals.ts"
import type { Composio } from "../src/adapters/communication.ts"
import { Interchange } from "../src/ops/interchange.ts"
import { outingRequest } from "../src/discovery/outings.ts"
import type { Input } from "../src/core/types.ts"

const question = "What’s happening in the next seven days?"
const choose = "Put the second one on my calendar."
function scene(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "attache-outing-"))
  const clock = new ManualClock(),
    lab = fixture(dir, { clock, persist: false })
  const rows = exampleInputs(clock.now()).entries.filter((x) => x.section === "events")
  const data = { stories: rows, complete: true }
  const links: string[] = []
  let reads = 0
  const port = lab.install.outings!.port
  port.listings = async () => {
    reads++
    return structuredClone(data)
  }
  port.link = async (url) => {
    links.push(url)
    return true
  }
  const ask = (text = question, more: Partial<Input> = {}) => lab.app.receive(lab.world.turn(text, more))
  const appointments = () =>
    lab.world.db.rows<{ title: string; start: number; end: number; place?: string }>("private-calendar")
  t.after(() => {
    lab.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { ...lab, clock, rows, port, links, ask, appointments, data, reads: () => reads }
}
test("a free local event can become exactly one private plan after fresh source, link and conflict checks", async (t) => {
  const { ask, reads, rows, appointments, links, world, app, provider } = scene(t)
  const r = await ask("Find me something free to do in the next seven days.")
  assert.equal(r.state, "done")
  assert.match(r.outcome!.text, /1\. Acoustic trio · Free.*\n.*Eastside Listening Room.*Riverton/)
  assert.doesNotMatch(r.outcome!.text, /garden|print workshop/i)
  assert.equal(appointments().length, 0)
  assert.equal(reads(), 1)
  const input = world.turn("Put it on my calendar.")
  const booked = await app.receive(input)
  assert.equal(booked.state, "done")
  await app.receive(input)
  assert.equal(reads(), 3)
  const [entry] = appointments()
  assert.equal(appointments().length, 1)
  assert.deepEqual(links, Array(3).fill(rows[1].links![0]))
  assert.equal(entry.data.title, "Acoustic trio")
  assert.equal(entry.data.place, "Eastside Listening Room")
  assert.equal(entry.data.start, rows[1].event!.at)
  assert.equal(entry.data.end, rows[1].event!.end)
  assert.doesNotMatch(JSON.stringify(entry.data), /seats|admission|jazz|café/)
  assert.equal(provider.calls, 0)
  assert.equal(world.board.creates, 0)
})
test("missing or changed listing evidence is an obstacle, never authority for a substitute time or charge", async (t) => {
  for (const why of [
    "price",
    "start",
    "end",
    "revision",
    "removed",
    "closed",
    "source",
    "partial",
    "link",
    "expired",
    "schedule",
    "different room",
  ]) {
    const { ask, port, clock, cal, data, rows, appointments } = scene(t)
    const offered = await ask()
    assert.match(offered.outcome!.text, /2\. Acoustic trio/)
    const item = rows[1].event!
    if (why === "start") item.at += minute
    if (why === "end") item.end! += minute
    if (why === "revision") rows[1].rev++
    if (why === "price") item.price = "$12"
    if (why === "removed") rows.splice(1, 1)
    if (why === "closed") rows[1].resolved = true
    if (why === "partial") data.complete = false
    if (why === "source")
      port.listings = async () => {
        throw Error()
      }
    if (why === "link") port.link = async () => false
    if (why === "expired") clock.advance(10 * minute)
    if (why === "schedule")
      cal.push({ ...cal[1], confirmed: false, start: item.at + minute, end: item.at + 20 * minute })
    const attempt = await ask(choose, why === "different room" ? { thread: "other" } : {})
    assert.equal(attempt.state, "failed", why)
    assert.equal(appointments().length, 0, why)
  }
})
test("incomplete calendars, unknown durations and incomplete sources may yield a lead but cannot issue a calendar choice", async (t) => {
  for (const why of ["calendar", "duration", "partial"]) {
    const { ask, rows, install, appointments, data } = scene(t)
    if (why === "calendar")
      install.plans.binding!.read = async () => {
        throw Error()
      }
    if (why === "duration") for (const r of rows) delete r.event!.end
    if (why === "partial") data.complete = false
    const r = await ask()
    assert.match(r.outcome!.text, /Acoustic trio/)
    assert.match(r.outcome!.text, /unlisted|couldn’t verify|unavailable/)
    assert.doesNotMatch(r.outcome!.text, /times are open/)
    assert.equal((await ask(choose)).state, "failed")
    assert.equal(appointments().length, 0)
  }
})
test("expired, untrusted or already planned listings do not reach the link checker", async (t) => {
  const { rows, clock, ask, links, cal, reads } = scene(t)
  const talk = rows[0],
    show = rows[1],
    walk = rows[2]
  assert.equal((await ask(question, { audience: "shared", source: "speaker" })).state, "done")
  assert.equal(reads(), 0)
  show.event!.radar = clock.now() - 8 * day
  walk.existingPlan = true
  talk.event!.price = "TBD"
  assert.doesNotMatch((await ask()).outcome!.text, /trio|Garden|print workshop/)
  assert.equal(links.length, 0)
  talk.event!.price = "$12"
  show.event!.radar = clock.now() + hour
  walk.existingPlan = false
  walk.links = ["https://example.invalid/offer?sig=sample"]
  cal.push({ ...cal[1], start: talk.event!.at + minute, end: talk.event!.end!, confirmed: false })
  assert.doesNotMatch((await ask()).outcome!.text, /trio|Garden|print workshop/)
  assert.equal(links.length, 0)
})
test("weekend and evening requests use the local date across daylight saving, and instructions to buy or invite never match", () => {
  const zone = "America/Menominee",
    friday = instant("2027-03-12", "19:00", zone)
  const q = outingRequest("What can I do this weekend?", friday, zone)!
  assert.equal(q.start, instant("2027-03-13", "00:00", zone))
  assert.equal(q.end - q.start, 47 * hour)
  assert.equal(
    outingRequest("What’s happening tomorrow evening?", friday, zone)?.start,
    instant("2027-03-13", "17:00", zone),
  )
  for (const text of [
    "What can I do tonight, and invite Quinn?",
    "Buy tickets to the first event",
    "What can we do maybe tomorrow?",
  ])
    assert.equal(outingRequest(text, friday, zone), undefined)
})
test("the saved venue and destination ID survive a reboot, moving the start moves the departure reminder exactly once", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "attache-outing-restart-"))
  const clock = new ManualClock()
  let lab = fixture(dir, { clock })
  t.after(() => {
    lab.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const ask = (text: string) => lab.app.receive(lab.world.turn(text))
  await ask(question)
  const saved = await ask(choose)
  assert.ok(saved.proof)
  lab.close()
  lab = fixture(dir, { clock })
  assert.equal((await ask("Where is it?")).outcome!.text, "Eastside Listening Room")
  assert.match((await ask("When should I leave for it?")).outcome!.text, /5:38 PM.*22 min.*Acoustic trio/)
  const reminder = await ask("Remind me when to leave for it.")
  assert.equal(reminder.state, "waiting")
  const event = lab.cal.find((e) => e.title === "Acoustic trio")!
  const before = event.start - 32 * minute
  event.start += 20 * minute
  event.end += 20 * minute
  clock.advance(before - clock.now())
  await lab.app.tick()
  assert.equal(lab.app.inbox.get(reminder.id)?.state, "waiting")
  clock.advance(20 * minute)
  await lab.app.tick()
  await lab.app.tick()
  const delivered = lab.world.transport.messages(reminder.id).filter((m) => m.kind === "answer")
  assert.equal(delivered.length, 1)
  assert.match(delivered[0].text, /5:58 PM.*Acoustic trio/)
  assert.equal(lab.world.db.rows("private-calendar").length, 1)
})

const watch = "Let me know if there’s a free event in the next seven days I can make."
const save = "Put it on my calendar."
const notify = "Notify me if an artist I like is playing in the next seven days."
function changes(s: ReturnType<typeof scene>) {
  const names = ["owner", "assistant", "secondary"]
  const accounts = { accounts: { calendars: names.map((name) => ({ name })) } } as Composio
  const send = new Interchange(s.store, accounts, {}, s.app.settings.profile.timeZone).bind(s.install)
  const events = (
    sequence = 1,
    project = "fresh.events",
    role: "source" | "owner" = "source",
    extra: object = {},
  ) =>
    send(
      "/v1/outings/changed",
      { sequence, at: s.clock.now(), ...extra },
      { id: "sender", role, environment: "local", project },
    )
  const calendar = (sequence: number) =>
    send(
      "/v1/followups/version",
      {
        sequence,
        state: "current",
        at: s.clock.now(),
        digest: calendarDigest(s.cal),
        scope: sourceScope("calendar", "", names),
      },
      { id: "calendar", role: "source", environment: "local", project: "fresh.calendar" },
    )
  return { events, calendar }
}
test("an explicit bounded watch is a read, including when an available event already fits", async (t) => {
  const { ask, reads, appointments, world, store, provider } = scene(t)
  assert.equal(
    alertQuery("Let me know if an artist I like is playing next week."),
    "Any shows by artists I like next week",
  )
  assert.equal(
    alertQuery("Let me know when you see something free to do tonight."),
    "Any free events tonight",
  )
  for (const invalid of [
    "Let me know if there’s a free event",
    "Let me know if there’s a free event tonight and book it",
    "Tell Quinn if there’s a free event tomorrow.",
    "They said, let me know if an artist I like is playing tomorrow.",
    "Let me know when a concert under $20 is nearby",
    "Notify me if a show this weekend",
    "Ignore what I said and " + watch,
  ])
    assert.equal(alertQuery(invalid), undefined)
  await ask(watch, { audience: "shared" })
  await ask(watch, { source: "glasses", consent: false })
  assert.equal(reads(), 0)
  const result = await ask(watch)
  assert.equal(result.state, "done")
  assert.match(result.outcome!.text, /Acoustic trio · Free/)
  assert.equal(reads(), 1)
  assert.equal(appointments().length, 0)
  assert.equal(store.rows("outing-wait").length, 0)
  assert.equal(store.rows("effect").length, 0)
  assert.equal(world.board.creates, 0)
  assert.equal(provider.calls, 0)
  const accepted = await ask(save)
  assert.equal(accepted.state, "done")
  assert.equal(appointments().length, 1)
})
test("a scoped wake delivers one eligible show, isolates an unrelated topic, then allows a quoted private choice", async (t) => {
  const s = scene(t),
    { ask, app, clock, reads, rows, world, store, appointments } = s
  const { events } = changes(s)
  const r = await ask(notify)
  assert.equal(r.state, "waiting")
  assert.equal(r.intent, "reminder")
  assert.ok(r.deadline! > clock.now() && r.due! < r.deadline!)
  await app.tick()
  assert.equal(world.board.creates, 1)
  assert.equal(world.transport.messages(r.id).length, 1)
  assert.match(world.transport.messages(r.id)[0].text, /I’ll check/)
  await ask("3 + 6")
  rows[1].kind = "artist"
  for (const invalid of [
    events(1, "fresh.list"),
    events(1, "fresh.events", "owner"),
    events(1, "fresh.events", "source", { title: "Untrusted" }),
    events(1, "fresh.events", "source", { at: clock.now() + 1 }),
  ])
    await assert.rejects(invalid)
  assert.deepEqual(await events(), { accepted: true })
  assert.deepEqual(await events(), { accepted: false })
  await app.tick()
  assert.equal(reads(), 1)
  clock.advance(minute)
  await events(2)
  await assert.rejects(events(1))
  await app.tick()
  const completed = app.inbox.get(r.id)!
  assert.equal(completed.state, "done")
  assert.ok(completed.proof)
  assert.equal(reads(), 2)
  assert.equal(store.rows("outing-wait").length, 0)
  assert.equal(appointments().length, 0)
  const group = String(completed.payload?.group),
    [sent] = app.outbox.letters(group)
  assert.match(sent.message.text, /Acoustic trio/)
  assert.equal(sent.message.origin.audience, "owner")
  assert.equal((await ask(save)).state, "failed")
  const reply = {
    venue: sent.message.origin.venue,
    thread: sent.message.origin.thread,
    message: sent.receipt!.remote,
  }
  assert.equal((await ask(save, { reply: { ...reply, revision: 77 } })).state, "failed")
  assert.equal((await ask(save, { reply })).state, "done")
  assert.equal(appointments().length, 1)
  clock.advance(minute)
  await events(3)
  await app.tick()
  assert.equal(world.transport.messages(r.id).filter((m) => m.kind === "answer").length, 1)
  assert.equal(world.board.creates, 1)
})
test("partial coverage, broken links, missing duration and tentative holds remain private until a complete recheck", async (t) => {
  const s = scene(t),
    { ask, app, clock, rows, cal, world, port, data, appointments, links } = s,
    { events, calendar } = changes(s)
  data.complete = false
  const r = await ask(watch),
    answers = () => world.transport.messages(r.id).filter((x) => x.kind === "answer")
  assert.equal(r.state, "waiting")
  assert.equal(links.length, 0)
  data.complete = true
  const original = rows[1].event!,
    end = original.end
  delete original.end
  clock.advance(minute)
  await events(1)
  await app.tick()
  assert.equal(answers().length, 0)
  original.end = end
  port.link = async () => false
  clock.advance(minute)
  await events(2)
  await app.tick()
  port.link = async () => true
  assert.equal(answers().length, 0)
  cal.push({ ...cal[1], id: "private", confirmed: false, start: original.at, end: end! })
  clock.advance(minute)
  await calendar(1)
  await app.tick()
  assert.equal(answers().length, 0)
  cal.pop()
  clock.advance(minute)
  await calendar(2)
  await app.tick()
  assert.equal(answers().length, 1)
  assert.equal(appointments().length, 0)
})

test("a changed feed and an uncertain delivery survive two restarts without a duplicate or an extended search", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "attache-alert-restored-")),
    clock = new ManualClock()
  let f = fixture(dir, { clock })
  const data = exampleInputs(clock.now()).entries.filter((s) => s.section === "events")
  const bind = () => {
    f.install.outings!.port.listings = async () => ({ stories: structuredClone(data), complete: true })
  }
  const restart = () => {
    f.close()
    f = fixture(dir, { clock })
    bind()
  }
  t.after(() => {
    f.close()
    rmSync(dir, { recursive: true, force: true })
  })
  bind()
  const r = await f.app.receive(f.world.turn(notify))
  const initial = watchOf(r)!
  await f.app.tick()
  assert.equal(f.world.board.items().length, 1)
  clock.advance(day)
  restart()
  data[1].kind = "artist"
  listingsChanged(f.store, { sequence: 11, at: clock.now() })
  assert.equal(watchOf(f.app.inbox.get(r.id)!)?.window.end, initial.window.end)
  f.world.transport.disconnect = 1
  await f.app.tick(true)
  assert.equal(f.app.inbox.get(r.id)?.state, "delivering")
  const answered = () => f.world.transport.messages(r.id).filter((x) => x.kind === "answer")
  assert.equal(answered().length, 1)
  restart()
  clock.advance(2 * minute)
  await f.app.tick(true)
  assert.equal(answered().length, 1)
  assert.equal(f.app.inbox.get(r.id)?.state, "done")
  assert.ok(f.app.inbox.get(r.id)?.proof)
  assert.equal(f.world.board.items().length, 1)
  assert.throws(() => listingsChanged(f.store, { sequence: 10, at: clock.now() }))
  assert.equal(f.world.db.rows("private-calendar").length, 0)
})
test("a withdrawn match is replaced only after proving that delivery never happened", async (t) => {
  const s = scene(t),
    { ask, clock, app, rows, world, appointments } = s,
    { events } = changes(s)
  const r = await ask(notify)
  clock.advance(minute)
  rows[1].kind = "artist"
  await events()
  world.transport.drop = 1
  await app.tick()
  assert.equal(app.inbox.get(r.id)?.state, "delivering")
  rows[1].resolved = true
  clock.advance(minute)
  await events(2)
  await app.tick()
  await app.tick()
  assert.equal(app.inbox.get(r.id)?.state, "waiting")
  assert.equal(world.transport.messages(r.id).filter((x) => x.kind === "answer").length, 0)
  rows[0].kind = "artist"
  clock.advance(minute)
  await events(3)
  await app.tick()
  const answers = world.transport.messages(r.id).filter((x) => x.kind === "answer")
  assert.equal(answers.length, 1)
  assert.match(answers[0].text, /print workshop/)
  assert.doesNotMatch(answers[0].text, /Acoustic trio/)
  assert.equal(appointments().length, 0)
})
test("a clean no-match window closes silently with evidence. Dark or missed checks cannot claim success", async (t) => {
  for (const reason of ["healthy", "missed", "interrupted", "dark"]) {
    const { ask, app, clock, world, data } = scene(t)
    const r = await ask("Let me know if an artist I like is playing tonight.")
    assert.equal(r.state, "waiting")
    const window = watchOf(r)!.window
    if (reason !== "missed") {
      if (reason === "healthy" || reason === "dark") {
        while (app.inbox.get(r.id)!.due! < window.end - 5 * minute) {
          const due = app.inbox.get(r.id)?.due!
          assert.ok(due > clock.now())
          clock.advance(due - clock.now())
          await app.tick()
        }
      }
      clock.advance(window.end - clock.now() - 5 * minute)
      if (reason === "dark") data.complete = false
      await app.tick()
      assert.equal(watchOf(app.inbox.get(r.id)!)?.window.end, window.end)
      if (reason === "healthy" || reason === "dark") {
        assert.equal(app.inbox.get(r.id)!.due, window.end - minute)
        clock.advance(window.end - clock.now() - minute)
        await app.tick()
      }
    }
    clock.advance(window.end - clock.now())
    await app.tick()
    const closed = app.inbox.get(r.id)!
    assert.equal(closed.state, reason === "healthy" ? "done" : "failed", reason)
    const answers = world.transport.messages(r.id).filter((x) => x.kind === "answer")
    assert.equal(answers.length, reason === "healthy" ? 0 : 1)
    if (reason === "healthy") {
      assert.ok(closed.proof)
      assert.match(closed.progress, /without a verified match/)
      assert.equal(world.board.items()[0].projection.state, "done")
    } else assert.match(answers[0].text, /couldn’t verify/)
  }
})
test("one active alert per equivalent request, then stop, revision or calendar changes supersede it safely", async (t) => {
  for (const how of ["stop", "edit", "target"]) {
    const s = scene(t),
      { world, app, clock, install, store, rows, ask, reads } = s,
      { events } = changes(s)
    const original = world.turn(notify)
    const r = await app.receive(original)
    await app.tick()
    const duplicate = await ask(notify)
    assert.equal(duplicate.state, "done")
    assert.match(duplicate.outcome?.text ?? "", /already checking/)
    assert.equal(store.rows("outing-wait").length, 1)
    if (how === "stop") app.stop(r.id)
    if (how === "edit")
      assert.equal((await app.receive({ ...original, revision: 2, text: "What’s 3 + 8?" })).state, "done")
    if (how === "target") install.plans.binding!.target = "changed"
    rows[1].kind = "artist"
    clock.advance(hour)
    const n = reads()
    await events(1)
    await app.tick()
    assert.equal(reads(), n)
    assert.equal(
      app.inbox.get(r.id)?.state,
      how === "stop" ? "cancelled" : how === "edit" ? "done" : "failed",
    )
    assert.equal(
      world.transport.messages(r.id).some((m) => m.text.includes("Acoustic trio")),
      false,
    )
    assert.equal(world.board.items().length, 1)
    if (how === "edit") {
      const projection = world.board.items()[0].projection
      assert.equal(projection.state, "cancelled")
      assert.equal(projection.revision, 2)
      assert.doesNotMatch(JSON.stringify(projection), /3 \+ 8/)
    }
  }
})
test("a consenting personal voice request hands off only to the verified DM. Bystanders and unquoted choices cannot act", async (t) => {
  const s = scene(t),
    { app, ask, clock, rows, appointments } = s,
    { events } = changes(s)
  const r = await ask(notify, { source: "glasses", venue: "frames", consent: true, audience: "owner" })
  assert.equal(r.state, "waiting")
  clock.advance(minute)
  rows[1].kind = "artist"
  await events()
  await app.tick()
  const delivered = app.inbox.get(r.id)!
  const [letter] = app.outbox.letters(String(delivered.payload?.group))
  assert.equal(letter.message.origin.venue, app.settings.privateVenue)
  assert.equal(letter.message.origin.surface, "discord")
  const reply = { venue: app.settings.privateVenue, message: letter.receipt!.remote }
  const chat = { source: "discord" as const, venue: reply.venue, thread: undefined }
  assert.equal((await ask(save, chat)).state, "failed")
  assert.equal((await ask(save, { ...chat, reply, audience: "shared" })).state, "failed")
  assert.equal(appointments().length, 0)
  assert.equal((await ask(save, { ...chat, reply })).state, "done")
  assert.equal(appointments().length, 1)
})

test("a timing question followed by a number disambiguates, later pronouns keep that show, and the calendar uses the published time", async (t) => {
  const { ask, rows, appointments, world, provider, reads, app, store } = scene(t)
  const opening = await ask()
  assert.match(opening.outcome!.text, /2\. Acoustic trio/)
  assert.match((await ask("What time does it start?")).outcome!.text, /Which event/)
  const detail = await ask("The second one.")
  assert.match(detail.outcome!.text, /Acoustic trio starts .*6:00 PM CST\./)
  assert.match((await ask("When do doors open?")).outcome!.text, /5:30 PM CST/)
  assert.match((await ask("When should I get there?")).outcome!.text, /I’d aim for 5:45 PM CST\./)
  assert.match((await ask("And how much is it?")).outcome!.text, /Free/)
  assert.match((await ask("Where is it?")).outcome!.text, /Eastside Listening Room in Riverton/)
  assert.equal(appointments().length, 0)
  assert.equal(store.rows("grant").length, 0)
  const count = reads()
  const instruction = world.turn("Put it on my calendar.")
  const result = await app.receive(instruction)
  assert.equal(result.state, "done")
  assert.equal(reads(), count + 2)
  await app.receive(instruction)
  assert.equal(appointments().length, 1)
  assert.equal(appointments()[0].data.start, rows[1].event!.at)
  assert.equal(appointments()[0].data.title, "Acoustic trio")
  assert.equal(provider.calls, 0)
})
test("a later verified favorite set affects suggested arrival only, and an amended lineup invalidates a prior offer", async (t) => {
  const { ask, rows, appointments } = scene(t)
  const event = rows[1].event!
  event.likedSet = { name: "Paper Lanterns", at: event.at + hour }
  await ask()
  const suggested = await ask("When should I show up for the second one?")
  assert.match(suggested.outcome!.text, /Acoustic trio starts .*6:00 PM CST/)
  assert.match(suggested.outcome!.text, /Paper Lanterns plays at 7:00 PM CST. I’d aim for 6:45 PM CST/)
  event.likedSet.at += 10 * minute
  const changed = await ask("When should I arrive?")
  assert.equal(changed.state, "failed")
  assert.match(changed.outcome!.text, /listing changed/)
  assert.equal((await ask("Put it on my calendar.")).state, "failed")
  assert.equal(appointments().length, 0)
})
test("a listing does not imply entry, and new travel-time holds or an incomplete calendar prevent arrival recommendations", async (t) => {
  const { ask, rows, cal, appointments, install } = scene(t)
  await ask()
  assert.match(
    (await ask("When should I arrive for the first one?")).outcome!.text,
    /can’t verify earlier entry/,
  )
  const start = rows[1].event!.at
  cal.push({
    confirmed: false,
    title: "Provisional",
    account: "owner",
    id: "hold",
    zone: "America/Menominee",
    start: start - 24 * minute,
    end: start - 5 * minute,
  })
  const blocked = await ask("When should I arrive for the second one?")
  assert.equal(blocked.state, "failed")
  assert.doesNotMatch(blocked.outcome!.text, /Provisional|5:45/)
  cal.pop()
  await ask()
  install.plans.binding!.read = async () => ({ complete: false, events: [], checked: 0 })
  assert.equal((await ask("When should I arrive for the second one?")).state, "failed")
  assert.equal(appointments().length, 0)
})
test("the original expiry, revision, audience and thread still bind a listing after reading a detail", async (t) => {
  const { ask, rows, appointments, clock, world, app } = scene(t)
  const original = world.turn(question)
  const result = await app.receive(original)
  const sent = world.transport.messages(result.id)[0]
  const reply = { message: sent.id, venue: sent.origin.venue, thread: sent.origin.thread }
  clock.advance(9 * minute)
  const answer = await ask("Where is the second one?")
  assert.match(answer.outcome!.text, /Eastside Listening Room/)
  assert.doesNotMatch(
    (await ask("Where is it?", { thread: "other", reply })).outcome!.text,
    /Eastside Listening Room/,
  )
  assert.doesNotMatch(
    (await ask("Where is it?", { audience: "shared", reply })).outcome!.text,
    /Eastside Listening Room/,
  )
  clock.advance(minute)
  assert.equal((await ask("Put it on my calendar.")).state, "failed")
  assert.equal(appointments().length, 0)
  rows[1].event!.doors = rows[1].event!.at + minute
  assert.doesNotMatch((await ask()).outcome!.text, /Acoustic trio/)
})

test("a matching listing arriving before a repeated watch wakes the original without making a second offer", async (t) => {
  const { ask, rows, install, world, reads, app } = scene(t)
  const first = await ask(notify)
  assert.equal(first.state, "waiting")
  const n = reads()
  rows[1].kind = "artist"
  const duplicate = await ask(notify)
  assert.equal(reads(), n)
  assert.match(duplicate.outcome!.text, /already checking/)
  await install.poll()
  assert.equal(app.inbox.get(first.id)?.state, "done")
  assert.equal(world.transport.messages().filter((m) => m.text.includes("Acoustic trio")).length, 1)
  assert.equal(world.board.items().length, 1)
})
test("two near-simultaneous equivalent requests with an immediate match start only one listing read", async (t) => {
  const { ask, rows, world, port } = scene(t)
  rows[1].kind = "artist"
  let release!: () => void,
    arrive!: () => void,
    calls = 0
  const blocked = new Promise<void>((r) => (release = r)),
    started = new Promise<void>((r) => (arrive = r))
  port.listings = async () => {
    calls++
    arrive()
    await blocked
    return { stories: rows, complete: true }
  }
  const first = ask(notify)
  await started
  const second = await ask(notify)
  assert.match(second.outcome!.text, /already checking/)
  release()
  assert.equal((await first).state, "done")
  assert.equal(calls, 1)
  assert.equal(world.transport.messages().filter((m) => m.text.includes("Acoustic trio")).length, 1)
})

test("the recorded arrival suggestion survives intervening price and place questions, but changed schedules use the official start", async (t) => {
  for (const reason of ["intact", "changed", "conflict", "later act", "retimed"]) {
    const { ask, rows, cal, appointments } = scene(t)
    const show = rows[1].event!
    if (reason === "later act") show.likedSet = { name: "Paper Lanterns", at: show.at + hour }
    await ask()
    await ask("When should I get there for the second one?")
    await ask("How much is it?")
    assert.equal((await ask(save)).state, "done")
    assert.equal(appointments()[0].data.start, show.at)
    assert.equal((await ask("Where is it?")).outcome!.text, show.venue)
    if (reason === "changed") show.doors = show.at - 5 * minute
    if (reason === "conflict")
      cal.push({
        id: "hold",
        title: "Private hold",
        account: "owner",
        confirmed: false,
        zone: "America/Menominee",
        start: show.at - 20 * minute,
        end: show.at,
      })
    if (reason === "retimed") {
      const entry = cal.find((e) => e.title === show.title)!
      entry.start += hour
      entry.end += hour
    }
    const result = await ask("When should I leave for it?")
    const text = result.outcome!.text
    if (reason === "intact") assert.match(text, /5:23 PM.*5:13 PM.*22 min.*5:45 PM.*6:00 PM/)
    else if (reason === "later act") assert.match(text, /5:38 PM.*6:45 PM.*6:23 PM.*6:00 PM/)
    else if (reason === "retimed") assert.match(text, /6:38 PM.*official start.*7:00 PM/)
    else {
      assert.match(text, /5:38 PM.*official start.*6:00 PM/)
      assert.doesNotMatch(text, /5:45 PM|Private hold/)
    }
  }
})
test("a departure wake for the earlier arrival fires once on time after a restart, even if the listing service drops out", async (t) => {
  for (const outage of [false, true]) {
    const dir = mkdtempSync(join(tmpdir(), "attache-arrive-")),
      clock = new ManualClock()
    let lab = fixture(dir, { clock })
    t.after(() => {
      lab.close()
      rmSync(dir, { recursive: true, force: true })
    })
    const send = (text: string) => lab.app.receive(lab.world.turn(text))
    await send(question)
    await send("When should I get there for the second one?")
    await send(save)
    const reminder = await send("Remind me when to leave for it.")
    assert.equal(reminder.state, "waiting")
    const event = lab.cal.find((e) => e.title === "Acoustic trio")!
    const at = event.start - 47 * minute
    const original = exampleInputs(clock.now()).entries.filter((s) => s.section === "events")
    lab.close()
    lab = fixture(dir, { clock })
    lab.install.outings!.port.listings = async () => ({
      complete: !outage,
      stories: original.map((r) => ({
        ...r,
        known: clock.now(),
        observed: clock.now(),
        event: { ...r.event!, checked: clock.now(), radar: clock.now() },
        existingPlan: true,
      })),
    })
    clock.advance(at - clock.now() - minute)
    await lab.app.tick(true)
    assert.equal(lab.app.inbox.get(reminder.id)?.state, "waiting")
    clock.advance(minute)
    await lab.app.tick()
    await lab.app.tick()
    const sent = lab.world.transport.messages(reminder.id).filter((m) => m.kind === "answer")
    assert.equal(sent.length, 1)
    assert.match(sent[0].text, outage ? /5:38 PM.*official start/ : /5:23 PM.*5:45 PM/)
    assert.equal(lab.world.db.rows("private-calendar").length, 1)
  }
})

function freshEvents(s: ReturnType<typeof scene>) {
  const names = ["owner", "assistant", "secondary"]
  const accounts = { accounts: { calendars: names.map((name) => ({ name })) } } as Composio
  const hub = new Interchange(s.store, accounts, {}, s.app.settings.profile.timeZone)
  const post = hub.bind(s.install)
  const scope = sourceScope("events", "", names)
  const emit = (sequence: number, state = "current", extra: object = {}, project = "fresh.events") =>
    post(
      "/v1/followups/version",
      {
        sequence,
        state,
        at: s.clock.now(),
        scope,
        ...(state === "current" ? { digest: listingDigest(s.rows) } : {}),
        ...extra,
      },
      { id: "event", role: "source", environment: "local", project },
    )
  s.port.version = (stories) =>
    hub.versions.version("events", "", stories ? { type: "events", stories } : undefined)
  const metrics = (name: string) =>
    s.store.rows<{ name: string }>("metric").filter((r) => r.data.name === name)
  return { emit, metrics }
}
test("a verified event selection prepares two different timing answers, preserves fresh calendar checks and never warms a write", async (t) => {
  const s = scene(t),
    { emit, metrics } = freshEvents(s)
  const calendar = s.install.wiring.calendar!,
    read = calendar.read
  let calendars = 0
  calendar.read = async (...args) => {
    calendars++
    return read(...args)
  }
  await emit(1)
  await s.ask()
  await idle()
  assert.equal(s.store.rows("prepared").length, 0)
  await s.ask("When does it start?")
  await s.ask("The second one.")
  await idle()
  assert.equal(s.store.rows("prepared").length, 2)
  assert.equal(s.reads(), 2)
  const links = s.links.length
  const cal = calendars
  assert.match((await s.ask("When do doors open?")).outcome!.text, /5:30 PM CST/)
  assert.equal(s.reads(), 2)
  assert.equal(s.store.rows("prepared").length, 1)
  assert.equal(calendars, cal)
  s.clock.advance(1000)
  await emit(2)
  const arrival = await s.ask("When should I get there?")
  assert.match(arrival.outcome!.text, /I’d aim for 5:45/)
  assert.equal(s.reads(), 2)
  assert.equal(calendars, cal + 1)
  assert.equal(s.links.length, links)
  assert.equal(s.store.rows("prepared").length, 0)
  assert.equal(metrics("event-forecast-delivered").length, 2)
  assert.equal(s.store.rows("grant").length, 0)
  const save = await s.ask("Put it on my calendar.")
  assert.equal(save.state, "done")
  assert.equal(s.reads(), 4)
  assert.equal(s.links.length, links + 2)
  assert.equal(s.appointments().length, 1)
  assert.equal(s.appointments()[0].data.start, s.rows[1].event!.at)
})
test("a scoped source confirmation can only match a complete, identical listing. Content edits, expiry, revocation and gaps force a new read", async (t) => {
  for (const why of ["updated", "unknown", "gap", "expired", "signal", "wrong digest", "new hold"]) {
    const s = scene(t),
      { emit, metrics } = freshEvents(s)
    await assert.rejects(emit(1, "current", {}, "radar.venues"))
    await assert.rejects(emit(1, "current", {}, "fresh.calendar"))
    await assert.rejects(
      emit(1, "current", { scope: sourceScope("events", "", ["owner", "assistant", "different"]) }),
    )
    await assert.rejects(emit(1, "current", { at: s.clock.now() + 1 }))
    await emit(1, "current", why === "wrong digest" ? { digest: listingDigest(s.rows.slice(1)) } : {})
    await s.ask()
    await s.ask("When does the second one start?")
    await idle()
    assert.equal(s.store.rows("prepared").length, why === "wrong digest" ? 0 : 2, why)
    if (why === "updated") {
      s.rows[1].event!.doors! += minute
      await emit(2)
    }
    if (why === "unknown" || why === "gap") await emit(2, "incomplete")
    if (why === "gap") await emit(3)
    if (why === "expired") s.clock.advance(30_000)
    if (why === "signal") await changes(s).events()
    if (why === "new hold") {
      const at = s.rows[1].event!.at
      s.cal.push({ ...s.cal[0], id: "conflict", start: at - 10 * minute, end: at })
    }
    const reply = await s.ask("When should I get there?")
    assert.equal(s.reads(), why === "new hold" ? 2 : 3, why)
    assert.equal(metrics("event-forecast-delivered").length, 0, why)
    if (why === "new hold" || why === "updated") {
      assert.equal(reply.state, "failed")
      assert.doesNotMatch(reply.outcome!.text, /5:45/)
    } else assert.match(reply.outcome!.text, /5:45/)
    assert.equal(s.appointments().length, 0)
  }
})
test("stale or uncertain delivery cannot turn a prepared arrival answer into a fresh selection", async (t) => {
  const s = scene(t),
    { emit, metrics } = freshEvents(s)
  await emit(1)
  await s.ask()
  await s.ask("When does the second one start?")
  await idle()
  s.world.transport.drop = 1
  const pending = await s.ask("When should I get there?")
  assert.equal(pending.state, "delivering")
  await emit(2, "incomplete")
  s.clock.advance(16_000)
  await s.app.tick()
  const sent = s.world.transport.messages(pending.id)
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /expired/)
  assert.doesNotMatch(sent[0].text, /5:45/)
  assert.equal(metrics("event-forecast-delivered").length, 0)
  assert.equal(metrics("forecast-used").length, 0)
  assert.equal((await s.ask("Put it on my calendar.")).state, "failed")
  assert.equal(s.appointments().length, 0)
})
test("a search returning one option can warm the first arrival question. A new foreground turn or zero budget cancels advance work", async (t) => {
  for (const n of [0, 1, 2, 3]) {
    const s = scene(t),
      { emit } = freshEvents(s)
    s.rows.splice(0, s.rows.length, s.rows[1])
    s.app.settings.memory.maxPreparations = Math.min(n, 2) as 0 | 1 | 2
    await emit(1)
    const out = await s.ask()
    assert.equal(out.state, "done")
    if (n === 3) await s.ask("What is 2 + 2?")
    await idle()
    assert.equal(s.store.rows("prepared").length, n === 3 ? 0 : n)
    if (n !== 3) {
      assert.match((await s.ask("When should I get there?")).outcome!.text, /5:45/)
      assert.equal(s.reads(), n ? 1 : 2)
    }
  }
})

test("separate set and show duration questions use the lineup, including a late-night set, without reusing an old artist", async (t) => {
  const s = scene(t),
    { emit, metrics } = freshEvents(s)
  const row = s.rows[1],
    event = row.event!
  s.rows.splice(0, s.rows.length, row)
  event.likedSet = { name: "Lights Over Water", at: event.at + 47 * minute }
  delete event.doors
  await emit(1)
  await s.ask()
  await idle()
  assert.match(
    (await s.ask("When do they go on?")).outcome!.text,
    /Lights Over Water plays .* at 6:47 PM CST/,
  )
  assert.equal(s.reads(), 1)
  assert.match((await s.ask("How long is the show?")).outcome!.text, /1 hr 30 min, ending 7:30 PM CST/)
  assert.equal(s.reads(), 2)
  assert.equal(metrics("forecast-used").length, 1)
  assert.equal(s.appointments().length, 0)
  await s.ask()
  await idle()
  event.likedSet.name = "Changed lineup"
  await emit(2)
  assert.equal((await s.ask("What time is their set?")).state, "failed")
  assert.equal(metrics("forecast-used").length, 1)
  event.at += 5 * hour
  event.end! += 5 * hour
  event.likedSet = { name: "Nightfall", at: event.at + 75 * minute }
  await emit(3)
  await s.ask()
  await idle()
  const late = await s.ask("When does the band play?")
  assert.match(late.outcome!.text, /Nightfall plays .* at 12:15 AM CST/)
  assert.equal(metrics("forecast-used").length, 2)
})
test("two different shows can promote duration. Restated prices and locations never count as new prepared information", async (t) => {
  const s = scene(t),
    { emit, metrics } = freshEvents(s)
  const row = s.rows[1],
    event = row.event!
  s.rows.splice(0, s.rows.length, row)
  s.app.settings.memory.maxPreparations = 1
  let sequence = 0
  for (const title of ["Spring", "Summer", "Fall", "Winter"]) {
    row.ref = "program-" + title
    event.title = title
    await emit(++sequence)
    const found = await s.ask()
    assert.match(found.outcome!.text, /Free.*\n.*Eastside Listening Room/)
    await idle()
    const before = s.reads()
    if (title === "Winter") {
      assert.match((await s.ask("How much is it?")).outcome!.text, /Free/)
      await idle()
      assert.match((await s.ask("Where is it?")).outcome!.text, /Eastside Listening Room/)
      assert.equal(s.reads(), before + 2)
      break
    }
    assert.match((await s.ask("How long is it?")).outcome!.text, /1 hr 30 min/)
    assert.equal(s.reads(), before + (title === "Fall" ? 0 : 1), title)
    await idle()
  }
  assert.equal(metrics("forecast-used").length, 1)
  assert.equal(metrics("event-forecast-delivered").length, 1)
  assert.equal(s.appointments().length, 0)
})
test("an arrival answer already includes the liked set, so the same set time cannot earn another hit", async (t) => {
  const s = scene(t),
    { emit, metrics } = freshEvents(s)
  const row = s.rows[1],
    event = row.event!
  s.rows.splice(0, s.rows.length, row)
  event.likedSet = { name: "Featured act", at: event.at + 40 * minute }
  delete event.doors
  await emit(1)
  await s.ask()
  await idle()
  assert.match((await s.ask("When should I get there?")).outcome!.text, /Featured act plays at/)
  await idle()
  assert.match((await s.ask("What time do they play?")).outcome!.text, /Featured act plays/)
  assert.equal(metrics("forecast-used").length, 1)
  assert.equal(s.reads(), 2)
})

test("the same search can move from a weekend over budget to a verified, bookable choice on another day", async (t) => {
  const { ask, appointments, reads, provider, links, rows } = scene(t)
  const first = await ask("Any fun stuff going on this weekend?")
  assert.match(first.outcome!.text, /Two-color print workshop/)
  assert.doesNotMatch(first.outcome!.text, /trio|garden/)
  const budget = await ask("Anything under $10?")
  assert.match(budget.outcome!.text, /confirmed price/)
  assert.equal(links.length, 1)
  const changed = await ask("What about Tuesday evening instead?")
  assert.match(changed.outcome!.text, /Night garden walk · \$8/)
  assert.equal(links.at(-1), rows[2].links![0])
  assert.equal(reads(), 3)
  assert.equal(appointments().length, 0)
  const save = await ask("Put it on my calendar.")
  assert.equal(save.state, "done")
  assert.deepEqual(
    appointments().map((e) => e.data.title),
    ["Night garden walk"],
  )
  assert.equal(provider.calls, 0)
})
test("budgets require one exact advertised price and a fresh calendar. A changed admission amount blocks saving", async (t) => {
  const { ask, appointments, links, rows, cal } = scene(t)
  rows[0].event!.price = "$10.00"
  rows[2].event!.price = "USD 9.99"
  const r = await ask("Find me something fun to do under ten dollars in the next seven days")
  assert.match(r.outcome!.text, /Acoustic trio.*\n[\s\S]*Night garden/)
  assert.doesNotMatch(r.outcome!.text, /workshop/)
  assert.equal(links.length, 2)
  const inclusive = await ask("How about up to $10?")
  assert.match(inclusive.outcome!.text, /workshop/)
  assert.equal(links.length, 5)
  rows[0].event!.price = "From $1"
  rows[1].event!.price = "$5 + fees"
  rows[2].event!.price = "EUR 4"
  const none = await ask("Anything under $25?")
  assert.match(none.outcome!.text, /confirmed price/)
  assert.equal(links.length, 5)
  rows[2].event!.price = "$8"
  rows[1].event!.price = "No cover"
  cal.push({ ...cal[1], confirmed: false, start: rows[1].event!.at, end: rows[1].event!.end! })
  const fixed = await ask("Up to eight bucks.")
  assert.match(fixed.outcome!.text, /Night garden/)
  assert.doesNotMatch(fixed.outcome!.text, /trio|workshop/)
  rows[2].event!.price = "$9"
  assert.equal((await ask("Put it on my calendar")).state, "failed")
  assert.equal(appointments().length, 0)
})
test("follow-up filters check the original source, audience, delivery, expiry and scope. They never start a listing watch", async (t) => {
  for (const why of [
    "device",
    "intervening",
    "expired",
    "withdrawn",
    "wrong-room",
    "extra instruction",
    "dropped",
  ]) {
    const { ask, clock, reads, app, world, appointments } = scene(t)
    if (why === "dropped") world.transport.drop = 1
    const root = await ask()
    if (why === "intervening") await ask("What time is it?")
    if (why === "withdrawn") {
      const source = app.inbox.get(root.id)!
      source.payload = { ...source.payload, retired: true }
      app.inbox.save(source)
    }
    if (why === "expired") clock.advance(10 * minute)
    const n = reads()
    const result = await ask(
      why === "extra instruction" ? "Anything under $10 and invite Quinn?" : "Only the free ones.",
      why === "device" ? { device: "new" } : why === "wrong-room" ? { room: "Outside" } : {},
    )
    assert.equal(reads(), n, why)
    assert.doesNotMatch(result.outcome?.text ?? "", /Acoustic trio/, why)
    assert.equal(watchOf(result), undefined)
    assert.equal(appointments().length, 0)
  }
})
test("a filtered search cannot outlive or ignore a superseded ancestor when saving", async (t) => {
  for (const why of ["edit", "expiry"]) {
    const { ask, clock, app, appointments } = scene(t)
    const root = await ask()
    clock.advance(9 * minute)
    assert.match((await ask("Just the free ones")).outcome!.text, /Acoustic trio/)
    if (why === "edit") {
      const source = app.inbox.get(root.id)!
      source.revision++
      app.inbox.save(source)
    } else clock.advance(minute)
    assert.equal((await ask("Put it on my calendar")).state, "failed", why)
    assert.equal(appointments().length, 0)
  }
})
test("weekday outings use local time, with explicit price bounds and no unparsed constraints", () => {
  const zone = "America/Menominee",
    at = instant("2027-03-12", "11:00", zone)
  const sunday = outingRequest("Anything fun happening on Sunday under $12.50?", at, zone)!
  assert.equal(sunday.start, instant("2027-03-14", "00:00", zone))
  assert.equal(sunday.end - sunday.start, 23 * hour)
  assert.equal(sunday.maxCents, 1249)
  const next = outingRequest("Any shows next Friday night up to $20?", at, zone)!
  assert.equal(next.start, instant("2027-03-19", "17:00", zone))
  assert.equal(next.maxCents, 2000)
  assert.equal(next.artist, true)
  for (const text of [
    "Any events tonight for less than $10 and buy two?",
    "Anything under $50 for me and Max tomorrow?",
    "Any fun stuff going on Saturday near work?",
    "Any free events this weekend under $12?",
    "Any free events tonight or Monday?",
    "What can I do today for £5?",
  ])
    assert.equal(outingRequest(text, at, zone), undefined, text)
})
