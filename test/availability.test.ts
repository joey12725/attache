import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { ManualClock, hour, minute, day, instant, iso } from "../src/core/util.ts"
import { fixture } from "../src/fixture/app.ts"
import { Composio } from "../src/adapters/communication.ts"
import { Http } from "../src/adapters/http.ts"
import type { Input } from "../src/core/types.ts"
import { availabilityRequest, gaps } from "../src/surfaces/availability.ts"
import { calendarDigest } from "../src/discovery/versions.ts"

const zone = "America/Menominee"
function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "attache-availability-")),
    clock = new ManualClock()
  const lab = fixture(dir, { persist: false, clock })
  t.after(() => {
    lab.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const send = (input: string, extra: Partial<Input> = {}) => lab.app.receive(lab.world.turn(input, extra))
  const ask = async (input: string, extra: Partial<Input> = {}) => (await send(input, extra)).outcome!.text
  const port = lab.install.wiring.lookup!
  let calls = 0
  const requests: Array<{ from: number; to: number }> = []
  port.calendar = async (_, range) => {
    calls++
    if (range) requests.push(range)
    return { events: lab.cal, complete: true, checked: clock.now() }
  }
  return { ...lab, clock, port, requests, send, ask, count: () => calls }
}

test("exact instants and ranges include holds, distinguish another copy and use the first available minute after a meeting", async (t) => {
  const { ask, cal, provider, store, clock } = setup(t)
  assert.match(await ask("Am I free at 9:05 am?"), /Tentative hold · Penciled in/)
  assert.match(await ask("Do I have the next 45 minutes free?"), /Penciled in/)
  assert.match(await ask("Am I busy today from 9 to 10 am?"), /Tentative hold[\s\S]*1 more overlapping/)
  assert.match(await ask("Am I free for the next 5 minutes?"), /clear.*9:00 AM.*9:05 AM/)
  assert.match(await ask("Am I available at 10 am today?"), /clear.*10:00 AM.*3:30 PM.*5 hr 30 min/)
  cal[2].instance = "one-trip"
  cal.push({ ...cal[2], account: "copied", id: "other" })
  const flight = await ask("Am I free from 3 to 4 pm today?")
  assert.match(flight, /Busy · Flight/)
  assert.doesNotMatch(flight, /more/)
  cal.push({ ...cal[0], start: clock.now() + minute * 4 + 500, end: clock.now() + minute * 12 })
  assert.match(await ask("Am I free now?"), /4 min/)
  assert.equal(provider.calls, 0)
  assert.equal(store.rows("grant").length, 0)
})
test("one private clarification preserves its date and the next date preserves the selected hour. Unrelated work, device and time detach", async (t) => {
  const { ask, count, cal, clock, provider } = setup(t)
  assert.equal(await ask("Am I free at 6 tomorrow?"), "6 AM or 6 PM?")
  assert.equal(count(), 0)
  assert.match(await ask("PM"), /Sat.*Dec 12.*6:00 PM/)
  assert.match(await ask("What about Sunday?"), /Sun.*Dec 13.*6:00 PM/)
  assert.match(await ask("And at noon?"), /Sun.*Dec 13.*12:00 PM/)
  assert.equal(provider.calls, 0)
  cal.length = 0
  for (const cause of ["interruption", "time", "device", "thread"]) {
    await ask("Am I free at 6?")
    if (cause === "interruption") await ask("How many hours are in two days?")
    if (cause === "time") clock.advance(6 * minute)
    const n = count()
    const result = await ask(
      "PM",
      cause === "device" ? { device: "elsewhere" } : cause === "thread" ? { thread: "other" } : {},
    )
    assert.equal(count(), n, cause)
    assert.doesNotMatch(result, /calendar is clear/)
  }
})
test("gaps join overlapping reservations across accounts, exclude informative dates and stop at the requested end", async (t) => {
  const { cal, clock, ask } = setup(t)
  const start = clock.now()
  const allDay = {
    ...cal[1],
    id: "marker",
    title: "Holiday",
    transparent: true,
    allDay: true,
    start: start - 9 * hour,
    end: start + 15 * hour,
  }
  const copy = { ...cal[1], id: "long", title: "Review", start: start + 50 * minute, end: start + 2 * hour }
  cal.push(allDay, copy)
  assert.deepEqual(gaps({ from: start, to: start + 3 * hour }, cal), [
    { from: start, to: start + 5 * minute },
    { from: start + 2 * hour, to: start + 3 * hour },
  ])
  const openings = await ask("When am I free this morning?")
  assert.match(openings, /Calendar openings.*9:00 AM.*12:00 PM[\s\S]*9:05 AM.*5 min[\s\S]*11:00 AM.*1 hr/)
  assert.doesNotMatch(openings, /Flight|Holiday|Review/)
  assert.match(await ask("What about tomorrow?"), /clear.*Sat.*8:00 AM.*12:00 PM/)
  assert.match(await ask("Am I free tonight?"), /Flight/)
  assert.match(await ask("Am I available tonight at 6?"), /clear.*6:00 PM/)
  assert.match(await ask("Am I free at 11 am?"), /clear.*11:00 AM/)
  assert.match(await ask("What's on my calendar today?"), /Holiday \(shows as free\)/)
})
test("a version change after a dropped message forces a new read. Missing, stale, malformed or future evidence cannot prove an opening", async (t) => {
  const { cal, clock, app, world, port, send } = setup(t)
  world.transport.drop = 1
  const lost = await send("Am I free from 4 to 6 pm tomorrow?")
  assert.equal(lost.state, "delivering")
  cal.push({
    ...cal[1],
    id: "new",
    title: "Packaging",
    start: clock.now() + day + 7 * hour,
    end: clock.now() + day + 8 * hour,
  })
  clock.advance(17_000)
  await app.tick()
  await app.tick()
  const answers = world.transport.messages(lost.id).filter((x) => x.kind === "answer")
  assert.equal(answers.length, 1)
  assert.match(answers[0].text, /Packaging/)
  assert.doesNotMatch(answers[0].text, /clear/)
  for (const kind of ["missing", "late", "malformed", "future"]) {
    port.calendar = async () => ({
      checked: clock.now() + (kind === "late" ? -hour : kind === "future" ? 1 : 0),
      complete: kind !== "missing",
      events: kind === "malformed" ? [{ ...cal[1], end: cal[1].start }] : [],
    })
    const r = await send("Am I free at noon tomorrow?")
    assert.equal(r.state, "failed")
    assert.doesNotMatch(r.outcome!.text, /clear/)
  }
})
test("only the intended owner sees a private conflict and only an unambiguous local clock can establish availability", async (t) => {
  const { send, world, clock, count } = setup(t)
  const r = await send("Am I free from 9 to 11 am?", {
    audience: "shared",
    venue: "lounge",
    source: "speaker",
    room: "lounge",
  })
  const letters = world.transport.messages(r.id)
  assert.ok(letters.some((m) => m.origin.audience === "owner" && m.text.includes("Penciled in")))
  assert.equal(
    letters.some((m) => m.origin.audience === "shared" && /Penciled|Design review/.test(m.text)),
    false,
  )
  for (const [date, time] of [
    ["2027-03-13", "2:30 am"],
    ["2027-11-06", "1:30 am"],
  ]) {
    clock.value = instant(date, "12:00", zone)
    const n = count()
    assert.equal((await send("Am I free tomorrow at " + time + "?")).state, "failed")
    assert.equal(count(), n)
  }
  for (const text of [
    "Check whether the garage is free tonight",
    "If I’m free invite Kim tonight",
    "Ask if I’m free now",
    "When am I free tomorrow and book a room?",
    "Remind me when I’m free",
    "Am I free near 8 pm?",
    "Am I free from 6 pm to 7 pm or Tuesday?",
  ])
    assert.equal(availabilityRequest(text, clock.now(), zone), undefined, text)
})
test("a transparent Google entry stays in the agenda and out of availability, planner and duplicate checks. Unknown values make the account partial", async (t) => {
  const { port, clock, ask, cal, install } = setup(t)
  let status = "transparent"
  const marker = cal[1]
  const client = new Composio(
    new Http("https://calendar.invalid", undefined, async (_, init) => {
      const body = JSON.parse(String(init.body))
      const mine = body.connected_account_id === "first"
      return Response.json({
        successful: true,
        data: {
          items: mine
            ? [
                {
                  id: "marker",
                  summary: "Virtual office",
                  transparency: status,
                  status: "confirmed",
                  start: { dateTime: iso(marker.start) },
                  end: { dateTime: iso(marker.end) },
                },
              ]
            : [],
        },
      })
    }),
    {
      identity: "fake",
      version: "one",
      mail: {},
      calendars: [
        { account: "first", name: "first", role: "owner", calendar: "primary", zone },
        { account: "second", name: "second", role: "owner", calendar: "primary", zone },
        { account: "three", name: "assistant", role: "assistant", calendar: "mine", zone },
      ],
    },
    clock,
  )
  port.calendar = (signal, range) =>
    client.calendar(range?.from ?? clock.now(), range?.to ?? clock.now() + day, signal)
  install.plans.binding!.read = (start, end, s) => client.calendar(start, end, s)
  const data = await port.calendar(AbortSignal.timeout(1000))
  assert.ok(data.events[0].transparent)
  assert.notEqual(calendarDigest(data.events), calendarDigest([{ ...data.events[0], transparent: false }]))
  assert.match(await ask("Am I free at 9:45 am?"), /clear/)
  assert.match(await ask("What's on my agenda today?"), /Virtual office \(shows as free\)/)
  assert.match(await ask("Plan a run today morning for 60 minutes"), /9:15 AM/)
  status = "opaque"
  assert.doesNotMatch(await ask("Plan a run today morning for 60 minutes"), /9:15 AM/)
  assert.match(await ask("Am I free at 9:45 am?"), /Virtual office/)
  status = "unknown"
  assert.match(await ask("Am I free at 9:45 am?"), /couldn’t verify/)
})
