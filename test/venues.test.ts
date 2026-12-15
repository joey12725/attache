import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fixture } from "../src/fixture/app.ts"
import { ManualClock, hour, instant, minute } from "../src/core/util.ts"
import { Venues } from "../src/surfaces/venues.ts"
import type { Input } from "../src/core/types.ts"
const zone = "America/Los_Angeles",
  date = "2026-12-14"
function setup(t: TestContext, at = instant(date, "22:15", zone)) {
  const root = mkdtempSync(join(tmpdir(), "venue-")),
    clock = new ManualClock(at)
  const f = fixture(root, { clock, persist: false, auto: false }),
    { install, world, app, cal } = f
  t.after(async () => {
    await app.drain()
    f.close()
    rmSync(root, { recursive: true, force: true })
  })
  const place = {
    id: "a",
    label: "River Studio",
    aliases: ["Studio", "20 River Walk"],
    url: "https://studio.invalid/",
    zone,
    checked: at - minute,
    known: at,
    date,
    complete: true,
    verified: true,
    expires: at + hour,
    periods: [{ open: instant(date, "17:00", zone), close: instant("2026-12-15", "01:00", zone) }],
  }
  const data = { rows: [place] as object[], read: () => {} }
  install.venues = new Venues(async () => {
    data.read()
    return data.rows
  }, install.selections)
  const show = (rev = 1) => {
    install.selections.show(app.settings.profile.principalRef, {
      ref: "live",
      source: "frame",
      device: "glasses1",
      kind: "item",
      revision: rev,
      at: clock.now(),
      expires: clock.now() + minute,
      label: "West entrance",
      url: place.url,
    })
  }
  const ask = (s: string, extra: Partial<Input> = {}) =>
    app.receive(
      world.turn(s, {
        source: "glasses",
        device: "glasses1",
        room: "Bedroom",
        venue: "ray",
        consent: true,
        ...extra,
      }),
    )
  return { ...f, show, ask, clock, data, place, cal }
}
test("glasses can quiet the room and report the selected venue's overnight local closing while a build stays alive", async (t) => {
  const { ask, app, world, show } = setup(t)
  const build = await app.receive(world.turn("Build a page for Saturday"))
  show()
  assert.equal((await ask("A little quieter")).state, "done")
  assert.equal((await world.home.read("bedroom_speaker")).volume, 0.35)
  const answer = await ask("When do they close tonight?")
  assert.equal(answer.state, "done")
  assert.match(answer.outcome!.text, /River Studio closes at 1:00 AM PST Tuesday/)
  assert.equal(app.inbox.get(build.id)?.state, "waiting")
  assert.equal(world.runner.starts, 1)
})
test("shared rooms, expired frames, another device and out of date hours cannot reuse a personal selection", async (t) => {
  const { ask, show, clock, data, place } = setup(t)
  show()
  assert.equal((await ask("What time does it close?", { device: "other" })).state, "failed")
  assert.equal((await ask("What time does that venue close?", { audience: "shared" })).state, "failed")
  assert.match((await ask("Is River Studio open now?")).outcome!.text, /Yes/)
  clock.advance(2 * minute)
  assert.equal((await ask("When do they close?", { selection: "live" })).state, "failed")
  data.rows = [{ ...place, checked: clock.now() - 7 * hour }]
  assert.equal((await ask("When does River Studio close?")).state, "failed")
})
test("closures are explicit, conflicting venue names need clarification and a change mid-read or mid-retry suppresses the old answer", async (t) => {
  const { ask, show, place, data, clock, world, app } = setup(t)
  data.rows = [{ ...place, periods: [] }]
  assert.match((await ask("When does the studio open?")).outcome!.text, /closed Monday/)
  data.rows = [place, { ...place, id: "second", label: "East Studio", url: "https://other.invalid/" }]
  assert.match((await ask("When does the studio open?")).outcome!.text, /Which location/)
  show()
  data.read = () => show(2)
  assert.match((await ask("When do they close?")).outcome!.text, /selection changed/)
  data.read = () => {}
  world.transport.drop = 1
  const old = await ask("When do they close?")
  assert.equal(old.state, "delivering")
  show(3)
  clock.advance(16000)
  await app.tick()
  assert.equal(world.transport.messages(old.id).length, 1)
  assert.doesNotMatch(world.transport.messages(old.id)[0].text, /1:00|River Studio/)
})
test("hours grounded in a referenced calendar entry are checked again and stay bound to the same session", async (t) => {
  const { ask, cal } = setup(t)
  const next = cal.find((x) => x.id === "next")!
  next.place = "20 River Walk"
  assert.equal((await ask("What's my next meeting?")).state, "done")
  assert.match((await ask("When do they close?")).outcome!.text, /River Studio/)
  next.confirmed = false
  assert.equal((await ask("When do they close?")).state, "failed")
  assert.equal((await ask("When do they close?", { thread: "elsewhere" })).state, "failed")
})

test("a private glasses exchange, a same-thread reminder and two quick questions cannot steal the date correction or the finished build", async (t) => {
  const { ask, app, world, show, clock, install, provider } = setup(t)
  const send = (text: string) => app.receive(world.turn(text))
  const build = await send("Make a page for Saturday")
  show()
  assert.equal((await ask("A little quieter")).state, "done")
  assert.equal((await world.home.read("bedroom_speaker")).volume, 0.35)
  assert.equal((await world.home.read("kitchen_speaker")).volume, 0.4)
  assert.match((await ask("When do they close tonight?")).outcome!.text, /1:00 AM PST Tuesday/)
  const math = await send("Also, how many qts is 1.5l + 1 gallon?")
  assert.equal(math.outcome?.text, "5.59 US liquid quarts")
  const reminder = await send("Also remind me in 10 minutes to take the keys.")
  assert.equal(reminder.intent, "reminder")
  assert.notEqual(reminder.id, build.id)
  assert.equal((await send("Actually, what time is it?")).state, "done")
  assert.equal(world.runner.starts, 1)
  const change = await send("Make that Sunday instead.")
  assert.equal(change.id, build.id)
  assert.equal(change.revision, 2)
  assert.equal(change.text, "Make a page for Sunday")
  assert.equal(world.runner.starts, 2)
  assert.equal(app.inbox.get(reminder.id)?.state, "waiting")
  world.runner.complete(build.worker!)
  await app.wake(build.id)
  assert.equal(world.transport.messages(build.id).length, 0)
  world.runner.complete(change.worker!)
  await app.wake(change.id)
  await install.poll()
  const replies = world.transport.messages(build.id)
  assert.equal(replies.length, 1)
  assert.match(replies[0].text, /Sunday/)
  assert.doesNotMatch(replies[0].text, /Saturday/)
  assert.equal(replies[0].origin.thread, "main")
  assert.equal(world.board.items().filter((x) => x.issue.request === build.id).length, 1)
  clock.advance(10 * minute)
  await install.poll()
  assert.equal(app.inbox.get(reminder.id)?.state, "done")
  assert.deepEqual(
    world.transport
      .messages(reminder.id)
      .filter((m) => m.kind === "answer")
      .map((m) => m.text.split("\n")[0]),
    ["take the keys"],
  )
  assert.equal(provider.calls, 0)
})

test("a combined glasses request keeps the confirmed audio change when the viewed venue changes before a missing receipt is retried", async (t) => {
  const { ask, app, world, show, clock } = setup(t)
  show()
  const phrase = "Quiet the music and what time does this venue close tonight?"
  const one = await ask(phrase)
  assert.equal(one.state, "done")
  assert.match(one.outcome!.text, /Bedroom volume at 35%.\nRiver Studio closes at 1:00 AM PST Tuesday/)
  world.transport.drop = 1
  const next = await ask(phrase)
  assert.equal(next.state, "delivering")
  assert.equal(world.home.writes, 2)
  clock.advance(16000)
  show(2)
  await app.tick()
  const delivered = world.transport.messages(next.id)
  assert.equal(delivered.length, 1)
  assert.match(delivered[0].text, /Bedroom volume at 30%.*\nThe venue or its hours changed/)
  assert.doesNotMatch(delivered[0].text, /River Studio/)
  assert.equal(world.home.writes, 2)
})
