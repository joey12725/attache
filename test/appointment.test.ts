import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { ManualClock, minute, hour, instant, day } from "../src/core/util.ts"
import type { Input } from "../src/core/types.ts"
import { fixture } from "../src/fixture/app.ts"
import { beginAppointment, completeAppointment } from "../src/work/appointment.ts"
import { planTime } from "../src/work/plan-time.ts"
import type { CalendarItem } from "../src/surfaces/lookups.ts"

const zone = "America/Menominee"
function setup(t: TestContext, at?: number) {
  const root = mkdtempSync(join(tmpdir(), "attache-appointment-")),
    clock = new ManualClock(at)
  let lab = fixture(root, { clock, persist: true })
  t.after(() => {
    lab.close()
    rmSync(root, { recursive: true, force: true })
  })
  const restart = () => {
    lab.close()
    lab = fixture(root, { clock, persist: true })
    return lab
  }
  const added = () => lab.world.db.rows<CalendarItem>("private-calendar").map((x) => x.data)
  const send = (text: string, extra: Partial<Input> = {}) => lab.app.receive(lab.world.turn(text, extra))
  const ask = async (text: string, extra: Partial<Input> = {}) =>
    (await send(text, extra)).outcome?.text ?? ""
  return { lab, clock, restart, send, ask, added }
}

test("the requested day survives midnight, a missing meridiem and a restart. The whole conversation owns one editable appointment", async (t) => {
  const { lab, clock, send, ask, restart, added } = setup(t, instant("2026-12-11", "23:59", zone))
  const q = await send("Can you schedule game night tomorrow at 7?")
  assert.match(q.outcome!.text, /7 AM or 7 PM for game night on Sat, Dec 12/)
  assert.equal(lab.store.rows("grant").length, 0)
  clock.advance(2 * minute)
  const current = restart()
  const answer = await send("PM")
  assert.equal(answer.id, q.id)
  assert.match(answer.outcome!.text, /How long.*game night on Sat, Dec 12 at 7 pm/)
  assert.equal(current.store.rows("grant").length, 0)
  assert.deepEqual(added(), [])
  const scheduled = await send("an hour and a half")
  assert.equal(scheduled.id, q.id)
  assert.equal(scheduled.revision, 3)
  assert.ok(scheduled.proof)
  assert.match(scheduled.outcome!.text, /Added.*game night.*Sat, Dec 12.*7:00 PM.*8:30 PM/)
  assert.equal(added().length, 1)
  const original = added()[0]
  const changed = await send("Move it to 8 pm")
  assert.equal(changed.id, q.id)
  assert.equal(changed.revision, 4)
  assert.equal(added()[0].id, original.id)
  assert.equal(added()[0].start, original.start + hour)
  assert.equal(added()[0].end, original.end + hour)
  assert.equal(added().length, 1)
  assert.match(await ask("How long is it?"), /1 hr 30 min/)
  assert.equal(current.provider.calls, 0)
})
test("a plan can start with a title and day, a duration, a time without date or a spoken range", async (t) => {
  const { send, ask, lab, added } = setup(t)
  assert.match(await ask("Schedule coffee Saturday"), /What time.*coffee.*Sat, Dec 12.*how long/)
  assert.match(await ask("at eleven am for half an hour"), /Added.*11:00 AM.*11:30 AM/)
  assert.match(
    await ask("Put practice on my calendar for Sunday for 45 minutes"),
    /What time.*practice.*Sun, Dec 13.*start\?$/,
  )
  assert.match(await ask("7 pm"), /Added.*7:00 PM.*7:45 PM/)
  assert.match(await ask("Schedule brunch at noon for 1 hour"), /Which day.*brunch/)
  assert.match(await ask("Monday"), /Added.*Mon, Dec 14.*12:00 PM.*1:00 PM/)
  assert.match(await ask("Schedule climbing on Tuesday from 6 to 8"), /6 to 8 AM or 6 to 8 PM/)
  assert.match(await ask("PM"), /Added.*6:00 PM.*8:00 PM/)
  assert.match(await ask("Schedule walkthrough Wednesday at 1:30 pm"), /How long/)
  assert.match(await ask("until 3 pm"), /Added.*1:30 PM.*3:00 PM/)
  const voice = { source: "glasses" as const, venue: "headset", device: "one", consent: true }
  const first = await send("Schedule rehearsal Thursday at seven", voice)
  assert.match(first.outcome!.text, /7 AM or 7 PM/)
  assert.match(await ask("PM for forty-five minutes", voice), /Added.*7:00 PM.*7:45 PM/)
  assert.equal(added().length, 6)
  assert.equal(lab.provider.calls, 0)
})
test("short answers cannot cross devices, stale replies, other rooms or another topic. A current direct reply can complete its own subject", async (t) => {
  const { send, ask, added } = setup(t)
  const phone = { device: "phone", room: "patio" },
    other = { device: "tablet", room: "patio" }
  const first = await send("Schedule a walk Saturday at 2 pm", phone)
  const reply = {
    venue: first.origin.venue,
    thread: first.origin.thread,
    message: first.origin.message,
    revision: 1,
  }
  await ask("30 minutes", other)
  await ask("30 minutes", { ...other, reply })
  await ask("30 minutes", { ...phone, reply, room: "garage" })
  await ask("30 minutes", phone)
  await ask("30 minutes", { ...phone, reply, audience: "shared" })
  await ask("30 minutes", { ...phone, reply, thread: "different" })
  assert.equal(added().length, 0)
  const finished = await send("30 minutes", { ...phone, reply })
  assert.equal(finished.id, first.id)
  assert.match(finished.outcome!.text, /2:00 PM.*2:30 PM/)
  await ask("45 minutes", { ...phone, reply })
  assert.equal(added().length, 1)
  assert.equal(added()[0].end - added()[0].start, 30 * minute)
})
test("an unfinished plan can be corrected, cancelled and retried. Expiry and dropped questions never authorize an event", async (t) => {
  const { lab, ask, send, added, clock } = setup(t)
  const ask1 = await send("Schedule a walk Saturday at 5 pm")
  const corrected = await send("Actually Sunday")
  assert.equal(ask1.id, corrected.id)
  assert.match(corrected.outcome!.text, /Sun, Dec 13/)
  const reply = { ...corrected.origin, message: corrected.origin.message }
  assert.match(await ask("Never mind"), /dropped the unfinished plan/)
  await ask("30 minutes", { reply: { venue: reply.venue, thread: reply.thread, message: reply.message } })
  assert.deepEqual(added(), [])
  await ask("Schedule a walk Sunday at 6 pm")
  clock.advance(10 * minute + 1)
  await ask("30 minutes")
  assert.deepEqual(added(), [])
  lab.world.transport.drop = 1
  const lost = await send("Schedule a walk Sunday at 6 pm")
  assert.equal(lost.state, "delivering")
  await ask("30 minutes")
  clock.advance(10 * minute + 1)
  await lab.app.tick()
  await lab.app.tick()
  const messages = lab.world.transport.messages(lost.id)
  assert.ok(messages.some((m) => /scheduling question expired/.test(m.text)))
  assert.ok(!messages.some((m) => /How long/.test(m.text)))
  assert.deepEqual(added(), [])
  assert.equal(lab.store.rows("grant").length, 0)
})
test("a calendar conflict or approval expiring during service login prevents dispatch", async (t) => {
  const { lab, ask, clock, added } = setup(t)
  await ask("Schedule a walk Saturday at 6 pm")
  const start = instant("2026-12-12", "18:15", zone)
  lab.cal.push({
    id: "later",
    title: "New meeting",
    account: "today",
    start,
    end: start + hour,
    zone,
    confirmed: true,
  })
  assert.match(await ask("45 minutes"), /overlaps/)
  assert.equal(added().length, 0)
  const write = lab.install.wiring.calendar!.write
  const commit = write.commit
  write.commit = async (...args) => {
    clock.advance(11 * minute)
    await commit(...args)
  }
  await ask("Schedule private reading Sunday at 6 pm")
  const result = await ask("45 minutes")
  assert.doesNotMatch(result, /Added to/)
  assert.equal(added().length, 0)
})
test("no inferred AM, unrequested default duration, DST gap, repeated hour or quoted, negative or conditional plan becomes a write", () => {
  const at = instant("2026-03-07", "11:00", zone)
  const cases = [
    "Schedule game night tomorrow at 7",
    "Schedule morning tomorrow at 2:30 am for an hour",
    "Schedule check-in 2026-11-01 at 1:30 am for an hour",
    "Schedule maybe dinner tomorrow at noon for 1 hr",
    "Can you schedule dinner tomorrow at 2 pm for 1 hour if she answers?",
    "Do not schedule lunch tomorrow at noon for an hour.",
    "She said schedule lunch tomorrow at noon for an hour.",
    "Schedule it tomorrow at noon for 30 minutes.",
    "Schedule the second one tomorrow at noon for 30 minutes.",
    "Schedule lunch yesterday at noon for an hour.",
    "Schedule a chat tonight at 6 am for an hour.",
    "Schedule a chat tonight at 6 for an hour.",
    "Schedule a chat tomorrow at 25:00 for an hour.",
  ]
  for (const text of cases) {
    const draft = beginAppointment(text, at, zone, "primary")
    const plan = planTime(text, at, zone) ?? (draft && completeAppointment(draft, at).plan)
    assert.equal(plan, undefined, text)
  }
  const valid = beginAppointment("Schedule a chat tomorrow at noon for an hour.", at, zone, "primary")!
  const plan = completeAppointment(valid, at).plan!
  assert.equal(plan.start, at + day)
  assert.equal(plan.end - plan.start, hour)
})

test("a correction during login fences the old dispatch and rechecks the replacement. Already submitted events can never be duplicated", async (t) => {
  for (const when of ["before", "after", "cancel"]) {
    const { lab, send, added } = setup(t)
    const write = lab.install.wiring.calendar!.write
    const commit = write.commit
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let count = 0
    write.commit = async (...args) => {
      if (++count > 1) return commit(...args)
      if (when === "after") await commit(...args)
      started.resolve()
      await release.promise
      if (when !== "after") await commit(...args)
    }
    const a = send("Schedule reading tomorrow at 7 pm for 1 hour.")
    await started.promise
    const r = send(when === "cancel" ? "Never mind" : "Actually 45 minutes")
    release.resolve()
    const [, changed] = await Promise.all([a, r])
    assert.equal(changed.revision, 2, when)
    const planned = added()
    if (when === "cancel") {
      assert.equal(planned.length, 0)
      assert.match(changed.outcome!.text, /dropped the unfinished/)
    } else {
      assert.equal(planned.length, 1)
      assert.equal(planned[0].end - planned[0].start, when === "before" ? 45 * minute : hour)
      if (when === "before") assert.match(changed.outcome!.text, /7:45 PM/)
      else assert.match(changed.outcome!.text, /original entry went through/)
    }
    assert.equal(lab.world.transport.messages(changed.id).filter((m) => m.kind === "answer").length, 1)
    assert.equal(lab.store.rows("effect").filter((x) => x.status === "verified").length, planned.length)
  }
})

test("total duration, shortening, extension and relative shifts update the same appointment, with a new overlap check on every edit", async (t) => {
  const { lab, ask, added } = setup(t)
  await ask("Schedule coffee Saturday at 2 pm for 30 minutes")
  const original = added()[0]
  assert.match(await ask("Make it an hour"), /coffee now ends at 3:00 PM/)
  assert.match(await ask("Extend it by 15 minutes"), /ends at 3:15 PM/)
  assert.match(await ask("Move it half an hour earlier"), /1:30 PM.*2:45 PM/)
  assert.match(await ask("Push it back by 20 minutes"), /1:50 PM.*3:05 PM/)
  assert.match(await ask("Shorten it by 10 minutes"), /ends at 2:55 PM/)
  assert.equal(added().length, 1)
  const current = added()[0]
  assert.equal(current.id, original.id)
  assert.equal(current.start, original.start - 10 * minute)
  assert.equal(current.end, current.start + 65 * minute)
  lab.cal.push({
    ...current,
    id: "hold",
    account: "other",
    title: "Tentative",
    confirmed: false,
    start: current.end + 10 * minute,
    end: current.end + hour,
  })
  assert.match(await ask("Extend it by half an hour"), /overlaps/)
  assert.deepEqual(added(), [current])
  await ask("Shorten it by two hours")
  assert.deepEqual(added(), [current])
  await ask("Move it an hour earlier and invite Alex")
  assert.deepEqual(added(), [current])
})
