import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fixture } from "../src/fixture/app.ts"
import { extendedSite, exampleBindings } from "../src/fixture/extended-site.ts"
import { parseSite } from "../src/ops/site.ts"
import { ManualClock, minute, hour, day, instant, iso, key } from "../src/core/util.ts"
import type { Input } from "../src/core/types.ts"
import { Http } from "../src/adapters/http.ts"
import { PersonalRecords } from "../src/adapters/personal.ts"
import { Directions, travelBinding } from "../src/adapters/routes.ts"
import { estimateStart } from "../src/work/arrival-question.ts"
import { departureRequest } from "../src/work/departures.ts"
import type { Composio } from "../src/adapters/communication.ts"
import { Interchange } from "../src/ops/interchange.ts"

const command = "Remind me when to leave for my Design review."
function setup(t: TestContext, at?: number) {
  const clock = new ManualClock(at),
    folder = mkdtempSync(join(tmpdir(), "trips-"))
  const f = fixture(folder, { clock, persist: false })
  const { app, install, world, cal, store } = f
  t.after(async () => {
    await app.drain()
    f.close()
    rmSync(folder, { recursive: true, force: true })
  })
  const ask = (text = command, extra: Partial<Input> = {}) => app.receive(world.turn(text, extra))
  const event = cal.find((e) => e.id === "next")!
  const move = (by: number) => {
    event.start += by
    event.end += by
  }
  const accounts = { calendars: [{ name: "secondary" }, { name: "owner" }] }
  const hub = new Interchange(store, { accounts } as Composio, {}, app.settings.profile.timeZone).bind(
    install,
  )
  const changed = (
    version: number,
    account = "secondary",
    role: "source" | "owner" = "source",
    extra: object = {},
  ) =>
    hub(
      "/v1/itinerary/changed",
      { event: event.id, at: clock.now(), version, ...extra },
      { role, id: "lab", project: "itinerary." + account, environment: "test" },
    )
  const replies = (id: string) => world.transport.messages(id).filter((x) => x.kind === "answer")
  return { ...f, clock, ask, event, move, replies, changed, watch: install.departures }
}
test("time to a mapped place and personalized preparation are quick private reads with no followup scheduled", async (t) => {
  const { ask, app, provider } = setup(t)
  const first = await ask("How long will it take me to get to Studio from here?")
  assert.match(first.outcome!.text, /about 17 min.*6.7 miles/)
  assert.equal(first.outcome?.private, true)
  const when = await ask("What time should we head out for the design review today with 5 minutes of prep?")
  assert.match(when.outcome!.text, /9:28 AM CST.*9:23 AM CST/)
  assert.equal(when.state, "done")
  assert.equal(app.store.rows("run", { status: "waiting" }).length, 0)
  assert.equal(
    (
      await ask("When do I need to leave for my next event, allowing 0 minutes to get ready?")
    ).outcome?.text.includes("getting ready"),
    false,
  )
  assert.equal((await ask("How long is the drive to an unknown place?")).state, "failed")
  assert.equal(provider.calls, 0)
  assert.equal(departureRequest("My friend said to remind me when to leave for work."), undefined)
})
test("a calendar wake is bound to an authorized account, monotonic and only advances a recheck of the original appointment", async (t) => {
  const { ask, app, world, clock, changed, event, move, replies } = setup(t)
  const r = await ask()
  assert.equal(r.state, "waiting")
  assert.equal(r.due, clock.now() + minute)
  assert.deepEqual(await changed(1, "owner"), { accepted: true })
  assert.equal(app.inbox.get(r.id)?.due, r.due)
  await assert.rejects(changed(1, "unknown"))
  await assert.rejects(changed(1, "secondary", "owner"))
  await assert.rejects(changed(1, "secondary", "source", { start: event.start - hour }))
  await assert.rejects(changed(1, "secondary", "source", { at: clock.now() - 5 * minute }))
  await assert.rejects(changed(1, "secondary", "source", { at: clock.now() + 1 }))
  event.title = "Revised schedule"
  event.place = "Cedar Hall"
  move(-27 * minute)
  assert.deepEqual(await changed(3), { accepted: true })
  assert.deepEqual(await changed(3), { accepted: false })
  assert.deepEqual(await changed(2), { accepted: false })
  assert.equal(app.inbox.get(r.id)?.due, clock.now())
  await app.tick()
  const sent = replies(r.id)
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /9:10 AM.*Start getting ready now.*8 min.*Revised schedule/)
  assert.doesNotMatch(sent[0].text, /17 min|Design review/)
  clock.advance(2 * hour)
  await changed(4)
  await app.tick()
  assert.equal(world.transport.messages(r.id).length, 2)
})
test("a calendar cancellation cannot silently rebind a watch to a replacement with the same title or id in a different account", async (t) => {
  const { ask, app, event, cal, clock, replies } = setup(t)
  const r = await ask()
  cal.push({ ...event, id: "other" }, { ...event, account: "other" })
  event.confirmed = false
  clock.advance(minute)
  await app.tick()
  assert.equal(app.inbox.get(r.id)?.state, "done")
  assert.match(replies(r.id)[0].text, /closed the reminder/)
  clock.advance(hour)
  await app.tick()
  assert.equal(replies(r.id).length, 1)
})
test("a correction to the destination in flight is re-read without answering based on an old route", async (t) => {
  const { ask, watch, event, changed, move } = setup(t)
  const real = watch.travel!.estimate
  let calls = 0
  watch.travel!.estimate = async (place, s) => {
    calls++
    if (calls === 1) {
      event.place = "Cedar Hall"
      move(5 * minute)
      await changed(9)
    }
    return real(place, s)
  }
  const r = await ask("When should I leave for my Design review?")
  assert.equal(calls, 2)
  assert.match(r.outcome!.text, /9:42 AM.*9:32 AM.*8 min/)
})
test("a failed delivery rechecks before retry, but a lost acknowledgment reconciles the original without a second alert", async (t) => {
  const { ask, app, world, clock, changed, move, replies, event } = setup(t)
  const r = await ask()
  clock.advance(18 * minute)
  world.transport.drop = 1
  await app.tick()
  assert.equal(app.inbox.get(r.id)?.state, "delivering")
  move(8 * minute)
  await changed(1)
  clock.advance(16_000)
  await app.tick()
  await app.tick()
  assert.equal(app.inbox.get(r.id)?.state, "waiting")
  assert.equal(replies(r.id).length, 0)
  clock.advance(8 * minute)
  world.transport.disconnect = 1
  await app.tick()
  assert.equal(app.inbox.get(r.id)?.state, "delivering")
  assert.match(replies(r.id)[0].text, /9:36 AM/)
  event.place = "Cedar Hall"
  await changed(2)
  clock.advance(16_000)
  await app.tick()
  assert.equal(replies(r.id).length, 1)
  assert.equal(app.inbox.get(r.id)?.state, "done")
})
test("a non-travel reminder survives a DST boundary, an earlier alarm and the source retry without accessing the tracker", async (t) => {
  const zone = "America/Menominee",
    at = instant("2027-03-14", "01:45", zone)
  const { watch, ask, clock, app, world, event, replies } = setup(t, at)
  event.start = instant("2027-03-14", "03:15", zone)
  event.end = event.start + hour
  let lookups = 0
  watch.travel!.estimate = async () => {
    lookups++
    throw Error("unexpected location access")
  }
  const r = await ask("Remind me to bring the samples 15 minutes before my Design review today.")
  assert.equal(r.state, "waiting")
  clock.advance(14 * minute)
  await app.tick()
  assert.equal(replies(r.id).length, 0)
  clock.advance(minute)
  await app.tick()
  assert.match(replies(r.id)[0].text, /bring the samples.*3:15 AM CDT/)
  assert.equal(world.transport.messages(r.id).length, 2)
  assert.equal(lookups, 0)
})
test("partial calendars and stale fixes retry within the original window and disclose a blocker when the time can no longer be verified", async (t) => {
  const { ask, app, clock, watch, replies } = setup(t)
  const r = await ask()
  const read = watch.read
  watch.read = async () => ({ checked: clock.now(), complete: false, events: [] })
  clock.advance(minute)
  await app.tick()
  assert.equal(app.inbox.get(r.id)?.state, "waiting")
  watch.read = read
  watch.travel!.estimate = async () => ({
    mode: "auto",
    observed: clock.now() - 5 * minute,
    checked: clock.now(),
    minutes: 2,
    distance: 1,
    reference: "estimate",
  })
  clock.advance(minute)
  await app.tick()
  assert.equal(replies(r.id).length, 0)
  clock.advance(16 * minute)
  await app.tick()
  assert.match(replies(r.id)[0].text, /couldn’t verify the current position/)
  assert.doesNotMatch(replies(r.id)[0].text, /17 min|2 min|9:28/)
  assert.equal(app.inbox.get(r.id)?.state, "failed")
})
test("a reminder from a shared speaker only reports the calendar title and route privately", async (t) => {
  const { ask, app, world, clock, replies } = setup(t)
  const r = await ask(command, {
    source: "speaker",
    audience: "shared",
    room: "Bedroom",
    venue: "studio",
    consent: true,
  })
  assert.equal(r.state, "waiting")
  const ack = world.transport.messages(r.id)[0]
  assert.match(ack.text, /privately/)
  assert.doesNotMatch(ack.text, /Design review|17 min|9:28/)
  clock.advance(18 * minute)
  await app.tick()
  const reply = replies(r.id)[0]
  assert.equal(reply.origin.surface, "discord")
  assert.equal(reply.origin.venue, app.settings.privateVenue)
  assert.match(reply.text, /Design review/)
})
test("ambiguity, all-day events, invalid lead times and stops do not leave a hidden alarm", async (t) => {
  const { ask, app, cal, event, clock, replies } = setup(t)
  cal.push({ ...event, id: "also", start: event.start + day, end: event.end + day })
  assert.match((await ask()).outcome!.text, /more than one match/)
  event.allDay = true
  assert.equal((await ask("Remind me 5 min before my Design review today")).state, "failed")
  event.allDay = false
  assert.equal((await ask("Remind me 0 minutes before the Design review today")).state, "failed")
  assert.equal((await ask("Remind me 25 hours before the Design review tomorrow")).state, "failed")
  const r = await ask("Remind me when to leave for the Design review today")
  assert.equal(r.state, "waiting")
  await ask("/stop")
  clock.advance(18 * minute)
  await app.tick()
  assert.equal(app.inbox.get(r.id)?.state, "cancelled")
  assert.equal(replies(r.id).length, 0)
})
test("the private route requires one authenticated installation, a tracker, unique aliases and an account-scoped source", () => {
  const site = extendedSite(exampleBindings())
  assert.equal(site.travel?.mode, "auto")
  assert.throws(() => parseSite({ ...site, personal: undefined }))
  assert.throws(() => parseSite({ ...site, travel: { ...site.travel, privateRouter: false } }))
  assert.throws(() =>
    parseSite({
      ...site,
      travel: { ...site.travel, places: [...site.travel!.places, { lat: 0, lon: 0, label: "studio" }] },
    }),
  )
  assert.throws(() =>
    parseSite({
      ...site,
      clients: site.clients.map((c) =>
        c.project.startsWith("itinerary.") ? { ...c, project: "itinerary.z" } : c,
      ),
    }),
  )
  delete site.secrets.files.directions
  assert.throws(() => parseSite(site))
})
test("requests reveal only coordinates and route parameters to the router and reject wrong locations, stale position, partial trips and response substitution", async () => {
  const clock = new ManualClock(),
    signal = AbortSignal.timeout(5000)
  let age = 0,
    accuracy: number | undefined = 20,
    sourceReads = 0,
    lookups = 0
  const tracker = new Http("https://tracker.invalid", undefined, async () => {
    sourceReads++
    return Response.json({
      entity_id: "person.example",
      state: "home",
      last_updated: iso(clock.now() - age),
      attributes: { latitude: 12.4, longitude: -31.2, gps_accuracy: accuracy },
    })
  })
  const personal = new PersonalRecords({ sources: [], tracker: "person.example" }, tracker, tracker, clock)
  let issue = ""
  const route = new Http("https://router.invalid", undefined, async (url, init) => {
    assert.equal(url.search, "")
    assert.equal(url.pathname, "/route")
    assert.doesNotMatch(String(init.body), /example|home|studio|door/i)
    const q = JSON.parse(String(init.body))
    lookups++
    const summary = { time: 601, length: 4.5 }
    const locations = q.locations.map((p: object, original_index: number) => ({ ...p, original_index }))
    if (issue === "point") locations.reverse()
    if (issue === "late") clock.advance(5 * minute)
    return Response.json({
      id: issue === "id" ? "wrong" : q.id,
      trip: { status: 0, units: "miles", locations, legs: issue === "partial" ? [] : [{ summary }], summary },
    })
  })
  const config = travelBinding.parse({
    privateRouter: true,
    places: [
      { label: "Studio", lat: 13.7, lon: -31.2, aliases: ["Door"] },
      { label: "Trail", lat: 13.0, lon: -31.1 },
    ],
  })
  const directions = new Directions(config, route, personal, clock)
  const use = () => directions.estimate("door", signal)
  await assert.rejects(directions.estimate("Unmapped", signal))
  assert.equal(sourceReads, 0)
  age = 5 * minute
  await assert.rejects(use())
  age = 0
  accuracy = 200
  await assert.rejects(use())
  accuracy = undefined
  await assert.rejects(use())
  accuracy = 25
  assert.equal(lookups, 0)
  assert.equal((await use()).minutes, 11)
  const reads = sourceReads
  assert.equal((await directions.between("Trail", "Studio", signal)).minutes, 11)
  assert.equal(sourceReads, reads)
  await assert.rejects(directions.between("Studio", "Door", signal))
  await assert.rejects(async () => directions.between("Not a place", "Studio", signal))
  assert.equal(sourceReads, reads)
  for (issue of ["id", "point", "partial", "late"]) await assert.rejects(use())
})

test("checking a named list a day before an event follows the same calendar item, reads the latest list and needs no location", async (t) => {
  const { ask, event, move, watch, world, app, clock, changed, replies, store } = setup(t)
  event.title = "Dinner"
  move(day)
  const port = watch.lists!.backend,
    source = port.read
  let reads = 0,
    trips = 0
  port.read = async (n, s) => {
    reads++
    return source(n, s)
  }
  watch.travel!.estimate = async () => {
    trips++
    throw Error("unrelated")
  }
  const r = await ask("Check my grocery list a day before dinner")
  assert.equal(r.state, "waiting")
  assert.equal(r.due, clock.now() + 5 * minute)
  assert.match(world.transport.messages(r.id)[0].text, /check the list.*9:45 AM/i)
  assert.equal(reads, 1)
  move(-10 * minute)
  await changed(1)
  await app.tick()
  assert.equal(reads, 1)
  assert.equal(replies(r.id).length, 0)
  await ask("Check off the limes on my grocery list")
  const before = reads
  clock.advance(35 * minute)
  await app.tick()
  const final = app.inbox.get(r.id)!
  assert.equal(final.state, "done")
  assert.ok(final.proof)
  assert.equal(reads, before + 1)
  assert.equal(trips, 0)
  assert.match(replies(r.id)[0].text, /Dinner starts Sat, 9:35 AM.*1 left.*Oats/)
  assert.doesNotMatch(replies(r.id)[0].text, /Limes|Bread/)
  assert.doesNotMatch(JSON.stringify(store.get("plane-sync", r.id)), /Limes|Oats/)
  assert.equal(store.rows("wake").length, 0)
  await app.tick()
  assert.equal(replies(r.id).length, 1)
})

test("an explicit list check survives a correction without losing the original event or list. It stays private after a call", async (t) => {
  const { ask, cal, event, app, clock, replies, world } = setup(t)
  const frames = {
    source: "glasses",
    device: "frames",
    venue: "glasses",
    room: "Studio",
    consent: true,
  } as const
  const first = await ask(
    "Check what's left on my grocery list fifteen minutes before the Design review.",
    frames,
  )
  assert.equal(first.state, "waiting")
  cal.push({ ...event, id: "new", start: event.start + hour, end: event.end + hour })
  const wrong = await ask("Make it half an hour.", { ...frames, device: "second" })
  assert.notEqual(wrong.id, first.id)
  assert.equal(app.inbox.get(first.id)!.revision, 1)
  const key = world.transport.messages(first.id).find((m) => m.kind === "ack")!
  const sent = world.db.get<{ delivery: { remote: string } }>("delivered", key.id)
  const r = await ask("Make it half an hour.", {
    ...frames,
    reply: { venue: "glasses", thread: "main", message: sent!.delivery.remote },
  })
  assert.equal(r.id, first.id)
  assert.equal(r.state, "waiting")
  assert.equal(r.revision, 2)
  const invalid = await ask("Make it 25 hours.", frames)
  assert.notEqual(invalid.id, r.id)
  assert.equal(app.inbox.get(r.id)!.revision, 2)
  clock.advance(15 * minute)
  await app.tick()
  assert.equal(replies(r.id).length, 1)
  assert.equal(replies(r.id)[0].origin.venue, app.settings.privateVenue)
  assert.match(replies(r.id)[0].text, /2 left.*Limes, Oats/)
  assert.equal(world.board.creates, 1)
})

test("a failed list read, replaced list or cancelled event cannot produce an all-clear or show another list", async (t) => {
  for (const fault of ["offline", "replaced", "cancelled", "clear"]) {
    const { ask, app, clock, event, watch, replies } = setup(t)
    const r = await ask("Check my grocery list 30 minutes before the Design review.")
    assert.equal(r.state, "waiting")
    let reads = 0
    watch.lists!.backend.read = async () => {
      reads++
      if (fault === "offline") throw Error("list service unavailable")
      return { target: fault === "replaced" ? "another" : key("fixture", "grocery"), rows: [] }
    }
    if (fault === "cancelled") event.confirmed = false
    clock.advance(15 * minute)
    await app.tick()
    assert.equal(replies(r.id).length, 1)
    assert.equal(reads, fault === "cancelled" ? 0 : 1)
    const answer = replies(r.id)[0].text
    if (fault === "clear") assert.match(answer, /Nothing’s left/)
    else assert.doesNotMatch(answer, /Nothing’s left|Limes|Bread|Oats|all clear/i)
    if (fault === "replaced") assert.match(answer, /identity/)
    if (fault === "offline") assert.match(answer, /couldn’t verify/)
    if (fault === "cancelled") assert.match(answer, /no longer confirmed/)
  }
})

test("only a private, directed owner check can read the list. A plain reminder to review it stays a reminder", async (t) => {
  const { ask, app, watch, replies, clock } = setup(t)
  let reads = 0
  watch.lists!.backend.read = async () => {
    reads++
    throw Error("no read")
  }
  const q = "Check my grocery list before my Design review"
  for (const venue of [
    { source: "speaker", audience: "shared", consent: true },
    { source: "glasses", consent: false },
    { audience: "shared" },
  ] as const)
    assert.equal((await ask(q, venue)).state, "failed")
  assert.equal((await ask("Check my missing list before my Design review")).state, "failed")
  const r = await ask("Remind me to check my grocery list half an hour before my Design review")
  clock.advance(15 * minute)
  await app.tick()
  assert.match(replies(r.id)[0].text, /Reminder to check my grocery list/)
  assert.equal(reads, 0)
  assert.equal((await ask("Check my grocery list 45 minutes before my Design review")).state, "failed")
  assert.equal(reads, 1)
})

test("a dropped reply is refreshed if someone finished shopping, and the next lost acknowledgement cannot send another check", async (t) => {
  const { ask, app, clock, replies, world } = setup(t)
  const r = await ask("Check my grocery list half an hour before the Design review.")
  clock.advance(15 * minute)
  world.transport.drop = 1
  await app.tick()
  assert.equal(app.inbox.get(r.id)?.state, "delivering")
  await ask("Check off limes on my grocery list")
  clock.advance(16_000)
  await app.tick()
  world.transport.disconnect = 1
  await app.tick()
  assert.equal(replies(r.id).length, 1)
  assert.match(replies(r.id)[0].text, /1 left.*Oats/)
  assert.doesNotMatch(replies(r.id)[0].text, /Limes/)
  clock.advance(16_000)
  await app.tick()
  assert.equal(app.inbox.get(r.id)?.state, "done")
  assert.equal(replies(r.id).length, 1)
})

test("daily event preparation catches up after restart once, without storing the list in the scheduled work", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "attache-bags-")),
    clock = new ManualClock()
  let f = fixture(root, { clock })
  t.after(async () => {
    await f.app.drain()
    f.close()
    rmSync(root, { recursive: true, force: true })
  })
  const start = clock.now() + day + 5 * minute
  const event = { ...f.cal[1], start, end: start + hour, title: "Trail cleanup", id: "cleanup" }
  f.cal.push(event)
  f.world.db.put("environment", "initial-calendar", f.cal)
  const r = await f.app.receive(f.world.turn("Check my grocery list before the trail cleanup."))
  assert.equal(r.state, "waiting")
  assert.doesNotMatch(JSON.stringify(r), /Limes|Oats|Bread/)
  assert.equal(r.due, clock.now() + minute)
  await f.app.drain()
  f.close()
  clock.advance(6 * minute)
  f = fixture(root, { clock })
  await f.install.poll(true)
  assert.equal(f.app.inbox.get(r.id)?.state, "done")
  const answers = () => f.world.transport.messages(r.id).filter((m) => m.kind === "answer")
  assert.equal(answers().length, 1)
  assert.match(answers()[0].text, /Trail cleanup.*Limes, Oats/)
  await f.install.poll(true)
  assert.equal(answers().length, 1)
  assert.equal(f.world.board.items().filter((x) => x.projection.request === r.id).length, 1)
  assert.equal(f.provider.calls, 0)
})

test("a private travel conversation recomputes the actual margin without setting or moving a reminder", async (t) => {
  const { ask, app, clock, watch, event, provider, cal } = setup(t)
  const real = watch.travel!.estimate
  let routes = 0
  watch.travel!.estimate = (p, s) => {
    routes++
    return real(p, s)
  }
  const when = await ask("How soon is my next meeting?")
  assert.match(when.outcome!.text, /45 min/)
  assert.match((await ask("When should I leave for it?")).outcome!.text, /9:28 AM CST/)
  const option = await ask("Can I still make it if I leave in twenty minutes?")
  assert.equal(option.outcome!.private, true)
  assert.match(option.outcome!.text, /8 minutes early.*9:20 AM CST.*9:37 AM CST.*17 min.*Design review/)
  assert.equal(option.outcome!.evidence?.length, 2)
  clock.advance(minute)
  assert.match((await ask("How much time does that leave me?")).outcome!.text, /8 minutes early.*9:20 AM CST/)
  assert.match(
    (await ask("What if I wait another ten?")).outcome!.text,
    /2 minutes late.*9:30 AM CST.*9:47 AM CST.*Leave by Fri, 9:28 AM/,
  )
  event.place = "Cedar Hall"
  event.title = "New venue"
  assert.match(
    (await ask("How late would I be?")).outcome!.text,
    /7 minutes early.*9:30 AM .*8 min.*New venue/,
  )
  const tight = await ask("What about 9:35 AM?")
  assert.match(tight.outcome!.text, /2 minutes early.*tight.*9:35 AM/)
  assert.equal(routes, 6)
  assert.equal(app.store.rows("run", { status: "waiting" }).length, 0)
  assert.equal(provider.calls, 0)
  const reminder = await ask("Remind me when to leave.")
  assert.equal(reminder.state, "waiting")
  assert.equal((reminder.payload?.departure as { checkAt: number }).checkAt, event.start - 18 * minute)
  assert.equal(cal.filter((e) => e.title === "New venue").length, 1)
})
test("travel estimates follow one appointment and the supplied time, never a replacement title or device", async (t) => {
  const { ask, clock, event, cal, watch } = setup(t)
  const real = watch.travel!.estimate
  let routes = 0
  watch.travel!.estimate = (p, s) => {
    routes++
    return real(p, s)
  }
  const direct = await ask("Will I be late for my Design review if I leave in half an hour?")
  assert.match(direct.outcome!.text, /2 minutes late.*9:47 AM/)
  const other = await ask("What if I leave now?", { device: "outside" })
  assert.doesNotMatch(other.outcome!.text, /9:|Design review|minute/)
  assert.equal(routes, 1)
  const initial = await ask("When should I leave for the Design review?")
  assert.equal(initial.state, "done")
  cal.push({ ...event, account: "other" }, { ...event, id: "substitute" })
  event.confirmed = false
  assert.match((await ask("Can I make it if I leave right now?")).outcome!.text, /didn’t find/)
  assert.equal(routes, 2)
  cal.splice(cal.length - 2, 2)
  event.confirmed = true
  await ask("When should I leave for the design review?")
  clock.advance(5 * minute)
  assert.match((await ask("What if I leave in ten?")).outcome!.text, /Which calendar event/)
  assert.equal(routes, 3)
})
test("a clock estimate refuses an ambiguous time, a time already past, combined instructions and stale routes", async (t) => {
  const { ask, watch, app, clock } = setup(t)
  await ask("When should I leave for my next event?")
  const real = watch.travel!.estimate
  let routes = 0
  watch.travel!.estimate = async (p, s) => {
    routes++
    return { ...(await real(p, s))!, observed: clock.now() - 5 * minute }
  }
  for (const text of [
    "What if I leave at 9:15?",
    "What if I leave at 8:55 AM?",
    "What if I leave in 4 hours and remind me to call?",
    "What if I leave at 9:15 AM to send an email?",
    "What if I leave in thirty seconds?",
  ]) {
    const r = await ask(text)
    assert.equal(r.state, "failed", text)
    assert.doesNotMatch(r.outcome!.text, /Design review|17 min|late\./)
  }
  assert.equal(routes, 0)
  const no = await ask("Will I be on time if I leave right now?")
  assert.match(no.outcome!.text, /couldn’t verify the current position/)
  assert.equal(routes, 1)
  assert.equal(app.store.rows("run", { status: "waiting" }).length, 0)
})
test("a departure question uses the same definition of meeting as the agenda", async (t) => {
  const { ask, cal, event } = setup(t)
  cal.push({ ...event, id: "earlier", title: "Flight", kind: "flight", start: event.start - 20 * minute })
  const result = await ask("Can I make it to my next meeting if I leave now?")
  assert.match(result.outcome!.text, /28 minutes early.*9:17 AM CST.*Design review/)
  assert.doesNotMatch(result.outcome!.text, /Flight/)
  const second = await ask("What if I leave at nine twenty eight am?")
  assert.match(second.outcome!.text, /no buffer.*9:28 AM CST/)
})

test("local travel timestamps reject a gap and both copies of a repeated hour. Elapsed travel crosses both", () => {
  const zone = "America/Menominee"
  for (const [date, value] of [
    ["2026-03-08", "2:20 am"],
    ["2026-11-01", "1:30 am"],
  ]) {
    const at = instant(date, "00:30", zone)
    assert.equal(estimateStart({ type: "at", value }, at, zone), undefined)
    assert.equal(estimateStart({ type: "in", value: "two hours" }, at, zone), at + 2 * hour)
    assert.equal(estimateStart({ type: "at", value: "13:30" }, at, zone), instant(date, "13:30", zone))
  }
})

const stop = "Can I stop at Cedar Hall for ten minutes before my Design review?"
test("a stop estimate binds the exact meeting, both legs and live hours. A delay changes the visit, never the event", async (t) => {
  const { ask, world, store, cal, provider, watch } = setup(t)
  const original = structuredClone(cal)
  await ask("How soon is my next meeting?")
  const a = await ask("Can I stop at Cedar Hall for ten minutes before it?")
  assert.equal(a.state, "done")
  assert.equal(a.payload?.privateReading, true)
  assert.match(
    a.outcome!.text,
    /tentative hold clears.*10 minutes at Cedar Hall.*Head out by 9:18 AM CST.*9:22 AM.*23 minutes early.*by 9:36 AM CST.*8 min driving.*4 min on/,
  )
  assert.equal(a.outcome!.evidence!.length, 5)
  const b = await ask("What if I leave in ten minutes?")
  assert.match(b.outcome!.text, /9:32 AM.*13 minutes early/)
  const c = await ask("What if I stay for twenty minutes?")
  assert.match(c.outcome!.text, /too long.*up to 18 minutes at Cedar Hall.*9:36 AM.*Leaving at 9:10 AM/)
  const old = watch.travel!.between!
  watch.travel!.between = async (...args) => ({ ...(await old(...args)), minutes: 9 })
  assert.match((await ask("How long can I stay there?")).outcome!.text, /13 minutes at Cedar Hall.*9:31 AM/)
  const d = await ask("When should I leave there?")
  assert.match(d.outcome!.text, /by 9:31 AM/)
  assert.match((await ask("Remind me when to leave.")).outcome!.text, /Name the meeting.*haven’t set one/)
  assert.deepEqual(cal, original)
  assert.equal(provider.calls, 0)
  assert.equal(world.board.creates, 0)
  assert.equal(store.rows("effect").length + store.rows("run", { status: "waiting" }).length, 0)
  assert.doesNotMatch(JSON.stringify(store.rows("history")), /Cedar Hall|9:31 AM/)
})
test("opening later, broken hours and early closing constrain the uninterrupted visit. A stop can be changed without changing meetings", async (t) => {
  const { ask, watch, clock } = setup(t)
  const r = await ask("How long can I stay at Courtyard Press before my Design review?")
  assert.match(r.outcome!.text, /up to 19 minutes at Courtyard Press.*opens at 9:15 AM.*by 9:34 AM/)
  const hours = watch.venues!,
    standard = hours.read
  const now = clock.now()
  hours.read = async (s) =>
    (await standard(s)).map((row) => {
      const d = row as { label: string }
      if (d.label !== "Cedar Hall") return d
      return {
        ...d,
        periods: [
          { open: now - 5 * minute, close: now + 15 * minute },
          { open: now + 24 * minute, close: now + 35 * minute },
        ],
      }
    })
  const c = await ask("Could I fit in a 15-minute stop at Cedar Hall before it?")
  assert.match(c.outcome!.text, /too long.*up to 11 minutes.*9:24 AM.*by 9:35 AM/)
  const shorter = await ask("What about five minutes instead?")
  assert.match(shorter.outcome!.text, /5 minutes at Cedar Hall.*9:17 AM.*by 9:15 AM/)
  assert.doesNotMatch(shorter.outcome!.text, /9:24|9:35/)
})
test("a stop checks privacy and the calendar, hours and onward route before requesting the current position", async (t) => {
  const { ask, watch, cal, event } = setup(t)
  let fixes = 0,
    hours = 0
  const route = watch.travel!,
    location = route.estimate,
    venues = watch.venues!,
    standard = venues.read
  route.estimate = async (...args) => {
    fixes++
    return location(...args)
  }
  venues.read = async (s) => {
    hours++
    return standard(s)
  }
  for (const opts of [{ audience: "shared" as const }, { source: "glasses" as const, consent: false }]) {
    const result = await ask(stop, opts)
    assert.doesNotMatch(result.outcome!.text, /Design|Cedar/)
  }
  assert.equal(hours, 0)
  const hold = cal.find((e) => e.id === "tentative")!
  hold.confirmed = true
  assert.match((await ask(stop)).outcome!.text, /confirmed calendar block/)
  hold.confirmed = false
  event.kind = "flight"
  assert.match((await ask(stop)).outcome!.text, /airport/)
  event.kind = undefined
  assert.equal(hours, 0)
  assert.match((await ask(stop.replace("ten minutes", "25 seconds"))).outcome!.text, /whole minutes/)
  assert.match((await ask(stop.replace("Cedar Hall", "Paper Lantern Books"))).outcome!.text, /isn’t open/)
  assert.match((await ask(stop.replace("Cedar Hall", "Unknown Hall"))).outcome!.text, /opening hours/)
  route.between = async () => {
    throw Error()
  }
  assert.match((await ask(stop)).outcome!.text, /route from Cedar Hall/)
  assert.equal(fixes, 0)
})
test("a stop rejects a changed branch or meeting and a different device, even with matching titles", async (t) => {
  const { ask, watch, event, cal, clock } = setup(t)
  const a = await ask(stop)
  assert.equal(a.state, "done")
  const other = await ask("How long can I stay there?", { device: "another-room" })
  assert.doesNotMatch(other.outcome!.text, /Cedar|review/)
  assert.equal((await ask(stop)).state, "done")
  const venue = watch.venues!,
    old = venue.read
  venue.read = async (s) => (await old(s)).map((r) => ({ ...(r as object), id: "changed" }))
  assert.equal((await ask("What if I stay for 5 minutes?")).state, "failed")
  venue.read = old
  await ask(stop)
  event.confirmed = false
  cal.push({ ...event, id: "other", confirmed: true })
  assert.match((await ask("What if I leave in 5 minutes?")).outcome!.text, /didn’t find/)
  await ask(stop)
  clock.advance(6 * minute)
  assert.doesNotMatch((await ask("How long can I stay there?")).outcome!.text, /Cedar|review/)
})
test("a movement or hours change while the position is read cannot be reported as a fit", async (t) => {
  const { ask, watch, move } = setup(t)
  const road = watch.travel!,
    get = road.estimate
  road.estimate = async (...args) => {
    move(10 * minute)
    return get(...args)
  }
  assert.match((await ask(stop)).outcome!.text, /calendar, route or hours changed/i)
  road.estimate = async (...args) => {
    const venue = watch.venues!,
      read = venue.read
    venue.read = async (s) => (await read(s)).map((r) => ({ ...(r as object), periods: [] }))
    return get(...args)
  }
  assert.match((await ask(stop)).outcome!.text, /calendar, route or hours changed/i)
})
test("a short outage before a stop answer rechecks only the original meeting and a receipt prevents duplicate delivery", async (t) => {
  const { ask, app, world, clock, move, changed, replies } = setup(t)
  world.transport.drop = 1
  const a = await ask(stop)
  assert.equal(a.state, "delivering")
  move(-15 * minute)
  await changed(1)
  clock.advance(16_000)
  await app.tick()
  await app.tick()
  const sent = replies(a.id)
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /by 9:21 AM.*Design review at 9:30 AM/)
  assert.doesNotMatch(sent[0].text, /9:45/)
  world.transport.disconnect = 1
  const b = await ask(stop)
  assert.equal(b.state, "delivering")
  clock.advance(25_000)
  await app.tick()
  assert.equal(replies(b.id).length, 1)
})
