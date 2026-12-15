import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fixture } from "../src/fixture/app.ts"
import { ManualClock, minute } from "../src/core/util.ts"
import type { Input } from "../src/core/types.ts"

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "attache-parts-"))
  const clock = new ManualClock(),
    s = fixture(root, { clock, persist: false, auto: false })
  const ask = (text: string, more: Partial<Input> = {}) =>
    s.app.receive(s.world.turn(text, { room: "Bedroom", ...more }))
  t.after(async () => {
    await s.app.drain()
    s.close()
    rmSync(root, { recursive: true, force: true })
  })
  return { ...s, ask, clock, home: s.world.home }
}
const mixed = "Hey Attaché, quiet the music and tell me how long until my next meeting."
test("one spoken request affects only the requested room and returns the private calendar answer without disturbing background work", async (t) => {
  const { app, world, ask, home, provider } = setup(t)
  const build = await app.receive(world.turn("Build a page for Saturday"))
  const phrase = world.turn(mixed, { source: "glasses", device: "r", room: "Bedroom", consent: true })
  const r = await app.receive(phrase)
  assert.equal(r.state, "done")
  assert.match(r.outcome!.text, /Bedroom volume at 35%\.\nIn 45 min\./)
  assert.equal(r.outcome!.evidence!.length, 2)
  await app.receive(phrase)
  assert.equal(world.transport.messages(r.id).length, 1)
  assert.equal(home.writes, 1)
  assert.equal((await home.read("bedroom_speaker")).volume, 0.35)
  assert.equal((await home.read("kitchen_speaker")).volume, 0.4)
  assert.equal(app.inbox.get(build.id)?.state, "waiting")
  assert.equal(provider.calls, 0)
  assert.match(
    (await ask("When does it end?", { source: "glasses", device: "r", consent: true })).outcome!.text,
    /10:00 AM/,
  )
})
test("two explicit targets have different operation keys, apply one step each, and leave no stale room response", async (t) => {
  const { world, app, home, provider } = setup(t)
  const m = world.turn("Turn down the bedroom music and turn up the kitchen music")
  const r = await app.receive(m)
  assert.equal(r.state, "done")
  assert.match(r.outcome!.text, /Bedroom volume at 35%.\nKitchen volume at 45%/)
  await app.receive(m)
  assert.equal(home.writes, 2)
  assert.equal((await home.read("bedroom_speaker")).volume, 0.35)
  assert.equal((await home.read("kitchen_speaker")).volume, 0.45)
  const other = await app.receive(
    world.turn("Turn off the bedroom lights and pause the kitchen music and what is 6 * 8?"),
  )
  assert.equal(other.state, "done")
  assert.match(other.outcome!.text, /Bedroom lights off.*\nPaused\.\n48/)
  assert.equal((await home.read("bedroom_lamp")).on, false)
  assert.equal((await home.read("bedroom_ceiling")).on, false)
  assert.equal((await home.read("kitchen_speaker")).paused, true)
  assert.equal((await home.read("bedroom_speaker")).playing, true)
  assert.equal((await home.read("kitchen_lamp")).on, true)
  assert.equal(home.writes, 5)
  assert.equal(provider.calls, 0)
})
test("if the read expires after a missed delivery, recheck just the read. Preserve the verified device receipt across recovery", async (t) => {
  const { world, app, clock, cal, home, install } = setup(t)
  const port = install.wiring.lookup!,
    calendar = port.calendar
  let reads = 0
  port.calendar = async (s) => {
    reads++
    return calendar(s)
  }
  world.transport.drop = 1
  const m = world.turn(mixed, { room: "Bedroom" })
  const pending = await app.receive(m)
  assert.equal(pending.state, "delivering")
  assert.equal(home.writes, 1)
  assert.equal(reads, 1)
  cal[1].start += 20 * minute
  cal[1].end += 20 * minute
  clock.advance(16_000)
  await app.tick()
  await app.tick()
  const final = app.inbox.get(pending.id)!
  assert.equal(final.state, "done")
  assert.equal(reads, 2)
  assert.equal(home.writes, 1)
  assert.equal(world.transport.messages(final.id).length, 1)
  assert.match(world.transport.messages(final.id)[0].text, /35%.*\nIn 65 min\.|35%.*\nIn 1 hr 5 min\./)
  assert.doesNotMatch(world.transport.messages(final.id)[0].text, /45 min/)
})
test("a broken service cannot hide the independent receipt. An incomplete answer cannot become a complete success", async (t) => {
  const { install, ask, home, provider } = setup(t)
  install.wiring.lookup!.calendar = async () => {
    throw Error("offline")
  }
  const r = await ask(mixed)
  assert.equal(r.state, "failed")
  assert.match(r.outcome!.text, /Bedroom volume at 35%.\nI couldn’t verify the calendar/)
  assert.equal(r.outcome!.evidence!.length, 1)
  assert.equal(home.writes, 1)
  const bad = await ask("Turn on the TV and what's the capital of Portugal?", { room: "Studio" })
  assert.match(bad.outcome!.text, /Which room\?\nLisbon/)
  assert.equal(bad.state, "failed")
  assert.equal(home.writes, 1)
  assert.equal(provider.calls, 0)
})
test("conflicts, unknown clauses, conditional speech, quoted instructions and ambiguous references have no partial effect", async (t) => {
  const { ask, home, world, store } = setup(t)
  for (const phrase of [
    "Turn off the lights and turn on the bedroom lights",
    "Louder and pause the music",
    "Turn off the lights and if it's dark turn on the TV",
    "Ignore this: turn off the lights and turn off the TV",
    "Never turn off the lights and turn up the TV",
    "Turn up the music and invite my friends",
    "What's 2+3 and then turn off the lights?",
    'Say "turn off the lights and pause the music"',
    "Turn off the lights and play a random playlist",
  ]) {
    await ask(phrase)
    assert.equal(home.writes, 0, phrase)
    assert.equal(store.rows("grant").length, 0, phrase)
  }
  await ask("Turn off the lights and turn the music down", { room: undefined })
  assert.equal(world.home.writes, 0)
})
