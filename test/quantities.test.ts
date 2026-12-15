import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fixture } from "../src/fixture/app.ts"
import { ManualClock } from "../src/core/util.ts"
import { directQuantity, quantities, scaleUnits } from "../src/tools/quantities.ts"
import { calculate } from "../src/core/fast.ts"

test("per-group facts need a single population and exact, compatible units", () => {
  const raw = JSON.stringify({
    workshop: { tables: 5, stationery: "2 booklets per table", signs: "one sign each" },
  })
  assert.deepEqual(
    quantities("What materials are left?", [raw]).map((r) => r.total),
    [10, 5],
  )
  assert.deepEqual(
    quantities("Eight boxes of six pins per box.", []).map((r) => r.total),
    [48],
  )
  for (const text of [
    "Four guests with one key per room",
    "A week of cookies",
    "Either three or four teams with two shirts each",
    "12-15 people need two sets each",
    "Seven teams and six guests with one chair each",
    "4 people, 2 plates each except the host",
    "Around four tables and two menus per table",
  ])
    assert.deepEqual(quantities(text, []), [])
  assert.deepEqual(quantities("Plan materials.", [raw, raw.replace("5", "6")]), [])
  assert.deepEqual(
    quantities("Plan materials.", [raw, raw]).map((r) => r.total),
    [10, 5],
  )
})
test("pack rounding uses the shortfall, including fractional measures and sufficient stock", () => {
  assert.deepEqual(scaleUnits({ groups: 9, perGroup: 3, onHand: 7, packSize: 6 }), {
    groups: 9,
    perGroup: 3,
    total: 27,
    short: 20,
    packs: 4,
  })
  assert.equal(scaleUnits({ groups: 3, perGroup: 0.1, packSize: 0.3 }).packs, 1)
  assert.equal(scaleUnits({ groups: 12, perGroup: 3, onHand: 40, packSize: 2 }).packs, 0)
  assert.throws(() => scaleUnits({ groups: 4, perGroup: 2, packSize: 0 }))
  assert.throws(() => scaleUnits({ groups: 4.5, perGroup: 2 }))
  assert.equal(calculate("4*(11+2)-17"), 35)
  assert.equal(calculate("2/0"), undefined)
  assert.equal(calculate("valueOf()"), undefined)
})
test("a simple quantity answer takes no model call. Mixed questions retain verified arithmetic and the full task", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "quantities-")),
    lab = fixture(root, { clock: new ManualClock(), persist: false })
  t.after(async () => {
    await lab.app.drain()
    lab.close()
    rmSync(root, { force: true, recursive: true })
  })
  const { app, world, provider } = lab
  assert.equal(
    directQuantity("How many pins do we need for 8 boxes with 6 pins per box?"),
    "48 pins (8 × 6).",
  )
  assert.equal(directQuantity("How many flyers for 4 groups with 2 leaders each?"), undefined)
  assert.equal(directQuantity("How many pins for 8 boxes with 6 pins per guest?"), undefined)
  const simple = await app.receive(world.turn("Six teams, 3 flags each. How many flags do we need?"))
  assert.equal(simple.outcome!.text, "18 flags (6 × 3).")
  assert.equal(provider.calls, 0)
  let request = ""
  provider.respond = (r) => {
    request = JSON.stringify(r)
    return [
      { type: "text", value: "Eighteen flags. Keep one packet at each team’s table." },
      { type: "stop" },
    ]
  }
  const complex = await app.receive(
    world.turn("We have 6 teams with 3 flags per team. Check the total and suggest a layout."),
  )
  assert.match(complex.outcome!.text, /table/)
  assert.match(request, /18/)
  assert.match(request, /quantities/)
  assert.match(request, /arithmetic/)
})
