import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import type { Run } from "../src/core/types.ts"
import { tmpdir } from "node:os"
import { fixture } from "../src/fixture/app.ts"
import { ManualClock, hour, minute, iso } from "../src/core/util.ts"
import { revisionOf } from "../src/core/inbox.ts"
import { amendTiming, durationMs } from "../src/core/spoken-time.ts"
import { parseWake, type Wake } from "../src/core/time-request.ts"
import type { Input } from "../src/core/types.ts"

const zone = "America/Menominee"
function lab(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "attache-times-")),
    clock = new ManualClock()
  let f = fixture(root, { clock, auto: false })
  const restart = async () => {
    await f.app.drain()
    f.close()
    f = fixture(root, { clock, auto: false })
    return f
  }
  t.after(async () => {
    await f.app.drain()
    f.close()
    rmSync(root, { recursive: true, force: true })
  })
  const send = (text: string, options?: Partial<Input>) => f.app.receive(f.world.turn(text, options))
  return { f, clock, send, restart }
}
test("spoken intervals, clock readings, shorthand and end-position times select the intended local instant", () => {
  const now = Date.parse("2026-12-11T15:00:00Z")
  for (const [phrase, ms] of [
    ["Set a timer for 10 mins", 10 * minute],
    ["Would you set a ten-minute timer?", 10 * minute],
    ["Set a timer for an hour and a half please.", 90 * minute],
    ["Please set a 75 sec timer", 75000],
    ["Timer for a quarter of an hour", 15 * minute],
    ["Remind me to rest my eyes in half an hour", 30 * minute],
    ["Remind me in 1 hour and twenty-five minutes to go", 85 * minute],
    ["Wake me up in 20 minutes", 20 * minute],
    ["Remind me to put 4 stamps on 2 envelopes at noon", 3 * hour],
    ["Remind me to bring the key at 2:15 p.m.", 315 * minute],
    ["Remind me at seven forty-five tonight to leave", 645 * minute],
    ["Wake me up at six thirty AM", 1290 * minute],
    ["Set my alarm Saturday at eight oh five", 1385 * minute],
    ["Wake me Friday at 9:30 AM", 30 * minute],
  ] as const)
    assert.equal(parseWake(phrase, now, zone)?.at, now + ms, phrase)
  assert.equal(durationMs("1h 20m 15s"), 80 * minute + 15000)
  assert.equal(parseWake("Wake me in 4 minutes", now + 1, zone)!.at, now + 4 * minute + 1000)
  for (const input of [
    "Someone told me to set a timer for 4 minutes",
    "> Wake me up at 4 am",
    "Remind me if I forget",
    "Cancel the timer",
    "Please explain how to set a timer",
    "Tomorrow at six thirty",
    "Set a timer for half an hour and email everyone",
  ]) {
    assert.equal(parseWake(input, now, zone), undefined)
  }
  for (const input of [
    "Set a timer for 2 minutes and 3 hours",
    "Set a 0-second timer",
    "Remind me at 27:10 to leave",
    "Remind me at 6:74 pm to go",
    "Wake me at 23 pm",
    "Set a timer for 367 days",
  ])
    assert.throws(() => parseWake(input, now, zone))
})
test("corrections replace the time expression alone, even with days, quantities and another duration in the task", () => {
  assert.equal(
    amendTiming("Remind me at 6 pm to bring 2 boxes.", "7:15"),
    "Remind me at 7:15 pm to bring 2 boxes.",
  )
  assert.equal(
    amendTiming("Remind me at 6 pm to check the oven in 25 minutes.", "19:00"),
    "Remind me at 19:00 to check the oven in 25 minutes.",
  )
  assert.equal(
    amendTiming("Remind me to make a 10 minute call in an hour.", "25 minutes instead"),
    "Remind me to make a 10 minute call in 25 minutes.",
  )
  assert.equal(amendTiming("Wake me at 6 am.", "seven thirty"), "Wake me at seven thirty am.")
  assert.equal(
    amendTiming("Remind me today at 2 pm to book Friday.", "tomorrow"),
    "Remind me tomorrow at 2 pm to book Friday.",
  )
  const near = Date.parse("2026-03-08T06:12Z")
  assert.equal(iso(parseWake("Wake me tomorrow at two thirty", near, zone)!.at), "2026-03-08T08:30:00.000Z")
  assert.equal(
    iso(parseWake("Remind me to leave tomorrow at two thirty", near, zone)!.at),
    "2026-03-09T07:30:00.000Z",
  )
})
test("malformed restatements cannot silently clear the prior wake. Corrected reminders fire once even after a restart", async (t) => {
  const { send, clock, restart, f } = lab(t)
  const first = await send("Remind me to pack 2 cables in ten minutes.")
  assert.equal(first.state, "waiting")
  for (const phrase of [
    "Actually, remind me at 26:00 to pack 3 cables",
    "Actually, remind me in 0 minutes to pack the cables",
  ]) {
    const invalid = await send(phrase)
    assert.notEqual(first.id, invalid.id)
    assert.equal(invalid.state, "failed")
    assert.match(invalid.outcome!.text, /left the existing schedule/)
    assert.equal(f.store.rows("wake").length, 1)
    assert.equal(f.app.inbox.get(first.id)!.revision, 1)
  }
  clock.advance(minute)
  const revised = await send("Actually, fifteen minutes")
  assert.equal(first.id, revised.id)
  assert.equal(revised.revision, 2)
  assert.equal(f.store.get<Wake>("wake", revisionOf(revised))!.at, clock.now() + 15 * minute)
  const lab2 = await restart()
  clock.advance(10 * minute)
  await lab2.install.poll(true)
  const delivered = () => lab2.world.transport.messages(first.id).filter((l) => l.kind === "answer")
  assert.equal(delivered().length, 0)
  clock.advance(5 * minute)
  await lab2.install.poll()
  await lab2.install.poll()
  assert.equal(delivered().length, 1)
  assert.match(delivered()[0].text, /pack 2 cables/)
})
test("a timer inquiry and cancellation keep separate timers, reminders and a running worker isolated", async (t) => {
  const { send, clock, f } = lab(t)
  const work = await send("Build a page for Sunday")
  const t1 = await send("Set a five-minute timer")
  const t2 = await send("Set a timer for half an hour")
  const r = await send("Remind me to take the bread out in ten minutes")
  clock.advance(90_000)
  assert.match(
    (await send("How much time is left on my timer?")).outcome!.text,
    /3 minutes 30 seconds left\.\n28 minutes 30 seconds left\./,
  )
  assert.match(
    (await send("List my reminders.")).outcome!.text,
    /8 minutes 30 seconds left · take the bread out/,
  )
  assert.match((await send("Cancel my timer.")).outcome!.text, /2 matching timers/)
  assert.equal(f.store.rows("wake").length, 3)
  assert.equal((await send("Cancel my five-minute timer.")).outcome!.text, "Timer cancelled.")
  assert.equal(f.app.inbox.get(t1.id)?.state, "cancelled")
  assert.equal(f.app.inbox.get(t2.id)?.state, "waiting")
  assert.equal(f.app.inbox.get(r.id)?.state, "waiting")
  assert.equal(f.app.inbox.get(work.id)?.state, "waiting")
  assert.equal((await send("Stop the timer.")).state, "done")
  assert.equal((await send("Cancel my reminder")).state, "done")
  assert.equal(f.store.rows("wake").length, 0)
  clock.advance(hour)
  await f.install.poll()
  for (const id of [t1.id, t2.id, r.id])
    assert.ok(!f.world.transport.messages(id).some((m) => m.kind === "answer"))
})
test("a quoted confirmation targets its own revision. No room, session or unrelated message can take over the cancellation", async (t) => {
  const { send, f } = lab(t)
  const input = f.world.turn("Set a timer for 15 minutes")
  const first = await f.app.receive(input)
  const reply = { venue: input.venue, thread: input.thread, message: input.message, revision: first.revision }
  const second = await send("Set a timer for 15 minutes")
  for (const scope of [
    { room: "Bedroom" },
    { device: "other" },
    { thread: "elsewhere" },
    { audience: "shared" as const },
    { reply: { ...reply, message: "unknown" } },
    { reply: { ...reply, revision: 3 } },
  ]) {
    assert.equal((await send("Cancel the timer", scope)).state, "failed")
  }
  assert.equal(f.store.rows("wake").length, 2)
  assert.equal((await send("Cancel the timer", { reply })).state, "done")
  assert.equal(f.app.inbox.get(first.id)!.state, "cancelled")
  assert.equal(f.app.inbox.get(second.id)!.state, "waiting")
  await send("/reset")
  assert.equal((await send("Cancel the timer")).state, "failed")
  assert.equal(f.app.inbox.get(second.id)!.state, "waiting")
})

test("a disconnected countdown is recomputed after restart from the same timers only", async (t) => {
  const { send, f, clock, restart } = lab(t)
  await send("Set a five-minute timer")
  f.world.transport.drop = 1
  const query = await send("How much time is left on my timer?")
  assert.equal(query.state, "delivering")
  assert.match(query.outcome!.text, /5 minutes left/)
  clock.advance(30_000)
  const g = await restart()
  await send("Set a ten-minute timer")
  await g.install.poll()
  assert.deepEqual(
    g.world.transport.messages(query.id).map((m) => m.text),
    ["4 minutes 30 seconds left."],
  )
  assert.equal(g.app.inbox.get(query.id)?.state, "done")
})
test("only absent delivery may be refreshed. A lost receipt is read back without a second reply", async (t) => {
  const { send, f, clock } = lab(t)
  await send("Remind me in 20 minutes to check the oven")
  f.world.transport.unavailable = true
  const before = await send("List my reminders.")
  assert.equal(before.state, "delivering")
  clock.advance(30_000)
  f.world.transport.unavailable = false
  await f.install.poll()
  assert.equal(f.world.transport.messages(before.id).length, 1)
  assert.equal(f.app.inbox.get(before.id)?.state, "done")
  f.world.transport.drop = 1
  const cancelled = await send("List my reminders.")
  await send("Cancel my reminder.")
  clock.advance(30_000)
  await f.install.poll()
  assert.deepEqual(
    f.world.transport.messages(cancelled.id).map((m) => m.text),
    ["I no longer see that reminder running here."],
  )
})

test("day and time can be changed together without changing dates or amounts inside the task", async (t) => {
  const { send, f } = lab(t)
  const first = await send("Remind me to order 4 seats for Friday at 6 pm.")
  const tomorrow = await send("Tomorrow*")
  assert.equal(tomorrow.id, first.id)
  assert.equal(f.store.get<Wake>("wake", revisionOf(tomorrow))!.text, "order 4 seats for Friday")
  const later = await send("Actually Sunday at eight thirty")
  const wake = f.store.get<Wake>("wake", revisionOf(later))!
  assert.equal(later.id, first.id)
  assert.equal(wake.text, "order 4 seats for Friday")
  assert.equal(iso(wake.at), "2026-12-14T02:30:00.000Z")
  const am = await send("Move it to Sunday morning at seven")
  const final = f.store.get<Wake>("wake", revisionOf(am))!
  assert.equal(am.id, first.id)
  assert.equal(final.text, "order 4 seats for Friday")
  assert.equal(iso(final.at), "2026-12-13T13:00:00.000Z")
  const invalid = await send("Actually Monday morning at four pm")
  assert.equal(invalid.state, "failed")
  assert.deepEqual(f.store.get<Wake>("wake", revisionOf(am)), final)
  assert.equal(f.store.rows("wake").length, 1)
})
test("the morning after a late night follows the wake cycle only for alarms", () => {
  const now = Date.parse("2026-12-12T06:42:00Z")
  assert.equal(
    iso(parseWake("Set my alarm for tomorrow morning at eight thirty", now, zone)!.at),
    "2026-12-12T14:30:00.000Z",
  )
  assert.equal(
    iso(parseWake("Remind me tomorrow morning at eight thirty to check my bag", now, zone)!.at),
    "2026-12-13T14:30:00.000Z",
  )
  assert.equal(
    iso(parseWake("Remind me to bring 2 mugs on Sunday afternoon at two", now, zone)!.at),
    "2026-12-13T20:00:00.000Z",
  )
  assert.throws(() => parseWake("Wake me tomorrow evening at 8 am", now, zone))
})

test("mixed event, list, travel and time reminders show the actual target and stop exactly one across restart", async (t) => {
  const { send, f, restart, clock } = lab(t)
  const travel = await send("Remind me when to leave for my Design review")
  const timed = await send("Remind me in 25 minutes to call back")
  const supplies = await send("Check my grocery list 15 minutes before my Design review")
  const arrival = await send("Remind me to bring things in when I get home")
  const build = await send("Make a page for Saturday")
  const timer = await send("Set a 1 minute timer")
  const r = await send("What reminders do I have?")
  assert.equal(r.outcome?.private, true)
  assert.match(r.outcome!.text, /1\. Planned in 18 minutes · Remind me when to leave/)
  assert.match(r.outcome!.text, /2\. 25 minutes left · call back/)
  assert.match(r.outcome!.text, /3\. Planned in 30 minutes · Check my grocery/)
  assert.match(r.outcome!.text, /4\. Watching · Remind me to bring things in when I get home/)
  assert.doesNotMatch(r.outcome!.text, /Saturday|timer|1 minute left|grocery list.*limes/)
  assert.equal(f.store.rows("wake").length, 2)
  const g = await restart()
  assert.equal((await send("Cancel the third reminder")).state, "done")
  assert.equal(g.app.inbox.get(supplies.id)?.state, "cancelled")
  for (const item of [timer, build, travel, timed, arrival])
    assert.equal(g.app.inbox.get(item.id)?.state, "waiting")
  assert.match((await send("Cancel my reminder.")).outcome!.text, /3 matching reminders/)
  assert.match((await send("Cancel my departure reminder")).outcome!.text, /calendar entry is unchanged/)
  assert.equal(g.app.inbox.get(travel.id)?.state, "cancelled")
  const listed = await send("Show my reminders.")
  assert.doesNotMatch(listed.outcome!.text, /Design review/)
  assert.equal((await send("Cancel reminder number two")).state, "done")
  assert.equal(g.app.inbox.get(arrival.id)?.state, "cancelled")
  const rule = revisionOf(arrival)
  assert.equal(g.store.get("event-watch", rule), undefined)
  assert.equal(g.store.get<{ enabled: boolean }>("rule", rule)?.enabled, false)
  assert.equal(g.app.inbox.get(timed.id)?.state, "waiting")
  clock.advance(35 * minute)
  await g.app.tick()
  const answers = (id: string) => g.world.transport.messages(id).filter((m) => m.kind === "answer")
  for (const item of [travel, supplies, arrival]) assert.equal(answers(item.id).length, 0)
  assert.equal(answers(timed.id).length, 1)
})
test("a printed number binds the delivered reminder, even when a different item expires first", async (t) => {
  const { send, f, clock } = lab(t)
  await send("Remind me to check lunch in a minute")
  const first = await send("Let me know when I get home")
  const second = await send("Remind me when the print is done")
  const view = await send("List my reminders")
  assert.match(view.outcome!.text, /2\. Watching .*when I get home/)
  clock.advance(2 * minute)
  await f.app.tick()
  assert.equal((await send("Cancel reminder 2")).state, "done")
  assert.equal(f.app.inbox.get(first.id)?.state, "cancelled")
  assert.equal(f.app.inbox.get(second.id)?.state, "waiting")
})
test("a numbered cancellation needs the same scope, visible position and fresh delivery", async (t) => {
  for (const why of [
    "no-delivery",
    "out-of-range",
    "intervening",
    "expired",
    "device",
    "room",
    "edited",
    "shared",
    "attachment",
  ]) {
    const { send, f, clock } = lab(t)
    const x = await send("Remind me to leave in 28 minutes")
    const y = await send("Let me know when I get home")
    if (why === "no-delivery") f.world.transport.drop = 1
    const view = await send("List my reminders")
    if (why === "intervening") await send("How many quarts in a gallon?")
    if (why === "expired") clock.advance(5 * minute)
    if (why === "edited") {
      const r = f.app.inbox.get(view.id)!
      r.revision++
      f.app.inbox.save(r)
    }
    const extra: Partial<Input> =
      why === "device"
        ? { device: "different" }
        : why === "room"
          ? { room: "Bedroom" }
          : why === "shared"
            ? { audience: "shared" }
            : why === "attachment"
              ? { attachmentCount: 1 }
              : {}
    await send(why === "out-of-range" ? "Cancel reminder eight" : "Cancel the first reminder", extra)
    for (const item of [x, y]) assert.equal(f.app.inbox.get(item.id)?.state, "waiting", why)
  }
})
test("library and listing alerts are named, separately cancellable, and never undo a submitted request", async (t) => {
  const { send, f } = lab(t)
  await send("Request the audiobook Tin Birds by L. Lee")
  const library = await send("Tell me when it's ready")
  const outing = await send("Let me know if there's a free event today I can make.")
  const events = await send("Show my reminders.")
  assert.match(events.outcome!.text, /Watching · When Tin Birds by L\. Lee/)
  assert.match(events.outcome!.text, /free event today/)
  assert.match((await send("Cancel my library reminder")).outcome!.text, /library request is unchanged/)
  assert.equal(f.app.inbox.get(library.id)?.state, "cancelled")
  assert.equal(f.world.db.rows("library").length, 1)
  assert.equal(f.app.inbox.get(outing.id)?.state, "waiting")
  await send("Cancel my outing reminder")
  assert.equal(f.app.inbox.get(outing.id)?.state, "cancelled")
  assert.equal(f.store.get("outing-wait", revisionOf(outing)), undefined)
})
test("a lost list delivery refreshes the departure estimate without gaining other waiting work", async (t) => {
  const { send, f, clock } = lab(t)
  const departure = await send("Remind me when to leave for my Design review")
  f.world.transport.drop = 1
  const view = await send("List my reminders")
  assert.match(view.outcome!.text, /18 minutes/)
  const event = f.cal.find((e) => e.id === "next")!
  event.start += 12 * minute
  event.end += 12 * minute
  clock.advance(minute)
  await f.app.wake(departure.id)
  await send("Remind me in half an hour to check the oven")
  await f.install.poll()
  const seen = f.world.transport.messages(view.id)
  assert.equal(seen.length, 1)
  assert.match(seen[0].text, /29 minutes/)
  assert.doesNotMatch(seen[0].text, /oven|18 minutes/)
})

test("process loss after stopping a reminder cannot retarget its cancellation or lose its receipt", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "stopped-wake-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
 import {fixture} from "./src/fixture/app.ts"
 import {ManualClock} from "./src/core/util.ts"
 const f=fixture(process.argv[1],{clock:new ManualClock(),auto:false})
 await f.app.receive(f.world.turn("Let me know when I get home"))
 const finish=f.app.finish.bind(f.app)
 f.app.finish=async(fence,outcome)=>{
   if(f.app.inbox.get(fence.request)?.payload?.stoppedNotice)process.kill(process.pid,"SIGKILL")
   return finish(fence,outcome)
 }
 await f.app.receive(f.world.turn("Cancel my reminder"))
 `,
      root,
    ],
    { encoding: "utf8", timeout: 25000 },
  )
  assert.equal(result.signal, "SIGKILL", result.stderr)
  const clock = new ManualClock()
  clock.advance(15000)
  const f = fixture(root, { clock, auto: false })
  t.after(() => f.close())
  const before = f.store.rows<Run>("run", { status: "running" })
  assert.equal(before.length, 1)
  assert.equal(f.store.rows("event-watch").length, 0)
  const second = await f.app.receive(f.world.turn("Remind me in thirty minutes to call"))
  await f.install.poll(true)
  await f.install.poll(true)
  assert.equal(f.app.inbox.get(second.id)?.state, "waiting")
  assert.equal(f.app.inbox.get(before[0].id)?.state, "done")
  assert.deepEqual(
    f.world.transport
      .messages(before[0].id)
      .filter((m) => m.kind === "answer")
      .map((m) => m.text),
    ["Reminder cancelled."],
  )
})
