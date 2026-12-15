import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { fixture } from "../src/fixture/app.ts"
import { ManualClock } from "../src/core/util.ts"

test("a direct conversion needs no provider and a room request changes only the requested device", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "attache-scenario-"))
  const lab = fixture(root, { clock: new ManualClock(), persist: false })
  t.after(async () => {
    await lab.app.drain()
    lab.close()
    rmSync(root, { recursive: true, force: true })
  })
  const { app, world } = lab
  const result = await app.receive(world.turn("How many quarts is 1.5 liters plus one gallon?"))
  assert.equal(result.outcome?.text, "5.59 US liquid quarts")
  assert.equal(lab.provider.calls, 0)
  const before = await world.home.read("living_room_lamp")
  assert.equal((await world.home.read("bedroom_lamp")).on, true)
  const request = world.turn("Turn off the bedroom lights.", {
    source: "speaker",
    venue: "bedroom",
    thread: "wake",
    room: "Bedroom",
    audience: "shared",
  })
  await app.receive(request)
  await app.receive(request)
  assert.equal((await world.home.read("bedroom_lamp")).on, false)
  assert.deepEqual(await world.home.read("living_room_lamp"), before)
})
