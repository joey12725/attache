import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { fixture } from "../src/fixture/app.ts"
import { ManualClock, minute, iso, hour } from "../src/core/util.ts"
import { planTime } from "../src/work/plans.ts"
import { Http } from "../src/adapters/http.ts"
import { sampleIdea } from "../src/fixture/idea.ts"
import { Composio } from "../src/adapters/communication.ts"
import type { Grant, Input } from "../src/core/types.ts"

const zone = "America/Menominee",
  request = "Schedule game night tomorrow from 6 to 8 pm."
function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "attache-plans-")),
    clock = new ManualClock()
  const lab = fixture(root, { clock, persist: false })
  t.after(() => {
    lab.close()
    rmSync(root, { recursive: true, force: true })
  })
  const state = {
    wrongPlace: false,
    writes: 0,
    polls: 0,
    busy: false,
    dropped: false,
    missing: false,
    late: false,
    occluded: false,
    readback: "event",
    changeAfter: 0,
  }
  const agenda: object[] = [],
    seen: string[] = []
  const http = new Http("https://calendar.invalid/api/v3", undefined, async (url, opts) => {
    const { connected_account_id: account, arguments: a } = JSON.parse(String(opts.body))
    const reply = (data: unknown) => Response.json({ successful: true, data })
    if (url.pathname.endsWith("GOOGLECALENDAR_CREATE_EVENT")) {
      state.writes++
      assert.equal(account, "assistant")
      assert.equal(a.calendar_id, "designated")
      assert.equal(a.visibility, "private")
      assert.equal(a.send_updates, "none")
      assert.equal(a.create_meeting_room, false)
      assert.equal(a.attendees, undefined)
      assert.equal(a.exclude_organizer, true)
      agenda.push({
        id: "event",
        summary: a.summary,
        location: state.wrongPlace ? "Changed venue" : a.location,
        status: "confirmed",
        start: { dateTime: a.start_datetime },
        end: { dateTime: a.end_datetime },
      })
      if (state.dropped) throw Error("reply lost")
      return reply({ id: state.readback })
    }
    assert.equal(url.pathname.endsWith("GOOGLECALENDAR_EVENTS_LIST"), true)
    if (account === "b" && state.missing) return Response.json({ successful: false, data: {} })
    seen.push(account)
    if (account === "b" && ++state.polls === state.changeAfter) state.busy = true
    if (account === "b" && state.busy)
      return reply({
        items: [
          {
            id: "busy",
            status: "tentative",
            summary: "Other plans",
            start: { dateTime: a.timeMin },
            end: { dateTime: a.timeMax },
          },
        ],
      })
    return reply({ items: account === "assistant" && !state.late && !state.occluded ? agenda : [] })
  })
  const accounts = new Composio(
    http,
    {
      identity: "me",
      version: "fixed",
      mail: {},
      calendars: [
        { name: "a", account: "a", calendar: "primary", zone, role: "owner" },
        { name: "b", account: "b", calendar: "primary", zone, role: "owner" },
        { name: "private", account: "assistant", calendar: "designated", zone, role: "assistant" },
      ],
    },
    clock,
  )
  lab.install.plans.binding = {
    target: "private",
    write: accounts.inferred(lab.store),
    read: accounts.calendar.bind(accounts),
  }
  const say = (text: string, options: Partial<Input> = {}) => lab.app.receive(lab.world.turn(text, options))
  return { ...lab, clock, say, state, agenda, seen, http }
}
test("events use the owner zone, exact range and referenced date. Gaps, repeated times, ambiguous hours and hypotheses stay unwritten", () => {
  const now = Date.parse("2026-03-07T18:15Z")
  assert.equal(
    iso(planTime("Put Lunch tomorrow from noon until 1 pm on my calendar", now, zone)!.start),
    "2026-03-08T17:00:00.000Z",
  )
  const classTime = planTime("Add ceramics to my calendar for Tuesday at 4 pm for 90 minutes", now, zone)!
  assert.equal(iso(classTime.start), "2026-03-10T21:00:00.000Z")
  assert.equal(iso(classTime.end), "2026-03-10T22:30:00.000Z")
  for (const text of [
    "Schedule X tomorrow at 2:30 am for 1 hour",
    "Schedule X 2026-11-01 at 1:30 am for an hour",
    "Schedule X 2026-11-01 at 1:30 am for 60 minutes",
    "Schedule dinner tomorrow from 6 to 8",
    "Schedule dinner tomorrow at 6 pm",
    "Schedule maybe lunch tomorrow 1pm to 3pm",
    "Schedule check-in yesterday from 1 to 2pm",
    "Schedule X tomorrow 10 to 2 pm",
    "The email says schedule dinner tomorrow 6 to 8 pm",
    "Confirmed plan: travel if I get off Saturday from 2 to 8 pm",
  ])
    assert.equal(planTime(text, now, zone), undefined, text)
})
test("a declarative confirmed plan needs private owner evidence, reads all calendars twice and verifies on the designated one", async (t) => {
  const { say, store, state, seen, clock } = setup(t)
  const text = "Confirmed plan: Community hike on 2026-12-20 from 09:30 to 13:15."
  assert.equal((await say(text, { audience: "shared" })).state, "failed")
  assert.equal((await say(text, { source: "glasses", consent: false })).state, "failed")
  assert.equal((await say(text, { at: clock.now() - 31 * minute })).state, "failed")
  state.missing = true
  assert.equal((await say(text)).state, "failed")
  state.missing = false
  assert.equal(state.writes, 0)
  seen.length = 0
  const r = await say(text)
  assert.equal(r.state, "done")
  assert.deepEqual(r.outcome?.evidence, ["event"])
  assert.deepEqual(seen, ["a", "b", "assistant", "a", "b", "assistant", "assistant"])
  assert.equal(store.rows<Grant>("grant")[0].data.basis, "standing")
  assert.equal(state.writes, 1)
  assert.match((await say(text)).outcome!.text, /already on/)
  assert.equal(state.writes, 1)
})
test("a changed conflict at final preflight stops the submitted grant, including tentative holds", async (t) => {
  const { say, state } = setup(t)
  state.changeAfter = 2
  assert.equal((await say(request)).state, "failed")
  assert.equal(state.writes, 0)
  assert.match((await say(request)).outcome!.text, /overlaps/)
})
test("a lost calendar response resumes a read-only check without duplicating the event or exposing details in Plane", async (t) => {
  const { app, world, state, say, clock, store } = setup(t)
  state.dropped = true
  state.late = true
  const input = world.turn(request)
  const r = await app.receive(input)
  assert.equal(r.state, "waiting")
  assert.equal(r.intent, "errand")
  assert.ok(!JSON.stringify(store.rows("plane-sync")).includes("game night"))
  await say(request)
  assert.equal(state.writes, 1)
  state.late = false
  clock.advance(minute)
  await app.tick(true)
  assert.equal(app.inbox.get(r.id)?.state, "done")
  assert.equal((await app.receive(input)).proof, app.inbox.get(r.id)?.proof)
  assert.equal(state.writes, 1)
})
test("a receipt from a different event cannot close the request. A revised request cannot create a second event", async (t) => {
  const { world, state, app } = setup(t)
  state.readback = "another"
  const input = world.turn(request),
    r = await app.receive(input)
  assert.equal(r.state, "waiting")
  const updated = await app.receive({
    ...input,
    revision: 2,
    text: "Schedule game night tomorrow 9 pm to 11 pm",
  })
  assert.equal(updated.state, "failed")
  assert.equal(state.writes, 1)
})

test("three distinct calendar openings lead to one confirmed private interval only after an explicit choice", async (t) => {
  const { say, state, agenda, seen } = setup(t)
  const plan = await say("Plan a hike tomorrow morning for 45 minutes")
  assert.equal(plan.state, "done")
  assert.match(plan.outcome!.text, /hike.*1\. Sat.*2\. Sat.*3\. Sat.*Nothing booked/s)
  assert.deepEqual(new Set(seen), new Set(["a", "b", "assistant"]))
  assert.equal(state.writes, 0)
  const selected = await say("Put the second one on my calendar.")
  assert.equal(selected.state, "done")
  assert.equal(state.writes, 1)
  assert.equal(agenda.length, 1)
  const item = agenda[0] as { summary: string; start: { dateTime: string }; end: { dateTime: string } }
  assert.equal(item.summary, "a hike")
  assert.equal(Date.parse(item.end.dateTime) - Date.parse(item.start.dateTime), 45 * minute)
  const second = plan.outcome!.text.split("\n")[2].replace(/^2\. /, "").split(" – ")[0]
  assert.ok(selected.outcome!.text.includes(second))
  const actual = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(Date.parse(item.start.dateTime))
  assert.equal(actual, second)
  assert.equal((await say("Add option 2 to my calendar.")).state, "failed")
  assert.equal(state.writes, 1)
})
test("no invitation or calendar change on a bare choice. A tentative conflict, new topic, expiry or incomplete source cancels a slot", async (t) => {
  const { say, state, clock, seen } = setup(t)
  const ask = "Find time for a neighborhood walk tomorrow"
  await say(ask)
  await say("The second one")
  assert.equal(state.writes, 0)
  assert.equal((await say("Schedule the second option")).state, "failed")
  await say(ask)
  state.busy = true
  const blocked = await say("Put the first time on my calendar.")
  assert.match(blocked.outcome!.text, /overlaps/)
  const busy = await say(ask)
  assert.match(busy.outcome!.text, /didn’t find/)
  assert.doesNotMatch(busy.outcome!.text, /Other plans/)
  state.busy = false
  await say(ask)
  clock.advance(11 * minute)
  assert.equal((await say("Schedule the first slot")).state, "failed")
  state.missing = true
  assert.equal((await say(ask)).state, "failed")
  state.missing = false
  const before = seen.length
  assert.equal((await say(ask, { audience: "shared" })).state, "failed")
  assert.equal(seen.length, before)
  assert.equal(state.writes, 0)
})
test("weekend openings use the local daylight-saving boundary. Picks are spread across days and never overwrite holds", async () => {
  const { openingRequest, openTimes } = await import("../src/work/openings.ts")
  const now = Date.parse("2026-03-07T12:00Z")
  const result = openingRequest("When could I go for a walk this weekend?", now, zone)!
  assert.equal(iso(result.windows[0].start), "2026-03-07T15:00:00.000Z")
  assert.equal(iso(result.windows[1].start), "2026-03-08T14:00:00.000Z")
  const occupied = { start: result.windows[0].start, end: result.windows[0].start + 3 * 60 * minute }
  const choices = openTimes(result.windows, [occupied], 60, now)
  assert.equal(choices.length, 3)
  assert.equal(
    choices.every((c) => c.start >= occupied.end),
    true,
  )
  assert.equal(
    choices.some((c) => c.start >= result.windows[1].start),
    true,
  )
  assert.equal(openingRequest("Plan a hike before 7 tomorrow", now, zone), undefined)
  assert.equal(openingRequest("Plan a hike tomorrow for 12 hours", now, zone), undefined)
})

test("a private cross-domain suggestion can become one appointment on an explicit request, with no invitations", async (t) => {
  const { install, app, state, say, world, agenda, seen, store } = setup(t)
  sampleIdea(install)
  await install.poll()
  assert.equal(store.rows("radar-offer").length, 1)
  assert.equal(world.transport.messages().length, 0)
  assert.equal(world.board.creates, 0)
  const offer = await say("Any ideas for me?")
  assert.ok(offer.outcome?.offer)
  assert.match(
    offer.outcome!.text,
    /scanner.*45 minutes.*album.*\nScan family photos.*10:15 AM.*11:00 AM.*private calendar/,
  )
  assert.equal(state.writes, 0)
  assert.deepEqual(seen.toSorted(), ["a", "assistant", "b"])
  const approval = world.turn("Put it on my calendar.")
  const applied = await app.receive(approval)
  assert.equal(applied.state, "done")
  assert.match(applied.outcome!.text, /Scan family photos/)
  await app.receive(approval)
  assert.equal(state.writes, 1)
  assert.equal(agenda.length, 1)
  assert.equal(state.polls, 3)
  assert.doesNotMatch(JSON.stringify(agenda), /studio scanner|album|open-studio/)
  sampleIdea(install)
  assert.match((await say("Any ideas?")).outcome!.text, /don’t see/)
})
test("neither silence nor an ambiguous response grants calendar authority, and a changed source invalidates even a direct selection", async (t) => {
  const { install, state, say } = setup(t)
  sampleIdea(install)
  const offer = await say("Any ideas?")
  assert.ok(offer.outcome?.offer)
  await say("Yes.")
  assert.equal(state.writes, 0)
  assert.equal((await say("Put it on my calendar.")).state, "failed")
  assert.equal(state.writes, 0)
})
test("an unavailable source, a competing hold or an expired opportunity cannot be turned into a calendar write", async (t) => {
  for (const reason of [
    "studio withdrawn",
    "unavailable",
    "conflict",
    "expired",
    "owner pause",
    "changed before create",
    "lost receipt",
  ]) {
    const { install, app, state, clock, say, world } = setup(t)
    sampleIdea(install)
    const r = await say("Any useful ideas?")
    assert.ok(r.outcome?.offer)
    const retract = () => install.radar.invalidate("device")
    if (reason === "studio withdrawn") retract()
    if (reason === "unavailable") state.missing = true
    if (reason === "conflict") state.changeAfter = 3
    if (reason === "expired") clock.advance(11 * minute)
    if (reason === "owner pause")
      install.radar.goal({
        id: "photo-session",
        scope: "archive",
        occasion: "open-studio",
        title: "On hold",
        benefit: 1,
        urgency: 1,
        effort: 1,
        attention: 1,
        alternative: 3,
        deadline: clock.now() + hour,
        held: true,
        rev: 2,
        needs: ["scanner"],
        checks: ["calendar:clear"],
      })
    if (reason === "changed before create") {
      const port = install.plans.binding!.write,
        perform = port.commit
      port.commit = async (...args) => {
        retract()
        return perform(...args)
      }
    }
    if (reason === "lost receipt") {
      state.dropped = true
      state.occluded = true
    }
    const command = world.turn("Put that on my calendar.")
    const applied = await app.receive(command)
    if (reason === "lost receipt") {
      assert.equal(applied.state, "waiting")
      state.occluded = false
      retract()
      clock.advance(20 * minute)
      await app.tick()
      assert.equal(app.inbox.get(applied.id)?.state, "done")
      assert.equal(state.writes, 1)
      continue
    }
    assert.equal(state.writes, 0, reason)
    assert.ok(["failed", "waiting"].includes(applied.state), reason)
  }
})
test("only the calendar source can attach a time and missing availability never creates an offer or issues a hold", async (t) => {
  const { install, state, store, say, clock } = setup(t),
    now = clock.now()
  const opening = { subject: "a", scope: "b", occasion: "c", start: now + hour, end: now + 2 * hour }
  const update = {
    cursor: "bad",
    entries: [
      {
        kind: "fact",
        rev: 1,
        observed: now,
        known: now,
        expires: now + hour,
        ref: "bad",
        label: "free time",
        offers: ["time"],
        opening,
      },
    ],
  }
  assert.throws(() => install.radar.update("notes", update))
  assert.throws(() =>
    install.radar.update("calendar", {
      ...update,
      entries: [{ ...update.entries[0], opening: { ...opening, start: now + 3 * hour } }],
    }),
  )
  sampleIdea(install)
  state.missing = true
  assert.match((await say("Any new connections?")).outcome!.text, /don’t see/)
  assert.equal(store.rows("idea-handled").length, 0)
  assert.equal(store.rows("calendar-choice").length, 0)
  state.missing = false
  state.busy = true
  assert.match((await say("Any useful ideas?")).outcome!.text, /don’t see/)
  assert.equal(state.writes, 0)
})

test("calendar readback verifies a chosen venue. A different location is an unresolved write with no second submission", async (t) => {
  for (const moved of [false, true]) {
    const { say, state, agenda, store } = setup(t)
    state.wrongPlace = moved
    const offer = await say("Find something free to do in the next 7 days.")
    assert.match(offer.outcome!.text, /Eastside Listening Room/)
    const r = await say("Put it on my calendar.")
    assert.equal(state.writes, 1)
    assert.equal(agenda.length, 1)
    const place = (agenda[0] as { location: string }).location
    assert.equal(place, moved ? "Changed venue" : "Eastside Listening Room")
    assert.equal(r.state, moved ? "waiting" : "done")
    assert.equal(!!r.proof, !moved)
    assert.equal(store.rows("follow-topic").length, moved ? 0 : 1)
  }
})

test("a listing rescheduled while calendar authentication is pending cannot be added under yesterday’s terms", async (t) => {
  const { http, state, say, store, install } = setup(t)
  const port = install.outings!.port
  const listings = port.listings
  let moved = false,
    checked = false
  port.listings = async (at, signal) => {
    const batch = await listings(at, signal)
    if (moved) {
      checked = true
      for (const row of batch.stories) row.event!.price = "$77"
    }
    return batch
  }
  assert.match(
    (await say("Find something free to do in the next seven days.")).outcome!.text,
    /Acoustic trio/,
  )
  http.auth = async () => {
    if (store.rows("effect", { status: "submitted" }).length && state.polls === 3) moved = true
    return {}
  }
  assert.equal((await say("Put it on my calendar.")).state, "failed")
  assert.ok(moved && checked)
  assert.equal(state.writes, 0)
  assert.equal(store.rows("calendar-slot").length, 0)
  assert.equal(store.rows("calendar-submit").length, 0)
})
