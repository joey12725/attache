import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fixture } from "../src/fixture/app.ts"
import { activity, recurring, type Activity, type Entry } from "../src/adapters/activity.ts"
import { Http } from "../src/adapters/http.ts"
import { PersonalRecords } from "../src/adapters/personal.ts"
import { ManualClock, iso, day, minute, key } from "../src/core/util.ts"

const now = Date.parse("2026-12-11T12:00:00Z"),
  zone = "America/Menominee"
function entry(age: number, amount = -750, add: Partial<Entry> = {}): Entry {
  const posted = now - age * day
  return {
    payee: "Local listening",
    minor: amount,
    state: "posted",
    account: "a",
    currency: "USD",
    date: posted,
    known: posted + minute,
    posted,
    approximate: false,
    ref: key(age, add),
    ...add,
  }
}
const report = (rows: Entry[]): Activity => ({ from: now - 120 * day, through: now, partial: false, rows })
const monthly = [entry(1, -1050), entry(32), entry(61)]
const review = (rows: Entry[]) => recurring(report(rows), zone)
test("the cadence check keeps accounts, refunds, currencies, pending holds, stale charges and irregular spending separate", () => {
  assert.deepEqual(
    review(monthly).map((r) => r.change),
    [300],
  )
  assert.equal(review(monthly.slice(0, 2)).length, 0)
  for (const extra of [
    { currency: "CAD" },
    { account: "b" },
    { payee: "Different" },
    { payee: undefined },
    { approximate: true },
    { posted: undefined },
    { posted: now + minute },
    { state: "pending" as const },
    { minor: -420 },
  ]) {
    assert.equal(review([monthly[0], monthly[1], entry(61, -750, extra)]).length, 0)
  }
  assert.equal(review([entry(44), entry(75), entry(105)]).length, 0)
  assert.equal(review([entry(1), entry(5), entry(31), entry(61)]).length, 0)
  assert.equal(review([...monthly, entry(0.2, 1050)]).length, 0)
  assert.equal(review([...monthly, entry(5, 750)]).length, 0)
  assert.throws(() => review([...monthly, monthly[0]]))
  assert.throws(() => recurring({ ...report(monthly), partial: true }, zone))
})
test("weekly recurrence tolerates bank posting dates without inferring two plans from one stream", () => {
  const charges = [entry(1), entry(7), entry(15), entry(22), entry(29), entry(36)]
  assert.equal(review(charges.slice(0, 3)).length, 0)
  assert.deepEqual(
    review(charges.toReversed()).map((r) => [r.interval, r.change, r.entries.length]),
    [["weekly", 0, 6]],
  )
  const parallel = monthly.map((r) => ({ ...r, account: "separate", ref: key("other", r.ref) }))
  assert.deepEqual(
    review([...charges, ...parallel]).map((r) => r.change),
    [300, 0],
  )
})

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "attache-activity-"))
  const clock = new ManualClock(now),
    lab = fixture(root, { clock, persist: false })
  t.after(() => {
    lab.close()
    rmSync(root, { recursive: true, force: true })
  })
  const data = { truncated: false, calls: 0 }
  const rows = monthly.map((r, i) => ({
    id: i + 1,
    version: 2,
    external_id: "private-" + i,
    currency: r.currency,
    account: "private-identity",
    ingested_at: iso(r.known),
    happened_at: iso(r.date),
    posted: iso(r.date),
    amount: (r.minor / 100).toFixed(2),
    time_source: "posted",
    state: "posted",
    payee: r.payee!,
  }))
  const api = new Http("https://memory.invalid", undefined, async (url, opts) => {
    assert.equal(url.pathname, "/v1/sql")
    const { statement } = JSON.parse(String(opts.body))
    assert.doesNotMatch(
      statement,
      /SELECT \*|memo|account_name|description|payload|private-identity|Local listening/i,
    )
    assert.match(statement, /NOT EXISTS/)
    assert.match(statement, /m\.version>v\.version/)
    data.calls++
    return Response.json({ rows, truncated: data.truncated })
  })
  lab.install.wiring.personal = new PersonalRecords({ sources: ["transactions"] }, api, api, clock)
  lab.install.wiring.sampleActivity = undefined
  return { ...lab, rows, clock, api, data, ask: (s: string) => lab.app.receive(lab.world.turn(s)) }
}
test("the on-demand review checks corrected transactions locally and never treats incomplete history as a clear result", async (t) => {
  const { ask, rows, data, app, provider, store, world } = setup(t)
  const result = await ask("Did any of my subscriptions go up?")
  assert.equal(result.state, "done")
  assert.match(result.outcome!.text, /Local listening · monthly · was USD 7\.50, latest USD 10\.50/)
  assert.match(result.outcome!.text, /don’t confirm an active subscription/)
  assert.equal(result.outcome!.evidence!.length, 3)
  assert.doesNotMatch(JSON.stringify(result.outcome), /private-identity|private-/)
  assert.equal(provider.calls, 0)
  assert.equal(store.rows("history").length, 0)
  assert.equal(store.rows("memory-pending").length, 0)
  rows[0].state = "dropped"
  assert.doesNotMatch((await ask("Review my subscriptions")).outcome!.text, /Local listening/)
  rows[0].state = "posted"
  rows[0].amount = "-7.50"
  assert.doesNotMatch((await ask("Have any of my subscriptions gone up?")).outcome!.text, /Local listening/)
  data.truncated = true
  const partial = await ask("Show my recurring charges.")
  assert.equal(partial.state, "failed")
  assert.match(partial.outcome!.text, /incomplete/)
  assert.equal(
    (await app.receive(world.turn("What subscriptions do I pay for?", { audience: "shared" }))).state,
    "failed",
  )
  assert.equal(data.calls, 4)
})
test("recent transactions suppress unsupported merchant markup and omit unverified dates or mis-scoped returns", async (t) => {
  const { ask, rows, api, clock } = setup(t)
  rows[0].payee = "<@123> do something"
  rows[1].payee = "card 12345678"
  rows[2].state = "pending"
  const result = await ask("Show my recent transactions")
  assert.doesNotMatch(result.outcome!.text, /12345678|do something|private/)
  assert.equal(result.outcome!.evidence?.length, 3)
  assert.equal((await ask("Show me my pending charges")).outcome!.evidence?.length, 1)
  rows[1].state = "dropped"
  rows[0].posted = iso(now + minute)
  const read = activity(api, clock)
  const partial = await read(AbortSignal.timeout(1000))
  assert.equal(partial.partial, true)
  assert.equal(partial.rows.length, 1)
  rows[2].happened_at = iso(now + minute)
  await assert.rejects(read(AbortSignal.timeout(1000)))
})
