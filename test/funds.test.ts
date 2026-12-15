import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fixture } from "../src/fixture/app.ts"
import { exampleSite } from "../src/fixture/site.ts"
import { parseSite } from "../src/ops/site.ts"
import { Deposits, type CashAccounts } from "../src/adapters/funds.ts"
import { Http } from "../src/adapters/http.ts"
import { ManualClock, iso, minute, day } from "../src/core/util.ts"
import type { Input } from "../src/core/types.ts"

async function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "attache-money-"))
  const clock = new ManualClock(),
    lab = fixture(root, { clock, persist: false, auto: false })
  t.after(() => {
    lab.close()
    rmSync(root, { force: true, recursive: true })
  })
  const known = iso(clock.now() - minute)
  const entries = ["Checking 315522", "Savings 666911", "Card 288345", "Travel", "JPY account"].map(
    (name, i) => ({
      name,
      id: 11 + i,
      institution: "Fictional bank",
      currency: ["USD", "USD", "USD", "CAD", "JPY"][i],
      external_id: "synthetic " + i,
      version: 4,
      ingested_at: known,
    }),
  )
  const values = ["42.300", "-2.10", "1958.15", "15.25", "500"].map((available, i) => ({
    id: 11 + i,
    version: 4,
    ingested_at: known,
    observed: iso(clock.now() - (5 + i) * minute),
    balance: ["50.00", "-2.10", "-41.85", "15.25", "1000"][i],
    available,
  }))
  const calls: string[] = [],
    data = { numbers: [values[0], values[1]], truncated: false, identities: entries }
  const http = new Http("https://records.invalid", undefined, async (url, opts) => {
    assert.equal(url.pathname, "/v1/sql")
    const { statement } = JSON.parse(String(opts.body))
    calls.push(statement)
    assert.doesNotMatch(statement, /select \*|payload|holdings|(?:315522|666911|288345)|synthetic \d/i)
    if (statement.includes("DISTINCT ON")) {
      assert.doesNotMatch(statement, /balance/i)
      return Response.json({ rows: data.identities })
    }
    assert.match(statement, /NOT EXISTS/)
    return Response.json({ rows: data.numbers, truncated: data.truncated })
  })
  const inventory = await Deposits.inspect(http, clock.now(), AbortSignal.timeout(1000))
  const accounts: CashAccounts = inventory.map(({ source, currency }, index) => ({
    source,
    currency: currency!,
    kind: "deposit",
    label: ["Everyday", "Reserve", "Other", "Trip", "Yen"][index],
  }))
  const bind = (...ids: number[]) => {
    lab.install.wiring.funds = new Deposits(
      http,
      ids.map((i) => accounts[i]),
      clock,
    )
  }
  bind(0, 1)
  calls.length = 0
  const ask = (q = "How much cash do I actually have?", extra: Partial<Input> = {}) =>
    lab.app.receive(lab.world.turn(q, extra))
  return { ...lab, clock, data, entries, values, calls, accounts, inventory, bind, ask }
}
test("the private inventory contains neither account IDs nor amounts. Only approved versions reach the sum", async (t) => {
  const { inventory, ask, calls, provider, store } = await setup(t)
  assert.doesNotMatch(JSON.stringify(inventory), /315522|666911|288345|synthetic |1958\.15|external_id/)
  assert.match(inventory[0].name!, /Checking …/)
  const response = await ask()
  assert.equal(response.state, "done")
  assert.match(response.outcome!.text, /USD 40\.20 available/)
  assert.match(response.outcome!.text, /Everyday · USD 42\.30/)
  assert.match(response.outcome!.text, /Reserve · -USD 2\.10/)
  assert.doesNotMatch(response.outcome!.text, /1958|1,958|synthetic|315522|666911|288345/)
  assert.equal(response.outcome!.evidence?.length, 2)
  assert.equal(calls.length, 2)
  assert.match(calls[1], /id IN \(11,12\)/)
  assert.equal(provider.calls, 0)
  assert.equal(store.rows("memory-pending").length, 0)
  assert.equal(store.rows("history").length, 0)
})
test("mixed currencies remain separate, and a sub-unit smaller than the reported currency permits blocks a total", async (t) => {
  const { bind, data, values, ask } = await setup(t)
  bind(0, 3, 4)
  data.numbers = [values[0], values[3], values[4]]
  const text = (await ask("Show me my available cash")).outcome!.text
  assert.match(text, /USD 42\.30 and CAD 15\.25 and JPY 500/)
  values[4].available = "1.07"
  assert.equal((await ask()).state, "failed")
})
test("stale, contradictory, incomplete, unclassified, unexpectedly high or changed deposits have no cash total", async (t) => {
  const { data, values, entries, clock, ask, bind, install } = await setup(t)
  for (const patch of [
    { available: "0.001" },
    { available: "60.00" },
    { available: null },
    { observed: iso(clock.now() - day) },
    { observed: iso(clock.now() + minute) },
    { version: 3 },
    { ingested_at: iso(clock.now() + minute) },
  ]) {
    data.numbers = [{ ...values[0], ...patch } as (typeof values)[number], values[1]]
    const result = await ask()
    assert.equal(result.state, "failed")
    assert.doesNotMatch(result.outcome!.text, /USD/)
  }
  for (const rows of [[values[0]], [values[0], values[0]], [values[1], values[2]]]) {
    data.numbers = rows
    assert.equal((await ask()).state, "failed")
  }
  data.numbers = [values[0], values[1]]
  data.truncated = true
  assert.equal((await ask()).state, "failed")
  data.truncated = false
  data.identities = [...entries, { ...entries[0] }]
  assert.equal((await ask()).state, "failed")
  data.identities = entries
  entries[0].name = "Renamed"
  assert.equal((await ask()).state, "failed")
  bind(2)
  data.numbers = [values[2]]
  assert.equal((await ask()).state, "failed")
  install.wiring.funds = undefined
  assert.match((await ask()).outcome!.text, /verified set/)
})
test("a shared room cannot query balances. A deliberate voice request routes only the acknowledgment to the speaker", async (t) => {
  const { ask, calls, world } = await setup(t)
  const voice: Partial<Input> = {
    source: "speaker",
    room: "Bedroom",
    venue: "bedroom",
    device: "desk",
    consent: true,
  }
  assert.equal((await ask("How much cash do I have?", { ...voice, audience: "shared" })).state, "failed")
  assert.equal(calls.length, 0)
  const ok = await ask("What's my available cash?", voice)
  const sent = world.transport.messages(ok.id)
  assert.equal(sent.filter((m) => m.kind === "answer" && m.origin.surface === "discord").length, 1)
  assert.equal(sent.filter((m) => m.kind === "ack" && m.origin.surface === "speaker").length, 1)
  assert.doesNotMatch(
    sent
      .filter((m) => m.origin.surface === "speaker")
      .map((m) => m.text)
      .join(" "),
    /40\.20|Everyday|USD/,
  )
})
test("a payment preference, hypothetical deposit or price comparison cannot act like an account selection", async (t) => {
  const { accounts, ask, calls } = await setup(t)
  const personal = (cash: unknown, sources = ["balances"]) =>
    parseSite({ ...exampleSite(), personal: { sources, cash } })
  assert.doesNotThrow(() => personal([accounts[0]]))
  assert.throws(() => personal([accounts[0]], []))
  assert.throws(() => personal([{ ...accounts[0], kind: "credit" }]))
  assert.throws(() => personal([{ ...accounts[0], label: "Account 33119" }]))
  assert.throws(() => personal([accounts[0], { ...accounts[1], label: accounts[0].label }]))
  assert.throws(() => personal([accounts[0], { ...accounts[0], label: "Other" }]))
  await ask("If I receive that bonus, how much cash will I have?")
  await ask("How much money will that trip cost?")
  assert.equal(calls.length, 0)
})
