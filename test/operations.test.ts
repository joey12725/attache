import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { Store } from "../src/core/store.ts"
import { day, hour, minute, ManualClock, Fault, token } from "../src/core/util.ts"
import { catalog } from "../src/ops/catalog.ts"
import { Ledger, Monitor, diagnose, type Job, type Observation } from "../src/ops/monitor.ts"
import { Sentinel, sign, type Beat } from "../src/ops/sentinel.ts"
import { Backfill, type Connector } from "../src/ops/source.ts"
import { Fences, inspectBundle, restore, snapshot, type Handover } from "../src/ops/release.ts"
import { fixture } from "../src/fixture/app.ts"

function lab(t: TestContext) {
  const clock = new ManualClock(),
    store = new Store(":memory:", clock),
    jobs = catalog()
  t.after(() => store.close())
  const sample = (job: Job, extra: Partial<Observation> = {}): Observation => {
    const now = clock.now()
    return {
      checked: now,
      online: true,
      start: now - minute,
      finish: now,
      exit: 0,
      rows: 5,
      valid: true,
      schema: job.schema,
      canary: true,
      claimedHealthy: true,
      receipt: "verified-by-target",
      destination: now,
      ...extra,
    }
  }
  return { clock, store, jobs, sample }
}
test("AT16 catch exit-zero 401s, 63 hollow calendar runs, bad shape, a dead desktop timer, stale receipts and false health", (t) => {
  const { clock, store, jobs, sample } = lab(t),
    cal = jobs.find((j) => j.id === "calendar.primary")!
  const watcher = new Monitor(store, jobs, async (j) => sample(j))
  const now = clock.now()
  const checks: [Partial<Observation>, string][] = [
    [{ http: 401 }, "credential"],
    [{ valid: false }, "partial"],
    [{ rows: 0 }, "hollow"],
    [{ rows: 0, canary: false, emptyReason: "unchanged" }, "hollow"],
    [{ rows: 0, emptyReason: "unchanged" }, "healthy"],
    [{ lastTimer: now - 6 * minute }, "late"],
    [{ destination: now - day }, "partial"],
    [{ checked: now - hour }, "unknown"],
    [{ online: false }, "offline"],
    [{ start: now - hour }, "late"],
    [{ start: now - day, running: true }, "hung"],
    [{ exit: 1 }, "failed"],
    [{ receipt: undefined }, "partial"],
  ]
  for (const [o, state] of checks) {
    const read = diagnose(cal, sample(cal, o), now)
    assert.equal(read.state, state)
    assert.equal(read.misreported, state !== "healthy")
  }
  for (let i = 0; i < 63; i++) {
    watcher.record(diagnose(cal, sample(cal, { rows: 0 }), clock.now()))
    clock.advance(minute)
  }
  assert.equal(watcher.cases().length, 1)
  assert.equal(watcher.cases()[0].since, now)
  clock.advance(31 * day)
  store.maintain()
  assert.equal(watcher.cases()[0].since, now)
  const backup = jobs.find((x) => x.id === "backup.attache")!,
    alarm = jobs.find((x) => x.id === "alarm.playback")!
  assert.equal(
    diagnose(backup, sample(backup, { size: 123, manifest: true }), clock.now()).reason,
    "backup incomplete",
  )
  assert.equal(diagnose(alarm, sample(alarm, { progress: 0 }), clock.now()).state, "partial")
  const drift = watcher.drift([
    { id: "unowned", active: true, schedule: "once" },
    { id: cal.id, active: true, schedule: "hourly" },
    { id: cal.id, active: true, schedule: "hourly" },
  ])
  assert.equal(drift.unknown.length, 1)
  assert.equal(drift.duplicates.length, 1)
  assert.ok(drift.missing.length)
})
test("a shared credential gets one incident, three repairs per day and requires destination proof before closure", async (t) => {
  const { store, clock, jobs, sample } = lab(t)
  let recovered = false,
    attempts = 0
  const monitor = new Monitor(store, jobs, async (j) => sample(j, recovered ? {} : { http: 401 }), {
    backfill: async () => {
      attempts++
      return { human: true, ref: "repaired" }
    },
  })
  for (const id of ["calendar.primary", "mail.primary", "calendar.secondary"]) await monitor.inspect(id)
  assert.equal(monitor.cases().length, 1)
  const incident = monitor.cases()[0],
    cause = incident.cause
  assert.equal(incident.affected.length, 3)
  assert.equal(monitor.escalate(incident), undefined)
  for (let i = 0; i < 5; i++) await monitor.recover(cause)
  assert.equal(attempts, 3)
  assert.equal(monitor.snapshot().repairs, 3)
  clock.advance(73 * hour)
  assert.equal(monitor.escalate(monitor.cases()[0])?.group, "goodnight")
  monitor.falsePositive(cause, "review-1")
  monitor.falsePositive(cause, "review-2")
  assert.ok(!monitor.escalate(monitor.cases()[0]))
  recovered = true
  assert.equal(await monitor.recover(cause), "verified")
  assert.equal(monitor.cases().length, 0)
  assert.equal(monitor.snapshot().fresh, 3)
})
test("collector resumes after commit before acknowledgment, then abandons a bad cursor for a bounded overlap with no duplicate data", async (t) => {
  const { store, clock } = lab(t),
    backfill = new Backfill(store),
    now = clock.now()
  const records = [0, 1, 2].map((i) => ({
    id: "a" + i,
    rev: 1,
    observed: now - 500 + i,
    known: now - 100 + i,
    value: i,
  }))
  const committed = new Set<string>()
  let lost = true,
    windows = 0
  const api: Connector<number> = {
    page: async (q) => {
      if (q.cursor) throw new Fault("conflict")
      if (q.window) windows++
      return {
        items: q.window ? records : records.slice(0, 2),
        next: q.window ? undefined : "page-two",
        through: now,
        canary: true,
      }
    },
    valid: Number.isInteger,
    write: async (item, id) => {
      committed.add(id)
      if (lost && item.value === 1) {
        lost = false
        throw new Fault("unavailable")
      }
      return id
    },
    verify: async (_, receipt) => committed.has(receipt),
    interval: async () => ({ complete: committed.size === records.length, ref: "target-check" }),
  }
  const run = () => backfill.sync("calendar", now - hour, api)
  assert.equal((await run()).state, "unavailable")
  assert.equal(store.rows("source-receipt").length, 1)
  for (let i = 0; i < 3; i++) assert.equal((await run()).state, "conflict")
  assert.equal((await run()).state, "verified")
  assert.equal(store.rows("source-receipt").length, 3)
  assert.equal(committed.size, 3)
  assert.equal(windows, 1)
})
test("overlap, hung worker and one-hour disk spool outage preserve original event ordering, never raw credentials", async (t) => {
  const { clock, jobs, store } = lab(t),
    ledger = new Ledger(store),
    job = jobs[0]
  let release!: () => void
  const never = new Promise<void>((r) => {
    release = r
  })
  const when = clock.now()
  const pending = ledger.start(job, when, async (_, checkpoint) => {
    checkpoint("first page")
    await never
    return { exit: 0, receipt: "ack", stderr: "Authorization: Bearer " + token() }
  })
  assert.equal((await ledger.start(job, when, async () => assert.fail())).state, "running")
  clock.advance(1)
  assert.equal((await ledger.start(job, when + 1, async () => assert.fail())).state, "overlap")
  release()
  const done = await pending
  assert.equal(done.state, "unverified")
  assert.ok(!done.error?.includes("Bearer"))
  assert.equal(
    await ledger.flush(async () => {
      throw new Error()
    }),
    0,
  )
  const before = store.rows("spool").map((x) => x.id)
  clock.advance(hour)
  const ids: string[] = []
  await ledger.flush(async (id) => {
    ids.push(id)
    return id
  })
  assert.deepEqual(before, ids)
  assert.equal(
    (await ledger.start({ ...job, deadline: 10 }, clock.now(), async () => new Promise(() => {}))).state,
    "hung",
  )
  assert.equal((await ledger.start(job, when - 10 * day, async () => assert.fail())).state, "obsolete")
})
test("the external observer rejects replay and private fields, detects evaluator and egress loss and deduplicates independent emergencies", async (t) => {
  const { clock, store } = lab(t),
    s = new Sentinel(store),
    secret = token()
  const send = (kind: Beat["kind"]) => {
    const b = { kind, ok: true, at: clock.now() }
    assert.throws(() => s.receive({ ...b, text: "unexpected" }, sign(b, secret), secret))
    assert.ok(s.receive(b, sign(b, secret), secret))
    assert.equal(s.receive(b, sign(b, secret), secret), false)
  }
  send("host")
  send("alarm")
  send("docker")
  clock.advance(4 * minute)
  send("host")
  send("docker")
  assert.ok(s.status().faults.includes("evaluator"))
  assert.deepEqual(s.status().urgent, [])
  clock.advance(12 * minute)
  assert.ok(s.status().faults.includes("egress"))
  clock.advance(19 * minute)
  const circumstances = {
    at: clock.now(),
    workdayAlarm: clock.now() + minute,
    cachePercent: 96,
    previousPercent: 95,
    allCriticalBackupsLate: true,
  }
  const sent: string[] = []
  for (let i = 0; i < 2; i++)
    await s.deliver(circumstances, async (id, cause) => {
      sent.push(cause)
      return id
    })
  assert.deepEqual(sent, ["host-or-runtime", "imminent-alarm", "critical-backups", "cache-capacity"])
})
test("a verified restore starts frozen. Corrupt bundles and an unresolved send both block promotion or rollback", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "attache-restore-")),
    path = join(tmp, "volume"),
    copy = join(tmp, "snapshot"),
    to = join(tmp, "restored")
  const rig = fixture(path, { clock: new ManualClock() })
  t.after(() => {
    rig.close()
    rmSync(tmp, { recursive: true, force: true })
  })
  await rig.install.morning!.run()
  const fence = new Fences(rig.store),
    route = "discord.dm"
  const handover: Handover = {
    route,
    from: "hermes",
    to: "attache",
    epoch: 0,
    validUntil: rig.clock.now() + hour,
    approved: true,
    drained: true,
    receiptsVerified: true,
    destinationVerified: true,
    ownerProof: "isolated-drill",
    wakeCursor: "awake",
    checkpoint: "state",
    snapshot: "frozen-copy",
  }
  assert.throws(() => fence.transfer(handover))
  fence.freeze(route, "hermes", 0)
  rig.store.put("outbox", "pending", {}, { status: "unknown" })
  assert.throws(() => fence.transfer(handover))
  rig.store.remove("outbox", "pending")
  fence.transfer(handover)
  assert.equal(fence.eligible(route, "attache", 1), true)
  assert.throws(() => fence.transfer(handover))
  const saved = await snapshot(rig.store, path, copy)
  assert.ok(saved.files.length >= 3)
  const size = inspectBundle(copy).rows
  assert.equal(size, saved.rows)
  restore(copy, to)
  const reopened = new Store(join(to, "attache.sqlite"), rig.clock)
  assert.ok(reopened.get("recovery", "hold"))
  assert.ok(!new Fences(reopened).eligible(route, "attache", 1))
  reopened.close()
  assert.throws(() => restore(copy, path))
  const md = join(copy, saved.files.find((x) => x.path.endsWith(".md"))!.path)
  writeFileSync(md, readFileSync(md, "utf8") + "damaged")
  assert.throws(() => restore(copy, join(tmp, "bad")))
  fence.freeze(route, "attache", 1)
  fence.transfer({ ...handover, from: "attache", to: "hermes", epoch: 1 })
  assert.equal(fence.eligible(route, "attache", 1), false)
  assert.ok(fence.eligible(route, "hermes", 2))
})

test("AM2 a busy watcher cannot refresh another job's clock, destination, timer or missed start", async (t) => {
  const { clock, store, jobs, sample } = lab(t)
  const mail = jobs.find((j) => j.id === "mail.primary")!,
    live = jobs.find((j) => j.id === "calendar.primary")!
  const first = clock.now()
  const saved = sample(mail)
  const monitor = new Monitor(store, [mail, live], async (j) => (j.id === mail.id ? saved : sample(j)))
  const tick = async () => {
    await monitor.inspect(live.id)
    store.put("watcher", "sampled", clock.now())
    return monitor.snapshot()
  }
  await monitor.inspect(mail.id)
  clock.advance(29 * minute)
  assert.equal((await monitor.inspect(mail.id)).checked, first)
  assert.equal((await tick()).fresh, 2)
  clock.advance(2 * minute)
  assert.deepEqual(await tick(), {
    total: 2,
    fresh: 1,
    at: clock.now(),
    repairs: 0,
    exceptions: [{ name: "mail.primary stale", since: first + 30 * minute }],
  })
  const now = clock.now()
  const checks: [Partial<Observation>, number][] = [
    [{ lastTimer: now - 4 * minute }, minute],
    [{ destination: now - mail.freshness + 2 * minute }, 2 * minute],
    [{ start: now - mail.cadence * 2 + 3 * minute }, 3 * minute],
    [{ due: now + minute }, minute + mail.grace],
  ]
  for (const [fields, window] of checks) {
    const result = diagnose(mail, sample(mail, fields), now)
    assert.equal(result.state, "healthy")
    assert.equal(result.expires, now + window)
  }
  for (const field of ["start", "finish", "destination", "lastSuccess", "lastTimer"])
    assert.equal(diagnose(mail, sample(mail, { [field]: now + 1 }), now + 2).state, "unknown")
  assert.equal(diagnose(mail, { checked: first, online: false }, now).state, "unknown")
})

test("an old reply, an in-progress retry and missing evidence never close a shared failure", async (t) => {
  const { clock, store, jobs, sample } = lab(t)
  const cal = jobs.find((j) => j.id === "calendar.primary")!
  const mail = jobs.find((j) => j.id === "mail.primary")!
  const before = sample(cal)
  let release!: (o: Observation) => void
  const monitor = new Monitor(
    store,
    [mail, cal],
    () =>
      new Promise((resolve) => {
        release = resolve
      }),
  )
  const slow = monitor.inspect(cal.id)
  await Promise.resolve()
  clock.advance(100)
  const since = clock.now()
  for (const job of [cal, mail]) {
    const failure = monitor.record(diagnose(job, sample(job, { http: 401, lastSuccess: since }), clock.now()))
    assert.equal(failure.lastSuccess, undefined)
  }
  clock.advance(100)
  release(before)
  assert.equal((await slow).state, "credential")
  const retry = monitor.record(diagnose(cal, sample(cal, { running: true }), clock.now()))
  assert.equal(retry.state, "unknown")
  assert.equal(retry.cause, "credential.composio")
  monitor.record(diagnose(mail, { checked: clock.now() }, clock.now()))
  const [incident] = monitor.cases()
  assert.equal(monitor.cases().length, 1)
  assert.equal(incident.since, since)
  assert.equal(incident.state, "credential")
  assert.deepEqual(incident.affected, [cal.id, mail.id])
  clock.advance(minute)
  monitor.record(diagnose(mail, sample(mail), clock.now()))
  assert.deepEqual(monitor.cases()[0].affected, [cal.id])
  monitor.record(diagnose(cal, sample(cal), clock.now()))
  assert.deepEqual(monitor.cases(), [])
  assert.equal(monitor.snapshot().fresh, 2)
})

test("a repair that uncovers another fault cannot report verified recovery", async (t) => {
  const { clock, store, jobs, sample } = lab(t)
  const mail = jobs.find((j) => j.id === "mail.primary")!
  const monitor = new Monitor(store, [mail], async (j) => sample(j, { valid: false }), {
    backfill: async () => ({ ref: "finish" }),
  })
  monitor.record(diagnose(mail, sample(mail, { http: 401 }), clock.now()))
  clock.advance(1)
  assert.equal(await monitor.recover("credential.composio"), "unresolved")
  assert.equal(monitor.cases()[0].state, "partial")
})
