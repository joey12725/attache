import { test } from "node:test"
import assert from "node:assert/strict"
import { Store } from "../src/core/store.ts"
import { ManualClock, day, hour, minute } from "../src/core/util.ts"
import { cadence, latest, next, occurrences, parseCron, type Schedule } from "../src/ops/recurrence.ts"
import {
  drift,
  hermesListing,
  JobHost,
  loadManifest,
  manifest,
  type Entry,
  type Manifest,
} from "../src/ops/jobs.ts"
import { paceInterval, planePace, reminder } from "../src/ops/job-handlers.ts"

const Z = "America/Menominee"
const all = (s: Schedule, from: string, to: string) => [
  ...occurrences(s, Z, Date.parse(from), Date.parse(to)),
]
const at = (ms: number) => new Date(ms).toISOString()

test("cron fields: steps, ranges, lists, Sunday as 0 or 7, and either day field matching", () => {
  const c = parseCron("*/15 20-23,0,1 * * *")
  assert.deepEqual(c.minute.values, [0, 15, 30, 45])
  assert.deepEqual(c.hour.values, [0, 1, 20, 21, 22, 23])
  assert.deepEqual(parseCron("0 9 * * 7").dow.values, [0])
  assert.throws(() => parseCron("61 * * * *"))
  assert.throws(() => parseCron("* * *"))
  // The nightly window fires 24 times a local day.
  assert.equal(
    all({ kind: "cron", expr: "*/15 20-23,0,1 * * *" }, "2026-12-14T06:00:00Z", "2026-12-15T06:00:00Z")
      .length,
    24,
  )
  // Day 1 of the month or any Wednesday, as in Vixie cron.
  const either = all({ kind: "cron", expr: "0 9 1 * 3" }, "2026-12-01T00:00:00Z", "2027-01-01T00:00:00Z")
  assert.deepEqual(
    either.map((t) => at(t).slice(0, 10)),
    ["2026-12-01", "2026-12-02", "2026-12-09", "2026-12-16", "2026-12-23", "2026-12-30"],
  )
})

test("local wall times survive DST: a gap time runs once at the shifted instant, a folded time runs once", () => {
  // 2027-03-14 02:30 does not exist in US Central time. It runs at 03:30 CDT, not twice and not skipped.
  const spring = all({ kind: "cron", expr: "30 2 * * *" }, "2027-03-13T00:00:00Z", "2027-03-16T00:00:00Z")
  assert.deepEqual(spring.map(at), [
    "2027-03-13T08:30:00.000Z",
    "2027-03-14T08:30:00.000Z",
    "2027-03-15T07:30:00.000Z",
  ])
  // A gap time that lands on another scheduled time runs once.
  const merged = all({ kind: "cron", expr: "30 2,3 * * *" }, "2027-03-14T06:00:00Z", "2027-03-14T12:00:00Z")
  assert.deepEqual(merged.map(at), ["2027-03-14T08:30:00.000Z"])
  // 2026-11-01 01:30 happens twice. It runs on the earlier one only.
  const fall = all({ kind: "cron", expr: "30 1 * * *" }, "2026-11-01T00:00:00Z", "2026-11-02T00:00:00Z")
  assert.deepEqual(fall.map(at), ["2026-11-01T06:30:00.000Z"])
  // Daily at 06:00 stays 06:00 local across the change.
  const six = all({ kind: "cron", expr: "0 6 * * *" }, "2026-10-31T00:00:00Z", "2026-11-03T00:00:00Z")
  assert.deepEqual(six.map(at), [
    "2026-10-31T11:00:00.000Z",
    "2026-11-01T12:00:00.000Z",
    "2026-11-02T12:00:00.000Z",
  ])
})

test("intervals, one-shots, next and cadence", () => {
  const five: Schedule = { kind: "every", minutes: 5 }
  assert.equal(all(five, "2026-12-14T21:52:00Z", "2026-12-14T22:10:00Z").length, 4)
  const once: Schedule = { kind: "once", at: "2027-04-23T09:00" }
  assert.equal(at(next(once, Z, Date.parse("2026-12-14T00:00:00Z"))!), "2027-04-23T14:00:00.000Z")
  assert.equal(next(once, Z, Date.parse("2027-04-24T00:00:00Z")), undefined)
  assert.equal(cadence({ kind: "cron", expr: "5 9 * * 3" }, Z, Date.parse("2026-12-14T00:00:00Z")), 7 * day)
  // An uneven schedule reports its widest gap, so it is not called late early.
  assert.equal(
    cadence({ kind: "cron", expr: "0 0,2,8 * * *" }, Z, Date.parse("2026-12-14T00:00:00Z")),
    16 * hour,
  )
  const l = latest(
    { kind: "cron", expr: "5 9 * * 3" },
    Z,
    Date.parse("2026-12-01T00:00:00Z"),
    Date.parse("2026-12-14T00:00:00Z"),
  )
  assert.deepEqual({ at: at(l.at!), count: l.count }, { at: "2026-12-09T15:05:00.000Z", count: 2 })
})

// A synthetic weekly reminder, the shape every host test below starts from.
const weekly = {
  id: "hours-reminder",
  title: "Weekly timesheet",
  purpose: "Reminds the owner on Wednesday morning to enter their hours.",
  source: { system: "hermes", id: "000000000001", name: "Enter weekly hours" },
  decision: "keep",
  reason: "A recurring request from the owner.",
  schedule: { kind: "cron", expr: "5 9 * * 3" },
  zone: Z,
  host: "attache",
  runner: "host",
  owner: "assistant",
  enabled: true,
  model: "none",
  budget: { runMinutes: 2, modelCalls: 0 },
  effect: "RIW",
  destination: "discord:general",
  failures: "discord:passive",
  severity: "background",
  catchUp: "once",
  graceMinutes: 120,
  dependencies: [],
  proof: "message id in #general",
  needs: [],
  action: "reminder",
  text: "Quick reminder: enter your hours for the week.",
} as const
const retired = (id: string, n: number, patch: Partial<Entry>) => ({
  ...weekly,
  id,
  title: id,
  source: { system: "hermes", id: "00000000000" + n, name: id },
  action: undefined,
  text: undefined,
  ...patch,
})
// One kept, one killed, one merged and three left as they are.
const synthetic = () =>
  manifest.parse({
    version: 1,
    observed: "2026-12-14",
    jobs: [
      weekly,
      retired("old-digest", 2, { decision: "kill", enabled: false, host: "none", runner: "none" }),
      retired("hours-nudge", 3, {
        decision: "merge",
        into: "hours-reminder",
        enabled: false,
        host: "none",
        runner: "none",
      }),
      ...[4, 5, 6].map((n) =>
        retired("external-" + n, n, { decision: "keep-as-is", host: "server", runner: "external" }),
      ),
    ],
  })

test("the shipped example manifest is valid, kills only disabled jobs and pins no model release", () => {
  for (const m of [loadManifest(), synthetic()]) {
    assert.ok(m.jobs.length > 0)
    for (const j of m.jobs) {
      if (j.decision === "kill") assert.ok(!j.enabled && j.host === "none", j.id)
      if (j.decision === "keep") assert.equal(j.host, "attache", j.id)
      if (j.decision === "merge")
        assert.ok(
          m.jobs.some((x) => x.id === j.into),
          j.id,
        )
      assert.ok(!/\b(?:gpt|gemini)-\d/i.test(JSON.stringify(j)), j.id)
    }
  }
})

test("the manifest rejects a dangling merge, an enabled kill, a hosted job without a handler name and astra", () => {
  const base = synthetic()
  const bad = (patch: Partial<Entry>, id = "hours-reminder") =>
    manifest.safeParse({ ...base, jobs: base.jobs.map((j) => (j.id === id ? { ...j, ...patch } : j)) })
      .success
  assert.equal(bad({}), true)
  assert.equal(bad({ decision: "merge", into: "nowhere" }), false)
  assert.equal(bad({ decision: "kill", host: "none", runner: "none", enabled: true }), false)
  assert.equal(bad({ action: undefined }), false)
  assert.equal(bad({ model: "astra", budget: { runMinutes: 2, modelCalls: 1 } }), false)
  assert.equal(bad({ effect: "$" }), false)
})

function rig(jobs: Entry[]) {
  const clock = new ManualClock(Date.parse("2026-12-16T15:04:00Z")),
    store = new Store(":memory:", clock)
  const m: Manifest = { version: 1, observed: "2026-12-14", jobs }
  const sent: string[] = []
  return {
    clock,
    store,
    m,
    sent,
    deliver: async (j: Entry, text: string) => (sent.push(j.id + ":" + text), { receipt: "r" + sent.length }),
  }
}
const entry = (patch: Partial<Entry>): Entry =>
  ({
    ...synthetic().jobs.find((j) => j.id === "hours-reminder")!,
    ...patch,
  }) as Entry

test("the host runs a due reminder once, catches up only the latest missed week and never repeats a one-shot", async () => {
  const weekly = entry({}),
    one = entry({ id: "one", schedule: { kind: "once", at: "2026-12-16T10:00" }, text: "once" })
  const { clock, store, m, sent, deliver } = rig([weekly, one])
  const seedOne = Date.parse("2026-12-14T00:00:00Z")
  const host = new JobHost(store, m, { reminder }, deliver)
  // Hermes already delivered last Wednesday's: the cursor starts at its last run.
  host.seed("hours-reminder", Date.parse("2026-12-09T15:05:30Z"))
  host.seed("one", seedOne)
  assert.equal((await host.tick()).length, 0)
  clock.advance(2 * minute)
  const first = await host.tick()
  assert.deepEqual(
    first.map((r) => [r.job, r.state]),
    [["hours-reminder", "unverified"]],
  )
  assert.equal((await host.tick()).length, 0)
  // Three missed Wednesdays: one catch-up run, two recorded as superseded.
  clock.advance(21 * day)
  const late = await host.tick()
  assert.equal(late.length, 2)
  assert.equal(late.find((r) => r.job === "hours-reminder")?.skipped, 2)
  // The one-shot was missed by three weeks: obsolete, not delivered.
  assert.equal(late.find((r) => r.job === "one")?.state, "obsolete")
  clock.advance(60 * day)
  const later = await host.tick()
  assert.ok(!later.some((r) => r.job === "one"))
  // Two months later the weekly reminder catches up once more, again only its latest week.
  assert.equal(later.find((r) => r.job === "hours-reminder")?.skipped, 7)
  assert.equal(sent.filter((s) => s.startsWith("hours-reminder")).length, 3)
  assert.equal(sent.filter((s) => s.startsWith("one")).length, 0)
})

test("a missing handler fails loudly, a spent model budget fails, and a stale no-catch-up occurrence is not run", async () => {
  const noHandler = entry({ id: "intake", action: "work-intake", text: undefined }),
    greedy = entry({
      id: "greedy",
      action: "greedy",
      model: "luna",
      budget: { runMinutes: 2, modelCalls: 2 },
    }),
    strict = entry({ id: "strict", catchUp: "none", graceMinutes: 10 })
  const { clock, store, m, deliver } = rig([noHandler, greedy, strict])
  const host = new JobHost(
    store,
    m,
    {
      reminder,
      greedy: async ({ spend }) => {
        spend()
        spend()
        spend()
        return { output: "never" }
      },
    },
    deliver,
  )
  assert.deepEqual(
    host.missing().map((j) => j.id),
    ["intake"],
  )
  for (const j of m.jobs) host.seed(j.id, clock.now())
  clock.advance(2 * minute)
  const runs = await host.tick()
  const state = (id: string) => runs.find((r) => r.job === id)?.state
  assert.equal(state("intake"), "failed")
  assert.match(runs.find((r) => r.job === "intake")!.error!, /missing-capability/)
  assert.equal(state("greedy"), "failed")
  assert.equal(state("strict"), "unverified")
  clock.advance(7 * day + 30 * minute)
  // Past its grace with no catch-up: recorded as obsolete, never delivered late.
  assert.equal((await host.tick()).find((r) => r.job === "strict")?.state, "obsolete")
})

test("the paced Plane worker dispatches at 24 h over the open count, stays silent when idle and keeps a receipt", async () => {
  assert.equal(paceInterval(0), undefined)
  assert.equal(paceInterval(9), 160 * minute)
  assert.equal(paceInterval(500), 15 * minute)
  assert.equal(paceInterval(0.1), 7 * day)
  const job = entry({
    id: "plane-worker",
    action: "plane-pace",
    schedule: { kind: "every", minutes: 15 },
    scope: ["DEMO"],
    text: undefined,
  })
  const { clock, store, m, deliver } = rig([job])
  let open = 9,
    dispatched = 0
  const scopes: (string[] | undefined)[] = []
  const pace = planePace(
    store,
    async (_, only) => (scopes.push(only), { eligible: open, projects: 1 }),
    async () => "d" + ++dispatched,
  )
  const host = new JobHost(store, m, { "plane-pace": pace }, deliver)
  host.seed("plane-worker", clock.now())
  for (let i = 0; i < 12; i++) {
    clock.advance(15 * minute)
    await host.tick()
  }
  // Three hours at one run per 160 minutes.
  assert.equal(dispatched, 2)
  assert.deepEqual(scopes[0], ["DEMO"])
  open = 0
  clock.advance(15 * minute)
  const idle = await host.tick()
  assert.match(idle[0].note!, /eligible=0 projects=1 idle/)
  assert.equal(dispatched, 2)
})

test("the drift scan finds an unregistered enabled Hermes job and separates pending switches", () => {
  const m = synthetic()
  const listed = hermesListing({
    jobs: [
      ...m.jobs
        .filter((j) => j.source.system === "hermes")
        .map((j) => ({
          id: j.source.id,
          name: j.source.name,
          enabled: j.decision !== "kill",
          schedule: { display: "x" },
        })),
      { id: "new000000000", name: "surprise", enabled: true, schedule: { expr: "* * * * *" } },
    ],
  })
  const d = drift(m, "hermes", listed)
  assert.deepEqual(d.unregistered, ["surprise"])
  assert.deepEqual(d.stale, [])
  assert.equal(d.pendingSwitch.filter((x) => x.decision === "kill").length, 0)
  assert.equal(d.enabledKeepAsIs, 3)
})
