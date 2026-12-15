import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fixture } from "../src/fixture/app.ts"
import { ManualClock, dateAt, hour, instant, minute, zoned } from "../src/core/util.ts"
import type { Input } from "../src/core/types.ts"
import { flexibleBlock, openingRequest } from "../src/work/time-options.ts"
import type { Selected } from "../src/work/openings.ts"
import type { Plan } from "../src/work/plans.ts"

const monday = Date.parse("2026-12-14T15:00:00Z"),
  zone = "America/Menominee"
function setup(t: TestContext, at = monday) {
  const root = mkdtempSync(join(tmpdir(), "attache-windows-")),
    clock = new ManualClock(at)
  let lab = fixture(root, { clock })
  const ask = (text: string, extra: Partial<Input> = {}) => lab.app.receive(lab.world.turn(text, extra))
  const choices = () => lab.store.rows<{ options: Plan[] }>("calendar-choice")[0]?.data.options ?? []
  const restart = () => {
    lab.close()
    lab = fixture(root, { clock })
    return lab
  }
  t.after(() => {
    lab.close()
    rmSync(root, { recursive: true, force: true })
  })
  return { ...lab, clock, ask, choices, restart }
}
test("private duration-first requests keep the deadline, hours, and excluded weekdays across refinements and restart", async (t) => {
  const { ask, choices, restart, app, store } = setup(t)
  const first = await ask("Find me an uninterrupted hour before Friday to finish the shelf.")
  assert.match(first.outcome!.text, /finish the shelf.*60 minutes/)
  assert.equal(choices().length, 3)
  assert.equal(
    choices().every((p) => p.end <= instant("2026-12-18", "00:00", zone)),
    true,
  )
  assert.equal((await ask("Make it 90 minutes")).state, "done")
  assert.equal(app.inbox.get(first.id)?.revision, 1)
  assert.equal((await ask("After three pm")).state, "done")
  assert.equal(
    choices().every((p) => zoned(p.start, zone).hour >= 15),
    true,
  )
  assert.equal(store.rows("effect").length, 0)
  const live = restart()
  assert.match((await ask("Skip Wednesday")).outcome!.text, /90 minutes/)
  assert.equal(
    choices().every((p) => zoned(p.start, zone).dayOfWeek !== 3),
    true,
  )
  const found = await ask("What about Thursday instead?")
  assert.equal(choices().length, 3)
  assert.equal(
    choices().every(
      (p) =>
        zoned(p.start, zone).dayOfWeek === 4 &&
        zoned(p.start, zone).hour >= 15 &&
        p.end - p.start === 90 * minute,
    ),
    true,
  )
  const chosen = choices()[1]
  const block = await ask("Put the second one on my calendar.")
  assert.equal(block.state, "done")
  const selected = block.payload!.calendarSelection as Selected
  assert.equal(flexibleBlock(selected, found, "assistant", zone), true)
  for (const extra of [
    { listing: "festival" },
    { offer: "opening" },
    { dispatch: "goodnight" },
    { report: { n: 1, digest: "item", id: "report" } },
  ])
    assert.equal(!!flexibleBlock({ ...selected, ...extra }, found, "assistant", zone), false)
  const event = live.cal.find((e) => e.id === block.outcome?.evidence?.[0])!
  assert.equal(event.start, chosen.start)
  assert.equal(event.title, "finish the shelf")
  const moved = await ask("Move it half an hour earlier.")
  assert.equal(moved.state, "done")
  assert.equal(moved.outcome?.evidence?.[0], event.id)
  assert.equal(live.cal.find((e) => e.id === event.id)?.start, chosen.start - 30 * minute)
  assert.equal(live.cal.filter((e) => e.account === "assistant").length, 1)
  assert.equal(live.provider.calls, 0)
})
test("next week, rest of the workweek, next seven days and spoken durations follow local dates including DST", () => {
  const active = (text: string, at = monday) => openingRequest(text, at, zone)!
  assert.deepEqual(active("Find an hour for writing this workweek").query.dates, [
    "2026-12-14",
    "2026-12-15",
    "2026-12-16",
    "2026-12-17",
    "2026-12-18",
  ])
  assert.deepEqual(active("Find me 45 minutes to practice next weekend").query.dates, [
    "2026-12-26",
    "2026-12-27",
  ])
  const next = active("Find me an hour and a half for writing next week between 2 and 5 PM")
  assert.equal(next.length, 90)
  assert.equal(next.windows.length, 7)
  assert.equal(next.windows[0].start, instant("2026-12-21", "14:00", zone))
  assert.equal(next.windows.at(-1)?.end, instant("2026-12-27", "17:00", zone))
  assert.equal(active("I need forty-five minutes by Thursday for my slides").query.dates.length, 4)
  assert.equal(active("Find 30 minutes this week").title, "Focus time")
  assert.equal(active("Find 30 minutes next Friday").query.dates[0], "2026-12-25")
  assert.equal(active("Find free time for guitar practice the rest of this week").query.dates.length, 7)
  const spring = active(
    "I need half an hour to stretch during the next seven days",
    Date.parse("2026-03-06T16:00Z"),
  )
  assert.equal(spring.windows.length, 7)
  assert.equal(spring.length, 30)
  assert.equal(spring.windows[2].start - spring.windows[1].start, 23 * hour)
  assert.equal(
    spring.windows.every((w) => zoned(w.start, zone).hour === 9),
    true,
  )
})
test("conflicting or ambiguous dates, conditional titles and impossible clocks do not become an offer", () => {
  for (const text of [
    "Plan a hike tomorrow before 7",
    "Find two hours between 9 and 3 pm this week",
    "Plan a hike today tomorrow",
    "Plan a hike tomorrow if it's dry",
    "Find me five minutes to run this week",
    "Find me 8 hours for a project next week",
    "Find time for a run this week except Wednesday",
    "Find me an hour for a run tomorrow morning after 7pm",
    "Plan my day on 2026-02-31",
    "Find a time to invite everyone over Thursday",
  ])
    assert.equal(openingRequest(text, monday, zone), undefined, text)
  assert.equal(
    openingRequest("Find me 30 minutes on 2026-03-08 after 2:30am", Date.parse("2026-03-05T12:00Z"), zone),
    undefined,
  )
  assert.equal(
    openingRequest("Find me 30 minutes on 2026-11-01 after 1:30am", Date.parse("2026-10-30T12:00Z"), zone),
    undefined,
  )
})
test("a shorter request can rescue an empty search, and rechecks tentative, busy and transparent entries", async (t) => {
  const { ask, choices, cal, store } = setup(t)
  const at = instant("2026-12-15", "14:00", zone)
  cal.push(
    {
      id: "hold",
      title: "Private hold",
      confirmed: false,
      account: "assistant",
      zone,
      start: at,
      end: at + hour,
    },
    {
      id: "show",
      title: "Free event",
      confirmed: true,
      transparent: true,
      account: "other",
      zone,
      start: at + hour,
      end: at + 2 * hour,
    },
  )
  assert.match(
    (await ask("Find me two hours tomorrow between 2 and 4 PM for writing")).outcome!.text,
    /didn’t find/,
  )
  const shorter = await ask("How about half an hour?")
  assert.match(shorter.outcome!.text, /writing.*30 minutes/)
  assert.equal(choices()[0].start, at + hour)
  cal.at(-1)!.transparent = false
  assert.match((await ask("Put the first one on my calendar")).outcome!.text, /overlaps/)
  assert.equal(store.rows("effect").length, 0)
})
test("a calendar block cannot be selected from a different device, stale delivery, or expired topic", async (t) => {
  const { ask, world, clock, store } = setup(t)
  const text = "Find me an hour to practice tomorrow evening"
  await ask(text, { device: "desktop" })
  assert.equal((await ask("Add the second one to my calendar", { device: "phone" })).state, "failed")
  world.transport.drop = 1
  const delayed = await ask(text)
  assert.equal(delayed.state, "delivering")
  assert.equal((await ask("Put the first time on my calendar")).state, "failed")
  await ask(text)
  clock.advance(11 * minute)
  assert.equal((await ask("Put the second one on my calendar")).state, "failed")
  assert.equal(store.rows("effect").length, 0)
})
test("a fresh date refinement needs a current answer and keeps tomorrow fixed through midnight", async (t) => {
  const { ask, clock, choices, world, app } = setup(t, instant("2026-12-14", "23:58", zone))
  const original = world.turn("Find 45 minutes for practice tomorrow morning")
  await app.receive(original)
  clock.advance(3 * minute)
  const update = await ask("Make it an hour")
  assert.match(update.outcome!.text, /practice.*60 minutes/)
  assert.equal(
    choices().every((p) => dateAt(p.start, zone) === "2026-12-15"),
    true,
  )
  await ask("What time is it?")
  await ask("How about the afternoon?", {
    reply: { message: original.message, thread: original.thread, venue: original.venue },
  })
  assert.equal(choices().length, 3)
  assert.equal(
    choices().every((p) => zoned(p.start, zone).hour >= 12 && p.end - p.start === 45 * minute),
    true,
  )
})
test("a private voice selection works in the same room. Shared or unconsented searches don't open calendars", async (t) => {
  const { ask, install, store } = setup(t)
  const voice = { source: "glasses", device: "frames", room: "Studio", consent: true } as const
  const bindings = install.plans.binding!,
    read = bindings.read
  let calls = 0
  bindings.read = async (...args) => {
    calls++
    return read(...args)
  }
  const text = "Find me half an hour tomorrow afternoon for practice"
  assert.equal((await ask(text, { ...voice, consent: false })).state, "failed")
  assert.equal((await ask(text, { ...voice, audience: "shared" })).state, "failed")
  assert.equal(calls, 0)
  const times = await ask(text, voice)
  assert.match(times.outcome!.text, /practice.*1\. Tuesday/)
  assert.equal(calls, 1)
  assert.equal((await ask("Put the first time on my calendar", voice)).state, "done")
  assert.equal(store.rows("effect").length, 1)
})
