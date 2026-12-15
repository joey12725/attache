import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ManualClock, minute } from "../src/core/util.ts"
import { fixture } from "../src/fixture/app.ts"
import { directAnswer } from "../src/core/fast.ts"
import { measure, describeMeasure } from "../src/core/measurements.ts"
import type { Input } from "../src/core/types.ts"

const calc = (text: string) => directAnswer(text, 0, "UTC")
test("US customary measures and mixed fractions work in spoken and written forms without rounding the intermediate amount", () => {
  for (const [words, expected] of [
    ["How many quarts is two point two five liters plus one gallon?", "6.38 US liquid quarts"],
    ["How many tablespoons in one and a half cups?", "24 US tbsp"],
    ["2 1/2 cups to fluid ounces", "20 US fl oz"],
    ["How many teaspoons in ¾ cup?", "36 US tsp"],
    ["How many teaspoons in a quarter of a cup?", "12 US tsp"],
    ["Three-quarters of a cup in teaspoons?", "36 US tsp"],
    ["Two and three quarter cups in tbsp", "44 US tbsp"],
    ["What's half of 3/4 cup?", "3/8 US cup (6 US tbsp)"],
    ["Double 1½ cups", "3 US cups"],
    ["One tablespoon plus two teaspoons in teaspoons", "5 US tsp"],
    ["1/2 cup per person for eight people", "4 US cups"],
    ["Scale one and a half cups from four servings to six servings", "2 1/4 US cups"],
    ["One hour and fifteen minutes in minutes", "75 minutes"],
    ["How many mm in 3 1/2 inches?", "88.9 mm"],
    ["5'11\" to inches", "71 in"],
    ["6 feet 2 inches in cm", "187.96 cm"],
    ["How many ounces are in 3 lb and 2 ounces?", "50 oz"],
    ["1 kg to pounds", "2.2046 lb"],
    ["350°F in Celsius", "176.67°C"],
    ["212 degrees Fahrenheit in Celsius", "100°C"],
    ["What’s minus 40 C in F?", "-40°F"],
    ["What is 0 Kelvin in Celsius?", "-273.15°C"],
    ["Twenty five percent of eighty", "20"],
    ["Two point five times sixteen", "40"],
  ])
    assert.equal(calc(words), expected, words)
})
test("a different dimension, ambiguous ounces, an invalid amount or a second action stays out of the direct calculation", () => {
  for (const text of [
    "How many grams in a cup?",
    "Eight ounces to cups",
    "A pound in fluid ounces",
    "5 feet plus 2 cups in inches",
    "Double 350 F",
    "1/0 cup in tablespoons",
    "3 5/3 cups in quarts",
    "3 gallons + in quarts",
    "-10 kelvin in F",
    "Double the flour",
    "What is 1 cup or 2 cups in tbsp?",
    "20 degrees in Fahrenheit",
    "1 cup to ml and set a timer",
    "2 cups in grams of sugar",
    "How many ml in a large coffee?",
    "3 tbsp × -8",
    "a quart in pounds",
    "How many quarts are used for irrigation tomorrow?",
  ])
    assert.equal(measure(text), undefined, text)
})
function lab(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "attache-convert-")),
    clock = new ManualClock()
  let f = fixture(root, { clock })
  const ask = async (text: string, extra: Partial<Input> = {}) =>
    (await f.app.receive(f.world.turn(text, extra))).outcome?.text
  t.after(() => {
    f.close()
    rmSync(root, { force: true, recursive: true })
  })
  return {
    ...f,
    clock,
    ask,
    restart: () => {
      f.close()
      f = fixture(root, { clock })
      return f
    },
  }
}
test("short follow-ups preserve exact amounts and serving ratios across restart and repeated unit changes", async (t) => {
  const { ask, restart, provider } = lab(t)
  assert.equal(await ask("Half of three quarters of a cup?"), "3/8 US cup (6 US tbsp)")
  assert.equal(await ask("And in ml?"), "88.72 mL")
  assert.equal(provider.calls, 0)
  const later = restart()
  assert.equal(await ask("Back in cups?"), "3/8 US cup (6 US tbsp)")
  assert.equal(await ask("How many teaspoons?"), "18 US tsp")
  assert.equal(await ask("Three quarters of a cup per guest for 6 people"), "4 1/2 US cups")
  assert.equal(await ask("For twelve?"), "9 US cups")
  assert.equal(await ask("In quarts?"), "2.25 US liquid quarts")
  assert.equal(await ask("How about for 8 guests?"), "1.5 US liquid quarts")
  assert.equal(later.provider.calls, 0)
  assert.equal(later.store.rows("effect").length, 0)
})
test("a liquid ounce and an ounce by weight stay separate. A density question is explicit", () => {
  assert.match(calc("How many grams in a cup?")!, /Which ingredient/)
  assert.equal(calc("How many ounces in 1 cup?"), "8 US fl oz by volume. For weight, which ingredient?")
  assert.equal(
    calc("12 oz to cups"),
    "If you mean fluid ounces, that’s 1 1/2 US cups. For weight, which ingredient?",
  )
  assert.equal(calc("12 fluid ounces to cups"), "1 1/2 US cups")
})
test("a calculation needs a recent delivered number in this conversation and physical context", async (t) => {
  const { ask, clock, world } = lab(t)
  await ask("1 cup in ml", { device: "phone" })
  assert.notEqual(await ask("In tablespoons?", { device: "other" }), "16 US tbsp")
  await ask("1 cup in ml")
  clock.advance(5 * minute)
  assert.notEqual(await ask("In tablespoons?"), "16 US tbsp")
  await ask("1 cup in ml", { source: "speaker", consent: false })
  assert.notEqual(await ask("In tablespoons?", { source: "speaker", consent: false }), "16 US tbsp")
  world.transport.drop = 1
  await ask("1 cup in ml")
  assert.notEqual(await ask("In tablespoons?"), "16 US tbsp")
})
test("conversions are reversible over random-looking fractional project lengths and temperatures", () => {
  for (let n = 1; n < 320; n += 7) {
    const m = measure(n + "/16 inch to mm")!
    const other = measure("in inches", m)!
    assert.equal(describeMeasure(other), n / 16 + " in")
    const temp = measure(n + " F to C")!
    assert.equal(describeMeasure(measure("in F", temp)!), n + "°F")
  }
})
