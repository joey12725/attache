import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ManualClock, minute, hour, instant } from "../src/core/util.ts"
import { ScheduledJobs, type DailyPlan } from "../src/ops/compatibility.ts"
import { fixture } from "../src/fixture/app.ts"
import { parseSite } from "../src/ops/site.ts"
import { exampleSite } from "../src/fixture/site.ts"
const zone = "America/Menominee"
const alarm = { role: "job" as const, id: "bedside", project: "clock", environment: "lab" }
function day(t: TestContext, at: string, daily?: DailyPlan, date = "2026-12-14") {
  const clock = new ManualClock(instant(date, at, zone))
  const root = mkdtempSync(join(tmpdir(), "attache-calendar-")),
    rig = fixture(root, { clock, persist: false })
  const jobs = new ScheduledJobs(rig.install, { bedside: { role: "alarm.playback", target: "home" } }, daily)
  rig.install.jobs.scheduled = jobs
  const morning = rig.install.morning!
  t.after(async () => {
    await rig.app.drain()
    rig.close()
    rmSync(root, { recursive: true, force: true })
  })
  const pulse = async () => {
    rig.install.pulse()
    await Promise.all(rig.install.lanes.active.values())
  }
  return { ...rig, morning, jobs, clock, pulse }
}
test("the local day gets one draft, one refreshed send and a bounded retry solely for a dark TV", async (t) => {
  const { clock, store, world, install, reports, morning, pulse } = day(t, "05:14", { morning: true })
  await pulse()
  assert.equal(store.rows("job-command").length, 0)
  clock.advance(minute)
  await pulse()
  const id = morning.current().id
  assert.ok(store.get("brief-draft", id))
  assert.equal(store.rows("brief").length, 0)
  assert.equal(world.transport.sends, 0)
  const gather = reports.gather
  reports.gather = async (q, s) => {
    const data = await gather(q, s)
    data.entries[0].card = "A new pickup time came in before delivery."
    return data
  }
  reports.tv.offline = true
  clock.advance(45 * minute)
  await pulse()
  assert.ok(morning.status(id).dm)
  assert.ok(morning.status(id).memory)
  assert.ok(!morning.status(id).video)
  assert.match(JSON.stringify(store.get("brief", id)), /new pickup time/)
  const sent = world.transport.sends
  assert.ok(sent > 0)
  assert.equal(store.rows("job-command", { status: "pending" }).length, 1)
  reports.tv.offline = false
  await pulse()
  assert.equal(reports.tv.renders, 0)
  clock.advance(minute)
  await pulse()
  assert.equal(morning.status(id).issues.length, 0)
  assert.ok(morning.status(id).video)
  await pulse()
  assert.equal(world.transport.sends, sent)
  assert.equal(reports.tv.renders, 1)
  assert.equal(store.rows("job-command", { status: "done" }).length, 2)
  assert.equal(install.lanes.active.size, 0)
})
test("a blocked report renderer does not hold the alarm, clock fallback, reminders or speech", async (t) => {
  const { clock, app, jobs, world, install, reports, morning } = day(t, "06:00", { morning: true })
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>()
  const prepare = reports.tv.prepare.bind(reports.tv)
  reports.tv.prepare = async (b, links) => {
    entered.resolve()
    await release.promise
    await prepare(b, links)
  }
  const reminder = await app.receive(world.turn("Remind me in 2 minutes to check the forecast"))
  install.pulse()
  await entered.promise
  try {
    const render = install.lanes.active.get("jobs-morning")!
    assert.ok(render)
    clock.advance(2 * minute)
    const command = { id: "wake", text: "alarm.playback", target: "home" as const, session: jobs.date() }
    const wake = jobs.submit(alarm, command)
    for (let i = 0; i < 2; i++) {
      install.pulse()
      assert.equal(install.lanes.active.get("jobs-morning"), render)
      await Promise.all(
        [...install.lanes.active.entries()].filter(([name]) => name !== "jobs-morning").map(([, p]) => p),
      )
    }
    assert.ok(morning.status(morning.current().id).fallback)
    assert.equal(reports.tv.alarms, 1)
    assert.equal(reports.tv.starts, 0)
    assert.equal(jobs.status(alarm, wake.id).state, "failed")
    assert.equal(app.inbox.get(reminder.id)?.state, "done")
    const fast = await app.receive(
      world.turn("7 * 4", { source: "speaker", venue: "bedroom", room: "Bedroom", audience: "shared" }),
    )
    assert.equal(fast.state, "done")
    assert.equal(world.transport.messages(fast.id)[0].text, "28")
  } finally {
    release.resolve()
    await Promise.all(install.lanes.active.values())
  }
  assert.equal(reports.tv.renders, 1)
  assert.ok(morning.status(morning.current().id).fallback)
  assert.equal(reports.tv.starts, 0)
})
test("an early one-off moves preparation and delivery into the correct local day without firing the clock", async (t) => {
  const date = "2027-03-14"
  const { pulse, clock, store, morning, reports } = day(
    t,
    "04:10",
    { morning: true, wake: async () => instant(date, "05:30", zone) },
    date,
  )
  await pulse()
  assert.equal(store.rows("brief-draft").length, 1)
  clock.advance(45 * minute)
  await pulse()
  assert.ok(morning.status(morning.current().id).dm)
  assert.ok(morning.status(morning.current().id).video)
  assert.equal(reports.tv.alarms + reports.tv.starts, 0)
  clock.advance(2 * hour)
  await pulse()
  assert.equal(store.rows("brief").length, 1)
  assert.equal(reports.tv.renders, 1)
})
test("late recovery does not send yesterday's show or a previous goodnight decision, and duplicate schedule owners are rejected", async (t) => {
  const base = exampleSite()
  assert.throws(
    () =>
      parseSite({
        ...base,
        roles: { old: { role: "morning.draft", target: "dm" } },
        clients: [...base.clients, { id: "old", role: "job", environment: "lab", project: "reports" }],
        daily: { morning: true },
      }),
    /conflict/,
  )
  const { pulse, install, world, jobs, store } = day(t, "23:57", { morning: false, goodnight: "21:00" })
  assert.throws(
    () =>
      new ScheduledJobs(
        install,
        { old: { role: "attention.goodnight", target: "dm" } },
        { morning: false, goodnight: "21:00" },
      ),
    /conflict/,
  )
  await pulse()
  assert.equal(store.rows("job-command").length, 0)
  assert.equal(world.transport.sends, 0)
  assert.throws(() =>
    jobs.submit(alarm, { id: "old", text: "alarm.playback", session: "2026-12-13", target: "home" }),
  )
})

test("a recurring coverage defect opens one Plane repair and requires delivery and both archives before recovery", async (t) => {
  const { ReportRepairs } = await import("../src/reports/repair.ts")
  const { app, world, store, morning, reports, clock, memory } = day(t, "06:00")
  const original = reports.gather,
    repairs = new ReportRepairs(app)
  let dark = true
  reports.gather = async (q, s) => {
    const f = await original(q, s)
    if (dark) f.feeds.find((f) => f.id === "wave")!.state = "unavailable"
    return f
  }
  reports.repair = repairs.open
  reports.recovered = repairs.close
  for (let i = 0; i < 3; i++) {
    const current = await morning.run()
    assert.equal(current.report.sections["loose-ends"], "degraded")
    await app.tick()
    assert.equal(world.board.creates, i ? 1 : 0)
    clock.advance(24 * hour)
  }
  const ref = store.get<string>("section-repair", "loose-ends")!
  assert.ok(ref)
  assert.equal(app.inbox.get(ref)!.state, "waiting")
  assert.equal(world.board.items()[0].projection.assignee, "assistant")
  assert.equal(world.transport.messages(ref).length, 0)
  dark = false
  memory.offline = true
  const { report, status } = await morning.run()
  assert.equal(report.sections["loose-ends"], "present")
  assert.ok(status.issues.includes("repair"))
  assert.ok(status.dm && !status.memory)
  assert.equal(world.board.items()[0].projection.state, "waiting")
  assert.equal(store.get("section-repair", "loose-ends"), ref)
  const sends = world.transport.sends
  memory.offline = false
  await morning.run()
  await app.tick()
  assert.equal(store.get("section-repair", "loose-ends"), undefined)
  assert.equal(world.board.items()[0].projection.state, "done")
  assert.ok(world.board.items()[0].projection.receipt)
  assert.equal(world.board.creates, 1)
  assert.equal(world.transport.sends, sends)
})
test("a damaged archive and missing JSON can be regenerated from the same edition without repeating the send or changing its links", async (t) => {
  const { readFileSync, writeFileSync } = await import("node:fs")
  const { world, morning, reports } = day(t, "06:00")
  const a = await morning.run()
  const paths = morning.paths(a.report.date),
    before = { md: readFileSync(paths.markdown, "utf8"), json: readFileSync(paths.artifact, "utf8") }
  const sent = world.transport.sends
  writeFileSync(paths.markdown, "")
  rmSync(paths.artifact)
  const b = await morning.run()
  assert.equal(b.status.dm, a.status.dm)
  assert.equal(readFileSync(paths.markdown, "utf8"), before.md)
  assert.equal(readFileSync(paths.artifact, "utf8"), before.json)
  assert.equal(world.transport.sends, sent)
  assert.equal(reports.tv.renders, 1)
})
test("scheduled audio editor can only choose approved copy, escalates once and never sends source records or receives tools", async (t) => {
  const { editor } = await import("../src/reports/editor.ts")
  const { Deterministic } = await import("../src/providers/openai.ts")
  const { app, store, reports, morning } = day(t, "06:00")
  const gather = reports.gather
  reports.gather = async (q, s) => {
    const a = await gather(q, s)
    a.entries[0].spoken = "Pickup moved to noon."
    return a
  }
  const attempts: string[] = []
  const provider = new Deterministic((req) => {
    attempts.push(req.model)
    assert.equal(req.route.sensitive, true)
    assert.equal(req.tools.length, 0)
    assert.ok(!req.route.priority)
    assert.doesNotMatch(JSON.stringify(req.messages), /relationship-|actionRef|authorHandle|https?:/)
    const reply =
      attempts.length === 1
        ? [{ n: 1, use: "invented", text: "Unrelated addition" }]
        : [{ n: 1, use: "spoken" }]
    return [{ type: "text", value: JSON.stringify(reply) }, { type: "stop" }]
  })
  reports.writers = [editor(app.settings, store, provider), editor(app.settings, store, provider, true)]
  const { report } = await morning.run()
  assert.deepEqual(attempts, [app.settings.models.luna, app.settings.models.sol])
  assert.equal(report.writer, "alternate")
  assert.equal(report.items[0].spoken, "Pickup moved to noon.")
  assert.doesNotMatch(JSON.stringify(report), /Unrelated addition/)
})

test("a stale same-day alarm delivery after reboot cannot start the player or ring the clock", async (t) => {
  const { jobs, morning, reports, clock } = day(t, "06:00")
  await morning.run()
  const wake = jobs.submit(alarm, { id: "one", text: "alarm.playback", session: jobs.date(), target: "home" })
  clock.advance(2 * minute)
  await jobs.poll("alarm", true)
  assert.equal(jobs.status(alarm, wake.id).state, "failed")
  assert.equal(reports.tv.starts + reports.tv.alarms, 0)
})

test("a complete collection outage stays explicit, while a broken story retains its healthy neighbors", async (t) => {
  const { morning, reports, clock } = day(t, "06:00")
  const gather = reports.gather
  reports.gather = async () => {
    throw Error("offline")
  }
  const { report } = await morning.run()
  assert.ok(report.skipped.includes("Collection unavailable"))
  for (const [name, value] of Object.entries(report.sections))
    assert.equal(value, name === "skipped" ? "present" : "degraded", name)
  assert.deepEqual(report.watermarks, {})
  clock.advance(24 * hour)
  reports.gather = gather
  const q = await gather(
    { from: clock.now() - 24 * hour, date: morning.current().date, through: clock.now(), windows: {} },
    new AbortController().signal,
  )
  const first = q.entries.find((e) => e.section === "news")!
  const bad = first.links![0]
  reports.checkLink = async (url) => url !== bad
  const next = (await morning.run()).report
  assert.ok(next.dispositions.some((x) => x.ref === first.ref && x.reason === "link unavailable"))
  assert.ok(next.items.some((x) => x.section === "news"))
  assert.ok(!next.items.some((x) => x.links.includes(bad)))
  assert.equal(next.sections.news, "degraded")
  assert.equal(next.watermarks[first.source], undefined)
})
