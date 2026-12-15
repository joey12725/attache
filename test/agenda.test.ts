import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setImmediate } from "node:timers/promises"
import { ManualClock, day, hour, instant, minute } from "../src/core/util.ts"
import { fixture } from "../src/fixture/app.ts"
import type { Input } from "../src/core/types.ts"
import { calendarQuestion } from "../src/surfaces/agenda.ts"
import { Composio } from "../src/adapters/communication.ts"
import { Http } from "../src/adapters/http.ts"
import { calendarDigest } from "../src/discovery/versions.ts"

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "attache-agenda-"))
  const clock = new ManualClock(),
    s = fixture(dir, { clock, persist: false })
  const send = (text: string, extra: Partial<Input> = {}) => s.app.receive(s.world.turn(text, extra))
  const ask = async (text: string, extra: Partial<Input> = {}) => (await send(text, extra)).outcome!.text
  const port = s.install.wiring.lookup!,
    calendar = port.calendar
  let count = 0
  port.calendar = async (signal) => {
    count++
    return calendar(signal)
  }
  t.after(() => {
    s.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { ...s, clock, send, ask, port, calls: () => count }
}
test("the first reply resolves the detail requested and does not take over other work", async (t) => {
  const { ask, provider, calls, world } = setup(t)
  assert.equal(await ask("Hey Attaché, how long is my next meeting?"), "15 min.")
  assert.equal(await ask("How long until my next meeting?"), "In 45 min.")
  assert.match(await ask("What time does my next meeting wrap up?"), /10:00 AM CST/)
  assert.match(await ask("Where is my next appointment?"), /Riverside Studio/)
  assert.match(
    await ask("When and where is my next appointment?"),
    /Design review.*9:45 AM CST\nRiverside Studio/,
  )
  assert.match(await ask("What time is my next flight?"), /Friday.*3:30 PM CST/)
  assert.match(await ask("When does my flight get in?"), /5:30 PM CST/)
  assert.equal(await ask("How long is my next flight?"), "2 hr.")
  assert.match(await ask("When is my next meeting tomorrow?"), /don’t see a confirmed meeting.*Dec 12/)
  assert.ok(calls() > 0)
  assert.equal(provider.calls, 0)
  assert.equal(world.home.writes, 0)
  for (const text of [
    "Write a text about my next meeting",
    "If I booked a flight, when would it land?",
    "When is my next meeting and email Pat",
    "What’s on my calendar today? Cancel it.",
    "Move my next appointment to Sunday",
    "Read me my budget today",
    "When is my flight or is it an open ticket?",
    "Say “What’s on my calendar?”",
    "Remind me to prep for my next meeting",
  ]) {
    assert.equal(calendarQuestion(text), undefined, text)
  }
})
test("a numbered agenda keeps holds separate, shows collisions, and binds the original event across reordering", async (t) => {
  const { ask, send, cal, clock, provider, store } = setup(t)
  cal.push({
    ...cal[1],
    title: "Press check",
    id: "press",
    start: clock.now() + 50 * minute,
    end: clock.now() + 70 * minute,
    place: "Courtyard Press",
  })
  const view = await ask("What’s on my calendar today?")
  assert.match(
    view,
    /Fri, Dec 11.*\n1\. .*Penciled in \(tentative\).*\n2\. .*Design review.*\n3\. .*Press check \(overlaps\).*[\s\S]*Flight to Santa Fe/,
  )
  assert.match(await ask("Where is it?"), /Which calendar entry/)
  cal[1].start += hour
  cal[1].end += hour
  cal[1].place = "Cedar Hall"
  assert.equal(await ask("Where’s the second one?"), "Cedar Hall")
  assert.match(await ask("When does it end?"), /11:00 AM CST/)
  assert.match(await ask("When should I leave for it?"), /Cedar Hall|8 min/)
  await ask("Show me today’s schedule.")
  assert.match(await ask("Tell me more about the third one."), /Design review.*10:45 AM.*\nCedar Hall/)
  assert.equal(await ask("Where is number two?"), "Courtyard Press")
  cal[3].id = "new-id"
  const missing = await send("Where’s the second one?")
  assert.equal(missing.state, "failed")
  assert.match(missing.outcome!.text, /changed or ended/)
  assert.equal(provider.calls, 0)
  assert.equal(store.rows("grant").length, 0)
})
test("day views work across weekday boundaries, accept an ordinary date follow-up and preserve actual corrections", async (t) => {
  const { ask, send, cal, provider } = setup(t)
  const item = { ...cal[1], id: "sat", title: "Print demo", start: cal[1].start + day, end: cal[1].end + day }
  cal.push(item, { ...item, id: "sun", title: "Gallery", start: item.start + day, end: item.end + day })
  const today = await ask("What does my day look like?")
  assert.match(today, /Design review/)
  assert.doesNotMatch(today, /Print demo|Gallery/)
  const tomorrow = await ask("What about tomorrow?")
  assert.match(tomorrow, /Print demo/)
  assert.doesNotMatch(tomorrow, /Design review|Gallery/)
  assert.equal(await ask("How long is it?"), "15 min.")
  const weekend = await ask("What’s on my agenda this weekend?")
  assert.match(weekend, /Sat, Dec 12.*Sun, Dec 13[\s\S]*Print demo[\s\S]*Gallery/)
  assert.doesNotMatch(weekend, /Design review|Santa Fe/)
  assert.match(await ask("What meetings do I have this afternoon?"), /don’t see any remaining meetings/)
  const source = await send("What’s on my calendar today?")
  const changed = await send("Actually tomorrow.")
  assert.equal(changed.id, source.id)
  assert.equal(changed.revision, 2)
  assert.match(changed.outcome!.text, /Print demo/)
  assert.doesNotMatch(changed.outcome!.text, /Santa Fe/)
  assert.equal(provider.calls, 0)
})
test("two simultaneous starts stay separate. Repeated provider occurrences fold only with matching evidence", async (t) => {
  const { cal, ask } = setup(t)
  cal[1].instance = "uid"
  cal.push({ ...cal[1], id: "copy", account: "owner" })
  assert.equal((await ask("What's on my calendar today?")).split("Design review").length, 2)
  cal.push({ ...cal[1], id: "other", instance: "other-uid", title: "Vendor call", place: "Studio" })
  const answer = await ask("What’s my next meeting?")
  assert.match(answer, /same time[\s\S]*Design review[\s\S]*Vendor call/)
  assert.match(await ask("Where is it?"), /Which calendar entry/)
  assert.equal(await ask("Where is number two?"), "Studio")
  cal[3].place = "Other location"
  assert.equal((await ask("What's on my calendar today?")).split("Design review").length, 3)
})

test("three Composio calendars preserve destination time, actual duration, day rollovers and the identity of a copied occurrence", async (t) => {
  const { clock, port, ask, cal, calls } = setup(t)
  const zone = "America/Los_Angeles"
  const open = { dateTime: "2026-12-11T20:30:00-08:00", timeZone: zone }
  const close = { dateTime: "2026-12-12T04:00:00-05:00", timeZone: "America/New_York" }
  const response = {
    summary: "Flight to New York",
    iCalUID: "trip-copy",
    start: open,
    end: close,
    status: "confirmed",
  }
  const requests: string[] = []
  const api = new Http("https://calendar.invalid", undefined, async (url, init) => {
    const body = JSON.parse(String(init.body))
    assert.ok(url.pathname.endsWith("GOOGLECALENDAR_EVENTS_LIST"))
    const who = body.connected_account_id
    requests.push(who)
    return Response.json({
      successful: true,
      data: { items: who === "service" ? [] : [{ ...response, id: "flight-" + who }] },
    })
  })
  const provider = new Composio(
    api,
    {
      identity: "fake",
      version: "pinned",
      mail: {},
      calendars: [
        { role: "owner", name: "one", account: "first", calendar: "primary", zone },
        { role: "owner", name: "two", account: "second", calendar: "primary", zone },
        { role: "assistant", name: "assistant", account: "service", calendar: "private-assistant", zone },
      ],
    },
    clock,
  )
  const read = await provider.calendar(clock.now(), clock.now() + 7 * day, AbortSignal.timeout(1000))
  assert.equal(read.complete, true)
  assert.deepEqual(requests.sort(), ["first", "second", "service"])
  assert.equal(read.events.length, 2)
  assert.ok(read.events[0].instance)
  assert.equal(read.events[0].instance, read.events[1].instance)
  assert.notEqual(
    calendarDigest(read.events),
    calendarDigest(read.events.map((item) => ({ ...item, endZone: undefined }))),
  )
  cal.splice(0, cal.length, ...read.events)
  assert.match(await ask("When is my Friday flight?"), /Friday.*8:30 PM PST/)
  await setImmediate()
  assert.match(await ask("When do we land?"), /Saturday.*4:00 AM EST/)
  assert.equal(await ask("How long is it?"), "4 hr 30 min.")
  assert.equal(calls(), 1)
  delete port.version
  assert.match(await ask("When does my flight land?"), /Saturday.*4:00 AM EST/)
  assert.match(await ask("Tell me about my next flight."), /Friday.*8:30 PM PST.*Saturday.*4:00 AM EST/)
  clock.value = instant("2026-12-12", "02:00", "America/New_York")
  assert.match(await ask("When do we land?"), /Saturday.*4:00 AM EST/)
})
test("an explicit flight question cannot borrow the end of a meeting, and start time is useful after a location-only reply", async (t) => {
  const { ask, app, calls, store } = setup(t)
  app.settings.memory.maxPreparations = 1
  assert.equal(await ask("Where’s my next meeting?"), "Riverside Studio")
  await setImmediate()
  assert.match(await ask("When does it start?"), /Design review.*9:45/)
  assert.equal(calls(), 1)
  assert.match(await ask("When do we land?"), /5:30 PM CST/)
  assert.equal(calls(), 2)
  assert.equal(
    store.rows<{ name: string }>("metric").filter((r) => r.data.name === "forecast-used").length,
    1,
  )
})
test("shared voices get only a short nonprivate time. A full agenda goes to the owner DM and no numbered context enters a new device", async (t) => {
  const { send, world, app, ask, calls } = setup(t)
  const voice: Partial<Input> = {
    source: "speaker",
    device: "kitchen",
    audience: "shared",
    room: "kitchen",
    consent: true,
  }
  const next = await send("When's the next thing on my calendar?", voice)
  const here = world.transport.messages(next.id)
  assert.equal(here.length, 1)
  assert.match(here[0].text, /9:45/)
  assert.doesNotMatch(here[0].text, /Design|Studio|Fe/)
  const view = await send("What does today look like?", voice)
  const delivered = world.transport.messages(view.id)
  const privateMessage = delivered.find((m) => m.origin.surface === "discord")!
  assert.equal(privateMessage.origin.venue, app.settings.privateVenue)
  assert.equal(privateMessage.origin.audience, "owner")
  assert.match(privateMessage.text, /Design review/)
  assert.doesNotMatch(
    delivered
      .filter((m) => m.origin.surface === "speaker")
      .map((m) => m.text)
      .join("\n"),
    /Design|Riverside|Fe|9:45/,
  )
  await ask("What’s on my calendar today?", { device: "phone" })
  const old = calls()
  assert.doesNotMatch(await ask("Where is the second one?", { device: "tablet" }), /Riverside/)
  assert.equal(calls(), old)
})
test("a day ending in a spring gap or fall fold includes every all-day hold once and skips wrong dates", async (t) => {
  for (const [date, after] of [
    ["2027-03-14", "2027-03-15"],
    ["2027-11-07", "2027-11-08"],
  ]) {
    const { clock, cal, ask } = setup(t)
    const zone = "America/Menominee"
    const start = instant(date, "00:00", zone),
      end = instant(after, "00:00", zone)
    clock.value = start + minute
    cal.splice(
      0,
      cal.length,
      { ...cal[1], start, end, title: "Day pass", allDay: true },
      { ...cal[1], id: "late", start: end - 30 * minute, end: end + hour, title: "Overnight" },
      { ...cal[1], id: "tom", start: end, end: end + hour, title: "Tomorrow only" },
    )
    const agenda = await ask("Read me my schedule today.")
    assert.match(agenda, /All day · Day pass[\s\S]*11:30 PM.*Overnight/)
    assert.doesNotMatch(agenda, /Tomorrow only/)
    assert.equal(await ask("How long is the first one?"), "1 day.")
    assert.match(await ask("What about tomorrow?"), /Overnight[\s\S]*Tomorrow only/)
  }
})
test("a changed appointment while sending a day view must be checked before the delivered list changes focus", async (t) => {
  const { cal, app, world, clock, ask, calls } = setup(t)
  world.transport.drop = 1
  const r = await app.receive(world.turn("What’s on my calendar today?"))
  assert.equal(r.state, "delivering")
  cal[1].title = "New meeting"
  cal[1].place = "New place"
  clock.advance(16000)
  await app.tick()
  await app.tick()
  const messages = world.transport.messages(r.id)
  assert.equal(messages.length, 1)
  assert.match(messages[0].text, /New meeting/)
  assert.doesNotMatch(messages[0].text, /Design/)
  assert.equal(await ask("Where’s the second one?"), "New place")
  assert.ok(calls() >= 3)
})

test("a full calendar includes past entries on request, an earlier view stops at the question, and a historical entry stays in its original date", async (t) => {
  const { ask, send, clock, cal, provider, port } = setup(t)
  const now = clock.now()
  const item = {
    ...cal[1],
    id: "huddle",
    place: "Atrium",
    title: "Huddle",
    start: now - hour,
    end: now - 40 * minute,
  }
  const yesterday = {
    ...item,
    id: "library",
    place: "Annex",
    title: "Book pickup",
    start: item.start - day,
    end: item.end - day,
  }
  cal.push(item, yesterday)
  const reads: Array<{ from: number; to: number } | undefined> = []
  port.calendar = async (_, range) => {
    reads.push(range)
    return {
      events: cal.filter((e) => (range ? e.start < range.to && e.end > range.from : e.end > clock.now())),
      complete: true,
      checked: clock.now(),
    }
  }
  assert.doesNotMatch(await ask("Read me my schedule today."), /Huddle/)
  const whole = await ask("Show me my full day.")
  assert.match(whole, /Scheduled.*Dec 11[\s\S]*Huddle[\s\S]*Design review/)
  assert.doesNotMatch(whole, /Book pickup|Huddle \(in progress\)/)
  const earlier = await ask("What was on my calendar earlier today?")
  assert.match(earlier, /Huddle/)
  assert.doesNotMatch(earlier, /Design review|Book pickup/)
  assert.equal(reads.at(-1)?.to, now)
  const before = await ask("What about yesterday?")
  assert.match(before, /Scheduled.*Dec 10[\s\S]*Book pickup/)
  assert.doesNotMatch(before, /Huddle|Design review|in progress/)
  assert.equal(await ask("Where was the first one?"), "Annex")
  assert.equal(await ask("How long was it?"), "20 min.")
  assert.match(await ask("When did it end?"), /Thursday.*8:20 AM/)
  const grouped = reads.slice(-4)
  assert.ok(
    grouped.every(
      (r) =>
        r &&
        r.from === instant("2026-12-10", "00:00", "America/Menominee") &&
        r.to === instant("2026-12-11", "00:00", "America/Menominee"),
    ),
  )
  yesterday.start += day
  yesterday.end += day
  assert.equal((await send("Where was it?")).state, "failed")
  assert.match(await ask("What meetings did I have this morning?"), /Huddle/)
  assert.equal(provider.calls, 0)
  for (const s of [
    "What did I do yesterday?",
    "What did we decide at yesterday's meeting?",
    "Am I free after work today?",
    "Post yesterday's calendar",
    "What was on my calendar yesterday and ask Mark",
  ]) {
    assert.equal(calendarQuestion(s), undefined, s)
  }
})
test("Composio receives the requested local day on all three accounts, including both DST transitions. A missing account fails the day.", async (t) => {
  const { port, clock, send } = setup(t)
  const zone = "America/Menominee"
  const queries: Array<{ timeMin: string; timeMax: string }> = []
  let broken = false
  const api = new Http("https://calendar.invalid", undefined, async (_, init) => {
    const body = JSON.parse(String(init.body))
    queries.push(body.arguments)
    const who = body.connected_account_id
    if (broken && who === "first") return new Response(null, { status: 503 })
    const done = Date.parse(body.arguments.timeMax)
    const entry = {
      id: "one",
      summary: "Late show",
      start: { dateTime: new Date(done - minute * 45).toISOString(), timeZone: zone },
      end: { dateTime: new Date(done).toISOString(), timeZone: zone },
      status: "confirmed",
    }
    return Response.json({ successful: true, data: { items: who === "service" ? [entry] : [] } })
  })
  const client = new Composio(
    api,
    {
      identity: "fake",
      version: "pinned",
      mail: {},
      calendars: [
        { role: "owner", name: "one", account: "first", calendar: "primary", zone },
        { role: "owner", name: "two", account: "second", calendar: "primary", zone },
        { role: "assistant", name: "assistant", account: "service", calendar: "private-assistant", zone },
      ],
    },
    clock,
  )
  port.calendar = async (signal, range) => client.calendar(range!.from, range!.to, signal)
  for (const [before, after, expected] of [
    ["2027-03-14", "2027-03-15", 23],
    ["2027-11-07", "2027-11-08", 25],
  ] as const) {
    const start = instant(before, "00:00", zone),
      end = instant(after, "00:00", zone)
    clock.value = end + hour
    const r = await send("What was on my calendar yesterday?")
    assert.match(r.outcome!.text, /11:15 PM.*Late show/)
    const last = queries.splice(0)
    assert.equal(last.length, 3)
    for (const q of last) {
      assert.equal(Date.parse(q.timeMin), start)
      assert.equal(Date.parse(q.timeMax), end)
      assert.equal((end - start) / hour, expected)
    }
  }
  broken = true
  assert.equal((await send("Read me yesterday’s agenda")).state, "failed")
})
test("an overnight delivery retry keeps yesterday relative to the original utterance", async (t) => {
  const { app, cal, clock, send, world } = setup(t)
  const start = instant("2026-12-09", "19:00", "America/Menominee")
  clock.value = instant("2026-12-10", "23:59", "America/Menominee")
  cal.push(
    { ...cal[1], id: "a", title: "First play", start, end: start + hour },
    { ...cal[1], id: "b", title: "Second play", start: start + day, end: start + day + hour },
  )
  world.transport.drop = 1
  const old = await send("Read me yesterday’s calendar.")
  assert.equal(old.state, "delivering")
  clock.advance(2 * minute)
  await app.tick(true)
  await app.tick(true)
  const answer = world.transport.messages(old.id).filter((x) => x.kind === "answer")
  assert.equal(answer.length, 1)
  assert.match(answer[0].text, /Dec 9[\s\S]*First play/)
  assert.doesNotMatch(answer[0].text, /Second play/)
})
