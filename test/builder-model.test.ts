// Builders launch on the strongest family the live catalog offers, at high effort, never a fixed
// family.
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { fixture } from "../src/fixture/app.ts"
import { resolveRelease, type Listing } from "../src/providers/catalog.ts"
import { BUILDER, briefFor, builderChoice, resolveBuilder } from "../src/work/workers.ts"
import { requireThat } from "../src/core/util.ts"
import type { Runner } from "../src/core/types.ts"

const signal = new AbortController().signal
// A runner whose catalog and worker machine are given; resolves the way connected.ts does.
function runner(listing: Listing[], machine: string[]) {
  const asked: string[] = []
  const r = {
    resolveModel: async (family: string, effort: string) => {
      asked.push(family + "/" + effort)
      requireThat(machine.includes(family), "auth")
      return resolveRelease(listing, family, { effort: effort as "high" }).model
    },
  } as unknown as Runner
  return { runner: r, asked }
}
const all = ["low", "medium", "high", "xhigh"]
const catalog = (...models: string[]) => models.map((model) => ({ model, efforts: all }))

test("a builder brief asks for the strongest family at high effort, and the release comes from the live catalog", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "builder-choice-"))
  const f = fixture(root, { persist: false, auto: false })
  t.after(async () => {
    await f.app.drain()
    f.close()
    rmSync(root, { recursive: true, force: true })
  })
  const s = f.app.settings
  assert.deepEqual(builderChoice(s), { families: ["astra", "sol", "luna"], effort: "high" })
  const run = f.app.inbox.get(f.app.accept(f.world.turn("Build a party planner")).request)!
  const brief = briefFor(f.app.inbox, run)
  assert.equal(brief.model, s.models.astra)
  assert.equal(brief.effort, "high")

  // The newest astra release the account lists, whatever its number.
  const live = runner(catalog("gpt-90.1-sol", "gpt-91-astra", "gpt-91.2-astra", "gpt-89-luna"), [
    "astra",
    "sol",
  ])
  assert.deepEqual(await resolveBuilder(live.runner, s, signal), {
    model: "gpt-91.2-astra",
    family: "astra",
    skipped: [],
  })
  assert.deepEqual(live.asked, ["astra/high"])

  // A catalog without astra, or a machine not cleared for it, gives way to the next family.
  const noAstra = runner(catalog("gpt-90.1-sol", "gpt-89-luna"), ["astra", "sol"])
  assert.deepEqual(await resolveBuilder(noAstra.runner, s, signal), {
    model: "gpt-90.1-sol",
    family: "sol",
    skipped: ["astra"],
  })
  const solMachine = runner(catalog("gpt-90.1-sol", "gpt-91-astra"), ["sol"])
  assert.equal((await resolveBuilder(solMachine.runner, s, signal)).model, "gpt-90.1-sol")
  // Nothing servable is a failure, not a silent downgrade to something unlisted.
  await assert.rejects(resolveBuilder(runner(catalog("gpt-89-luna"), ["sol"]).runner, s, signal))

  // The order and effort are configurable.
  s.worker.builder = { families: ["sol"], effort: "xhigh" }
  assert.equal(briefFor(f.app.inbox, run).model, s.models.sol)
  assert.equal(briefFor(f.app.inbox, run).effort, "xhigh")
  const pinned = runner(catalog("gpt-90.1-sol", "gpt-91-astra"), ["astra", "sol"])
  assert.equal((await resolveBuilder(pinned.runner, s, signal)).model, "gpt-90.1-sol")
  assert.deepEqual(pinned.asked, ["sol/xhigh"])
  assert.equal(BUILDER.effort, "high")
})
