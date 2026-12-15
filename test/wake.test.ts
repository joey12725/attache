import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fixture } from "../src/fixture/app.ts"
import { Http } from "../src/adapters/http.ts"
import { defaultAlarmEntities as E, HomeAssistantAlarm, Launcher } from "../src/adapters/wake.ts"
import { ManualClock, dateAt, hour, iso, sha, minute } from "../src/core/util.ts"
import { HomeAssistant } from "../src/adapters/home-assistant.ts"
import type { Grant } from "../src/core/types.ts"

const zone = "America/Menominee"
// The example Home Assistant names the alarm uses by default.
const slot = E.oneOffHelper.replace(/^input_boolean\./, "")
const service = (script: string) => "/api/services/" + script.replace(/^script\./, "script/")
const applyName = E.applyScript.replace(/^script\./, "")
const signal = new AbortController().signal
function simulated(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "attache-wake-"))
  const clock = new ManualClock(Date.parse("2026-12-14T12:00:00Z"))
  const app = fixture(root, { clock, persist: false })
  t.after(() => {
    app.close()
    rmSync(root, { recursive: true, force: true })
  })
  const state = {
    at: clock.now() - hour,
    enabled: false,
    mode: "Harsh",
    active: true,
    ringing: false,
    tv: "off",
    title: "",
    position: 0,
    frames: 0,
    plays: 0,
    file: "",
    media: Buffer.alloc(0),
    lost: false,
    modeError: "",
    afterSchedule: (): void => {},
  }
  const effects: string[] = []
  const api = new Http("https://ha.invalid", undefined, async (url, options) => {
    const path = url.pathname
    if (path === "/media/local/" + state.file && state.file) return new Response(state.media)
    if (path.startsWith("/api/states/")) {
      const id = path.slice("/api/states/".length)
      const entity = (value: string, attributes: object = {}) =>
        Response.json({ entity_id: id, state: value, last_updated: iso(clock.now()), attributes })
      switch (id) {
        case "input_datetime." + slot + "_at":
          return entity("2026-12-14 06:00:00", { timestamp: state.at / 1000 })
        case "input_boolean." + slot + "_enabled":
          return entity(state.enabled ? "on" : "off")
        case E.activeHelper:
          return entity(state.active ? "on" : "off")
        case E.modeEntity:
          return entity(state.mode)
        case "media_player.clock":
          return entity(state.ringing ? "playing" : "idle", {
            media_content_id: "/local/" + E.soundFile,
            volume_level: 0.2,
          })
        case "media_player.tv":
          return entity(state.tv)
        case "sensor.tv_launcher_bedroom": {
          if (!state.plays) return entity("idle")
          clock.advance(15000)
          return entity("media", {
            media_state: "playing",
            media_duration: 180,
            media_video_frames: (state.frames += 350),
            media_kind: "video",
            media_position: (state.position += 15),
            media_title: state.title,
          })
        }
      }
      throw Error("Unexpected state read")
    }
    effects.push(path)
    if (options.body instanceof FormData) {
      const value = options.body.get("file") as File
      state.media = Buffer.from(await value.arrayBuffer())
      state.file = value.name
      return Response.json({
        media_content_id: String(options.body.get("media_content_id")) + "/" + value.name,
      })
    }
    const payload = JSON.parse(String(options.body))
    switch (path) {
      case service(E.applyScript):
        state.at = Date.parse(payload.alarm_at)
        state.enabled = true
        state.afterSchedule()
        if (state.lost) throw Error("dropped acknowledgment")
        break
      case "/api/services/input_boolean/turn_off":
        state.enabled = false
        break
      case "/api/services/select/select_option":
        if (state.modeError === "failed") return new Response(null, { status: 503 })
        state.mode = payload.option
        if (state.modeError === "lost") throw Error("dropped mode response")
        break
      case service(E.soundPlayScript):
        state.ringing = true
        break
      case "/api/services/script/tv_launcher_play_media":
        assert.equal(payload.room, "bedroom")
        assert.equal(payload.cleanup, true)
        assert.equal(payload.media.media_content_id, "media-source://media_source/local/" + state.file)
        state.title = payload.title
        state.plays++
        break
      default:
        throw Error("Unexpected service")
    }
    return Response.json([])
  })
  const clockPort = new HomeAssistantAlarm(api, app.store, zone, "media_player.clock")
  const tv = new Launcher(api, app.store, clockPort, {
    target: "bedroom",
    root,
    narrator: () => ({
      identity: "fake",
      record: async () => {
        throw Error("unexpected call")
      },
    }),
    armed: async () => state.active,
    render: async (b) => {
      const body = Buffer.alloc(512, 17),
        path = join(root, "video.mp4")
      writeFileSync(path, body)
      return {
        path,
        hash: sha(body),
        length: 180,
        timeline: b.items.map((_, i) => ({ start: i * 10, end: (i + 1) * 10 })),
      }
    },
  })
  app.install.morning!.ports = { ...app.reports, tv }
  return { app, clock, state, effects, api, clockPort, tv }
}
test("one-off alarm reconciles a dropped reply and protects an independently changed wake", async (t) => {
  const { clock, clockPort, state, effects } = simulated(t)
  const a = { id: "wake", device: "clock", zone, at: clock.now() + hour, gentle: false, second: false }
  state.lost = true
  await assert.rejects(clockPort.schedule(a, signal))
  assert.deepEqual(await clockPort.inspect(a.id, signal), a)
  await clockPort.schedule(a, signal)
  assert.equal(effects.length, 1)
  state.at += hour
  assert.equal(await clockPort.inspect(a.id, signal), undefined)
  await assert.rejects(clockPort.cancel(a.id, signal))
  await assert.rejects(clockPort.schedule({ ...a, id: "different" }, signal))
  assert.equal(effects.length, 1)
})
test("gentle mode readback, dated clock fallback and stop hold", async (t) => {
  const { clock, clockPort, state } = simulated(t)
  const a = { id: "wake", device: "clock", zone, at: clock.now() + hour, gentle: true, second: false }
  await clockPort.schedule(a, signal)
  assert.equal(state.mode, "Gentle")
  await clockPort.cancel(a.id, signal)
  assert.equal(state.enabled, false)
  const date = dateAt(clock.now(), zone)
  state.active = false
  await assert.rejects(clockPort.fallback(date, signal))
  assert.equal(state.ringing, false)
  state.active = true
  assert.equal((await clockPort.fallback(date, signal)).ringing, true)
})
test("Launcher checks the upload, room, duration, frames and progressing playback before credit", async (t) => {
  const { app, tv, state } = simulated(t)
  const morning = app.install.morning!
  const { report, status } = await morning.run({ alarm: true })
  assert.ok(status.video && status.playing && !status.fallback)
  assert.equal(state.plays, 1)
  await morning.alarm()
  assert.equal(state.plays, 1)
  state.media[0]++
  assert.equal(await tv.inspect(report.id, signal), undefined)
  await assert.rejects(tv.observe("living_room", signal))
})
test("an unavailable or already-off television receives no toggle", async (t) => {
  const { app, state, api, effects } = simulated(t)
  const ha = new HomeAssistant(api, app.store, [{ name: "Bedroom", lights: [], tv: "media_player.tv" }])
  const op = { capability: "device" as const, action: "tv", args: { on: false }, target: "media_player.tv" }
  await ha.commit("a", op, {} as Grant, signal)
  state.tv = "unavailable"
  await assert.rejects(ha.commit("b", op, {} as Grant, signal))
  assert.deepEqual(effects, [])
})

test("exact alarm corrections keep one physical wake, reconcile a lost service response and support a verified cancellation", async (t) => {
  const { app, clock, state, effects, clockPort } = simulated(t)
  app.install.wiring.alarms = clockPort
  const ask = (text: string) => app.app.receive(app.world.turn(text))
  const first = await ask("Set a gentle alarm for 7 am tomorrow")
  assert.equal(first.state, "done")
  assert.equal(state.mode, "Gentle")
  assert.equal(state.at, clock.now() + 25 * hour)
  const invalid = await ask("Actually, 47:30 am")
  assert.equal(invalid.state, "failed")
  assert.match(invalid.outcome!.text, /left the existing schedule alone/i)
  assert.equal(state.at, clock.now() + 25 * hour)
  state.lost = true
  const second = await ask("Make it 8:15 am instead")
  assert.equal(second.id, first.id)
  assert.equal(second.state, "done")
  assert.equal(state.at, clock.now() + 26.25 * hour)
  assert.equal(state.mode, "Gentle")
  assert.equal(effects.filter((e) => e.endsWith(applyName)).length, 2)
  assert.equal(effects.filter((e) => e.endsWith("turn_off")).length, 0)
  const cancelled = await ask("Cancel my alarm")
  assert.equal(cancelled.state, "done")
  assert.equal(state.enabled, false)
  assert.equal((await ask("Cancel my alarm")).state, "failed")
  assert.equal(effects.filter((e) => e.endsWith("turn_off")).length, 1)
})
test("when someone else changes the clock even an explicit correction and cancellation both preserve the actual setting", async (t) => {
  const { app, clock, state, effects, clockPort } = simulated(t)
  app.install.wiring.alarms = clockPort
  const ask = (text: string) => app.app.receive(app.world.turn(text))
  assert.equal((await ask("Wake me at 7 am")).state, "done")
  state.at = clock.now() + 2 * hour
  assert.equal((await ask("8:30 am*")).state, "failed")
  assert.equal((await ask("Cancel my alarm")).state, "failed")
  assert.equal(state.enabled, true)
  assert.equal(state.at, clock.now() + 2 * hour)
  assert.equal(effects.length, 1)
})

test("a lost reply on either or both alarm steps can finish a gentle wake without reapplying the time", async (t) => {
  for (const modeError of ["", "lost"]) {
    const { app, clockPort, state, effects, clock } = simulated(t)
    app.install.wiring.alarms = clockPort
    state.lost = true
    state.modeError = modeError
    const input = app.world.turn("Set a gentle alarm for 7 am tomorrow")
    const result = await app.app.receive(input)
    assert.equal(result.state, "done")
    assert.match(result.outcome!.text, /Gentle alarm set for.+7:00 AM/)
    await app.app.receive(input)
    assert.equal(state.at, clock.now() + 25 * hour)
    assert.equal(state.mode, "Gentle")
    assert.deepEqual(
      effects.map((p) => p.split("/").pop()),
      [applyName, "select_option"],
    )
  }
})
test("a verified time survives a mode outage with an honest partial answer and one cancellable alarm", async (t) => {
  const { app, clockPort, state, effects, clock } = simulated(t)
  app.install.wiring.alarms = clockPort
  state.modeError = "failed"
  const result = await app.app.receive(app.world.turn("Set a gentle alarm for 7 am tomorrow"))
  assert.equal(result.state, "failed")
  assert.match(result.outcome!.text, /alarm is set for.+7:00 AM.+couldn’t verify gentle mode/)
  assert.ok(state.enabled)
  assert.equal(state.at, clock.now() + 25 * hour)
  assert.equal(state.mode, "Harsh")
  assert.equal((await app.app.receive(app.world.turn("Cancel the alarm"))).state, "done")
  assert.equal(state.enabled, false)
  assert.deepEqual(
    effects.map((p) => p.split("/").pop()),
    [applyName, "select_option", "turn_off"],
  )
})
test("a foreign change during a dropped response prevents mode changes and never takes ownership of another wake", async (t) => {
  const { app, clockPort, state, effects, clock } = simulated(t)
  app.install.wiring.alarms = clockPort
  state.lost = true
  state.afterSchedule = () => {
    state.at = clock.now() + 30 * minute
  }
  const result = await app.app.receive(app.world.turn("Set a gentle alarm for 7 am tomorrow"))
  assert.equal(result.state, "failed")
  assert.equal(state.at, clock.now() + 30 * minute)
  assert.equal(app.store.rows("clock-armed").length, 0)
  assert.equal(state.mode, "Harsh")
  assert.equal(effects.length, 1)
})
