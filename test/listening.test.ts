import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fixture } from "../src/fixture/app.ts"
import { ManualClock } from "../src/core/util.ts"
import { parseSite } from "../src/ops/site.ts"
import { exampleSite } from "../src/fixture/site.ts"

const profile = { music: "speaker:bedroom", dinner: "speaker:bedroom-dinner", ceiling: 0.5 }
function rig(t: TestContext) {
  const clock = new ManualClock(),
    root = mkdtempSync(join(tmpdir(), "listening-"))
  const f = fixture(root, { clock, persist: false }),
    { world, app, install } = f
  t.after(async () => {
    await app.drain()
    f.close()
    rmSync(root, { recursive: true, force: true })
  })
  world.home.rooms[0].listening = profile
  const set = async (
    event: string,
    occasion: string,
    settled: string,
    owner = true,
    context = profile.music,
  ) => {
    const now = clock.now()
    const result = await install.signals.observe("speaker", {
      context,
      occasion,
      settled,
      actor: owner ? app.settings.profile.principalRef : "guest",
      action: "manual",
      verified: true,
      event,
      revision: 1,
      observed: now,
      known: now,
    })
    clock.advance(1)
    return result
  }
  const say = (text: string, room = "Bedroom") => app.receive(world.turn(text, { room }))
  const level = async (id = "bedroom_speaker") => (await world.home.read(id)).volume
  return { ...f, set, say, level, clock }
}
test("AT08 only repeated stable owner changes in the same room and activity become a usual volume", async (t) => {
  const { world, set, say, level } = rig(t)
  await set("one", "first", "50%")
  await set("one-final", "first", "24%")
  await set("guest", "second", "24%", false)
  assert.equal((await say("Set the volume to usual")).state, "failed")
  assert.equal(world.home.writes, 0)
  await set("two", "third", "24%")
  const changes: string[] = []
  world.home.onChange = (target) => changes.push(target)
  assert.equal((await say("Play my usual music")).state, "done")
  assert.equal(await level(), 0.24)
  assert.deepEqual(changes, ["bedroom_speaker", "bedroom_speaker"])
  assert.equal((await say("Play my usual music", "Kitchen")).state, "done")
  assert.equal(await level("kitchen_speaker"), 0.4)
  assert.equal((await say("Set the bedroom volume to 35 percent")).state, "done")
  assert.equal((await say("Dinner lights and music")).state, "done")
  assert.equal(await level(), 0.35)
  await set("dinner1", "first", "18%", true, profile.dinner)
  await set("dinner2", "second", "18%", true, profile.dinner)
  assert.equal((await say("Dinner lights and music")).state, "done")
  assert.equal(await level(), 0.18)
  assert.equal((await say("Play music in the bedroom at 32%", "Kitchen")).state, "done")
  assert.equal(await level(), 0.32)
})

test("a learned percentage above the room ceiling, malformed or zero level never starts an explicitly volume-bound playlist", async (t) => {
  const { set, say, world } = rig(t)
  for (const pct of ["92%", "0.2", "0%", "loud"]) {
    for (const n of ["a", "b"]) await set(n + pct, n + pct, pct)
    assert.equal((await say("Play music at the usual volume")).state, "failed")
  }
  assert.equal((await say("Play music at 123%")).state, "failed")
  assert.equal(world.home.writes, 0)
})

test("when speaker and television are active, ask about an ambiguous change and honor explicit device or sole active source", async (t) => {
  const { world, say, level } = rig(t)
  const device = async (id: string, playing: boolean) =>
    world.db.put("devices", id, { ...(await world.home.read(id)), playing })
  await device("bedroom_tv", true)
  assert.match((await say("A bit quieter")).outcome!.text, /TV or the music/)
  assert.equal(world.home.writes, 0)
  assert.equal((await say("Turn the music down")).state, "done")
  assert.equal(await level(), 0.35)
  await device("bedroom_speaker", false)
  assert.equal((await say("Turn it down")).state, "done")
  assert.equal(await level("bedroom_tv"), 0.35)
  assert.equal(world.home.writes, 2)
})
test("a lost volume change does not start music at the previous level", async (t) => {
  const { world, say } = rig(t)
  const verify = world.home.reconcile.bind(world.home)
  world.home.reconcile = async (id, op) => (op.action === "volume" ? "unknown" : verify(id, op))
  const result = await say("Play music at 21%")
  assert.equal(result.state, "failed")
  assert.match(result.outcome!.text, /held the music/)
  assert.equal(world.home.writes, 1)
})

test("no sharing a learned volume across rooms or accepting observations without a bound source", () => {
  const site = exampleSite(),
    room = { ...site.rooms[0], listening: profile, player: "media_player.studio", dinner: "scene.dinner" }
  assert.throws(() => parseSite({ ...site, rooms: [room] }), /missing-capability/)
  const clients = site.clients.map((c) => (c.role === "source" ? { ...c, project: "adjust.speaker" } : c))
  assert.doesNotThrow(() => parseSite({ ...site, clients, rooms: [room] }))
  assert.throws(() => parseSite({ ...site, clients, rooms: [room, { ...room, name: "Office" }] }), /conflict/)
})

test("a short device reply disambiguates one verified question, then expires on another turn or call", async (t) => {
  const { world, say, level, clock, app } = rig(t)
  world.db.put("devices", "bedroom_tv", { ...(await world.home.read("bedroom_tv")), playing: true })
  await say("turn it down")
  assert.equal((await say("the music")).state, "done")
  assert.equal(await level(), 0.35)
  assert.equal((await world.home.read("bedroom_speaker")).playlist, undefined)
  await say("turn it down")
  assert.equal((await say("TV")).state, "done")
  assert.equal(await level("bedroom_tv"), 0.35)
  await say("pause")
  assert.equal((await say("Speaker")).state, "done")
  assert.equal((await world.home.read("bedroom_speaker")).playing, false)
  world.db.put("devices", "bedroom_speaker", { ...(await world.home.read("bedroom_speaker")), playing: true })
  await say("turn it down")
  await say("What is 17 + 3?")
  await say("music")
  assert.equal(world.home.writes, 3)
  await say("quieter")
  clock.advance(121000)
  await say("music")
  assert.equal(world.home.writes, 3)
  await say("quieter")
  await app.receive(world.turn("the music", { room: "Bedroom", thread: "next" }))
  assert.equal(world.home.writes, 3)
  await say("Play music at my usual volume")
  assert.equal((await say("23 percent")).state, "done")
  assert.equal(await level(), 0.23)
  assert.equal((await world.home.read("bedroom_speaker")).playlist, "Evening mix")
})

test("one room answer binds only the preceding command. Verified playback, song changes and named mixes stay on the selected player", async (t) => {
  const { app, world, provider, say, level, clock } = rig(t)
  const ask = (text: string, thread = "main") => app.receive(world.turn(text, { thread }))
  const playing = await ask("What's playing?")
  assert.match(playing.outcome!.text, /Which room/)
  assert.match((await ask("In the kitchen")).outcome!.text, /Morning Light by Summer Days/)
  await ask("Pause the music")
  await ask("Kitchen", "unrelated")
  assert.equal(world.home.writes, 0)
  await ask("Kitchen")
  assert.equal((await world.home.read("kitchen_speaker")).paused, true)
  assert.equal((await world.home.read("bedroom_speaker")).playing, true)
  const calls = provider.calls
  assert.equal((await say("Resume music in the kitchen")).state, "done")
  const input = world.turn("Next song in the kitchen")
  const first = await app.receive(input)
  assert.equal(first.state, "done")
  assert.equal((await app.receive(input)).id, first.id)
  assert.equal(world.home.writes, 3)
  assert.match((await say("What song is playing in the kitchen?")).outcome!.text, /Evening Star/)
  assert.equal((await say("Previous track in the kitchen")).state, "done")
  assert.match((await say("What's playing in the kitchen?")).outcome!.text, /Morning Light/)
  await say("Mute the speaker in the kitchen")
  assert.equal((await world.home.read("kitchen_speaker")).muted, true)
  assert.equal((await say("Skip this track in the kitchen")).state, "failed")
  await say("Unmute the speaker in the kitchen")
  assert.equal((await world.home.read("kitchen_speaker")).muted, false)
  assert.equal((await say("Play the Sunday jazz playlist in the kitchen at 20%")).state, "done")
  assert.equal(await level("kitchen_speaker"), 0.2)
  assert.equal((await world.home.read("kitchen_speaker")).playlist, "lab:sunday-jazz")
  assert.equal((await say("Play the unlisted jazz playlist in the kitchen")).state, "failed")
  assert.equal(provider.calls, calls)
  const count = world.home.writes
  await ask("Pause the music")
  clock.advance(121000)
  await ask("Living room")
  assert.equal(world.home.writes, count)
})
test("a stalled, unavailable, or mismatched player never proves a resume or skip", async (t) => {
  const { world, say } = rig(t)
  world.home.failPlayback = true
  const skip = await say("Skip this track")
  assert.equal(skip.state, "failed")
  assert.doesNotMatch(skip.outcome!.text, /Skipped/)
  world.db.put("devices", "kitchen_speaker", {
    ...(await world.home.read("kitchen_speaker")),
    paused: true,
    playing: false,
  })
  const resume = await say("Resume the kitchen music")
  assert.equal(resume.state, "failed")
  assert.doesNotMatch(resume.outcome!.text, /Playing again/)
  const other = world.home.rooms[2]
  other.player = undefined
  const before = world.home.writes
  assert.equal((await say("Next song in the kitchen")).state, "failed")
  assert.equal(world.home.writes, before)
})
test("Home Assistant checks the exact paused media before a write and the same advancing content afterward", async (t) => {
  const { app, world, clock } = rig(t)
  const { HomeAssistant } = await import("../src/adapters/home-assistant.ts")
  const { Http } = await import("../src/adapters/http.ts")
  const player = "media_player.music",
    room = { name: "Bedroom", lights: [], player }
  let status = "paused",
    reads = 0,
    change = true,
    pos = 9,
    track = "one"
  const writes: string[] = []
  const api = new Http("https://music.invalid", undefined, async (url, request) => {
    if (request.method === "GET") {
      assert.equal(url.pathname, "/api/states/" + player)
      reads++
      if (change && reads === 2) track = "other"
      if (status === "playing") pos++
      return Response.json({
        entity_id: player,
        state: status,
        last_updated: new Date(clock.now()).toISOString(),
        attributes: {
          media_title: track,
          volume_level: 0.2,
          media_position: pos,
          media_artist: "Test Band",
          media_content_id: "queue:1",
          is_volume_muted: false,
        },
      })
    }
    assert.deepEqual(JSON.parse(String(request.body)), { entity_id: player })
    writes.push(url.pathname)
    if (url.pathname.endsWith("media_next_track")) {
      track = "next"
      pos = 0
    }
    status = "playing"
    return Response.json([])
  })
  app.ports.home = new HomeAssistant(api, app.store, [room])
  const ask = (text: string) => app.receive(world.turn(text, { room: room.name }))
  assert.equal((await ask("Resume the music")).state, "failed")
  assert.deepEqual(writes, [])
  assert.equal(app.store.rows("effect").at(-1)?.status, "failed")
  change = false
  assert.equal((await ask("Resume music")).state, "done")
  assert.equal((await ask("Next song")).state, "done")
  assert.match((await ask("What's playing?")).outcome!.text, /next by Test Band/)
  assert.deepEqual(writes, [
    "/api/services/media_player/media_play",
    "/api/services/media_player/media_next_track",
  ])
})
test("named playlists require a player and an unambiguous local name", () => {
  const site = exampleSite(),
    source = { name: "Jazz", id: "library:summer" }
  const room = { ...site.rooms[0], mixes: [source] }
  assert.throws(() => parseSite({ ...site, rooms: [room] }))
  const player = "media_player.studio"
  assert.doesNotThrow(() => parseSite({ ...site, rooms: [{ ...room, player }] }))
  assert.throws(() =>
    parseSite({
      ...site,
      rooms: [{ ...room, player, mixes: [source, { name: "jazz", id: "library:other" }] }],
    }),
  )
})

test("spoken percentages can answer a delivered volume question on the same device or override the level explicitly", async (t) => {
  const { app, world, say, level } = rig(t)
  const ask = "Play music at my usual volume"
  for (const [answer, n] of [
    ["Twenty three percent", 0.23],
    ["22%", 0.22],
    ["twenty-four percent.", 0.24],
  ] as const) {
    assert.match((await say(ask)).outcome!.text, /percentage/)
    assert.equal((await say(answer)).state, "done")
    assert.equal(await level(), n)
  }
  const writes = world.home.writes
  await say(ask)
  await app.receive(world.turn("twenty percent", { room: "Bedroom", device: "elsewhere" }))
  assert.equal(world.home.writes, writes)
  assert.equal((await say("Play music at twenty percent")).state, "done")
  assert.equal(await level(), 0.2)
  assert.equal((await say("Set the volume to thirty five percent")).state, "done")
  assert.equal(await level(), 0.35)
  assert.equal((await say("what's twenty five percent of eight?")).outcome!.text, "2")
})
