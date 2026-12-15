import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fixture } from "../src/fixture/app.ts"
import { exampleSite } from "../src/fixture/site.ts"
import { parseSite } from "../src/ops/site.ts"
import { ManualClock, minute, token } from "../src/core/util.ts"
import { serve } from "../src/core/server.ts"
import { rendered, type DisplayDelivery } from "../src/surfaces/display.ts"
import type { Client } from "../src/surfaces/jobs.ts"
import type { Input } from "../src/core/types.ts"

const client = (id: string): Client => ({ id, role: "display", environment: "fixture", project: "personal" })
const desktop = client("monitor"),
  glasses = client("frame"),
  phone = client("handset")
const entries = [
  { id: "a", label: "First stop", url: "https://example.invalid/first" },
  { id: "b", label: "Second stop", url: "https://example.invalid/second" },
]
function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "attache-screen-")),
    clock = new ManualClock()
  const f = fixture(dir, { clock, persist: false })
  t.after(() => {
    f.close()
    rmSync(dir, { force: true, recursive: true })
  })
  const screens = f.install.screens
  screens.bindings = {
    monitor: { kind: "desktop" },
    handset: { kind: "phone" },
    frame: { kind: "glasses", voice: "ray" },
  }
  delete f.install.wiring.lookup!.save
  const screen = (revision: number, selected?: number) =>
    screens.publish(glasses, { items: entries, revision, at: clock.now(), selected })
  const speak = (text: string, more: Partial<Input> = {}) =>
    f.app.receive(
      f.world.turn(text, { source: "glasses", venue: "ray", device: "ray", consent: true, ...more }),
    )
  return { ...f, clock, screens, screen, speak }
}
test("open two on glasses activates the observed second item. Save keeps its exact source and revision", async (t) => {
  const { screen, speak, world, clock } = setup(t)
  const s = screen(6, 1)
  const a = await speak("Open two.")
  assert.equal(a.outcome?.url, entries[1].url)
  assert.equal(a.state, "done")
  assert.equal((await speak("Save that one.")).state, "done")
  const row = world.db
    .rows<{ content: string; kind: string; attributes: Record<string, unknown> }>("memory")
    .find((x) => x.data.kind === "note")?.data
  assert.equal(row?.content, "Second stop\n" + entries[1].url)
  assert.equal(row?.attributes.source, s.ref)
  assert.equal(row?.attributes.revision, 6)
  clock.advance(5)
  screen(7)
  assert.equal((await speak("Save that.")).state, "failed")
  assert.throws(() => screen(6))
  assert.equal((await speak("Open three")).state, "failed")
  clock.advance(4 * minute)
  assert.equal((await speak("Open one")).state, "failed")
})
test("view evidence stays on the bound glasses and expires. Displays cannot act as owners or pass a secret URL", async (t) => {
  const { screens, speak, clock, store } = setup(t)
  const frame = { revision: 1, at: clock.now(), items: [], view: { entrance: "Through the arcade" } }
  assert.throws(() => screens.publish({ ...glasses, role: "device" }, frame))
  assert.throws(() => screens.publish(desktop, frame))
  screens.publish(glasses, frame)
  assert.equal((await speak("Which way is the entrance?")).outcome?.text, "Through the arcade")
  assert.equal((await speak("Which way is the entrance?", { device: "other" })).state, "failed")
  assert.equal((await speak("Send that to my desktop")).state, "failed")
  assert.equal(store.rows("display").length, 0)
  for (const url of [
    "http://site.invalid",
    "javascript:void(0)",
    "https://site.invalid/item?signature=example",
    "https://site.invalid/item#state",
  ]) {
    assert.throws(() =>
      screens.publish(phone, { revision: 2, at: clock.now(), items: [{ ...entries[1], url }] }),
    )
  }
  clock.advance(minute)
  assert.equal((await speak("Which way is the entrance?")).state, "failed")
  store.maintain()
  assert.equal(store.rows("screen").length, 0)
})
test("a stale frame between the first send and recovery never replays a link to the old selection", async (t) => {
  const { screens, world, app, clock, screen, speak } = setup(t)
  screen(1, 1)
  world.transport.drop = 1
  const r = await speak("Open two")
  assert.equal(r.state, "delivering")
  clock.advance(minute)
  screen(2, 1)
  await app.tick(true)
  assert.equal(app.inbox.get(r.id)?.state, "failed")
  assert.equal(
    world.transport.messages(r.id).some((x) => x.text.includes("example.invalid")),
    false,
  )
  assert.equal(screens.next(desktop).item, null)
})
test("an exact reply beats the newer screen. Unknown and superseded replies never silently fall through", async (t) => {
  const { clock, screen, speak, world, app, store } = setup(t)
  screen(1, 2)
  const r = await speak("Open one")
  const delivered = world.db
    .rows<{ delivery: { remote: string } }>("delivered", { group: r.id })
    .find((x) => x.data.delivery.remote)?.data.delivery
  assert.ok(delivered)
  const reply = { venue: "owner-dm", message: delivered.remote }
  clock.advance(1)
  const ask = (message: string) => app.receive(world.turn("Save that", { reply: { ...reply, message } }))
  assert.equal((await ask("unknown")).state, "failed")
  const a = await ask(reply.message)
  assert.equal(a.state, "done")
  assert.ok(store.rows("memory-receipt").length)
  screen(2, 2)
  assert.equal((await ask(reply.message)).state, "failed")
})
test("only one authenticated display receives a card. Incorrect readbacks and duplicate opens cannot confirm delivery", async (t) => {
  const { screens, screen, speak, install, world, app } = setup(t)
  const clients = [glasses, desktop, phone],
    keys = new Map(clients.map((c) => [c.id, token()]))
  const server = serve({
    jobs: install.jobs,
    clients,
    credentials: async (ref) => keys.get(ref)!,
    readiness: () => ({ ok: true, mode: "fixture", gaps: [] }),
    service: async (path, body, c) => screens.api(path, body, c),
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/v1/"
  const post = async (c: Client, path: string, body: unknown = {}) =>
    fetch(base + path, {
      method: "POST",
      headers: { "x-attache-client": c.id, authorization: "Bearer " + keys.get(c.id) },
      body: JSON.stringify(body),
    })
  assert.equal((await post(desktop, "jobs", { id: "x", session: "x", text: "3+7" })).status, 403)
  screen(2, 2)
  assert.equal((await speak("Show that on my desktop", { audience: "shared" })).state, "failed")
  const input = world.turn("Send that to my desktop")
  const pending = app.receive(input)
  assert.deepEqual(await (await post(phone, "device/next")).json(), { item: null })
  const data = (await (await post(desktop, "device/next")).json()) as { item: DisplayDelivery }
  assert.ok(data.item)
  assert.deepEqual(data.item.card, { label: entries[1].label, url: entries[1].url })
  assert.deepEqual(await (await post(desktop, "device/next")).json(), { item: null })
  const r = rendered(data.item, data.item.card)
  assert.equal((await post(phone, "device/rendered", r)).status, 403)
  assert.equal(
    (await post(desktop, "device/rendered", rendered(data.item, { ...data.item.card, label: "wrong" })))
      .status,
    403,
  )
  assert.equal((await post(desktop, "device/rendered", r)).status, 200)
  const done = await pending
  assert.equal(done.state, "done")
  assert.equal(done.outcome?.text, "Shown on your desktop.")
  assert.equal((await post(desktop, "device/rendered", r)).status, 200)
  await app.receive(input)
  assert.deepEqual(await (await post(desktop, "device/next")).json(), { item: null })
})
test("changed selections fail a pending handoff before any bytes leave for the destination", async (t) => {
  const { screens, screen, speak } = setup(t)
  screen(10, 2)
  const r = speak("Send that to my desktop")
  await new Promise<void>((resolve) => setImmediate(resolve))
  screen(11, 1)
  assert.equal(screens.next(desktop).item, null)
  assert.equal((await r).state, "failed")
})
test("display and job credentials cannot be interchanged, one display per named destination", () => {
  const s = exampleSite()
  s.clients.push(desktop, phone)
  for (const c of [desktop, phone]) s.secrets.files["client." + c.id] = "/unbound/" + c.id
  const site = { ...s, displays: { monitor: { kind: "desktop" }, handset: { kind: "phone" } } }
  assert.doesNotThrow(() => parseSite(site))
  assert.throws(() => parseSite({ ...site, displays: { ...site.displays, device: { kind: "desktop" } } }))
  assert.throws(() => parseSite({ ...site, displays: { ...site.displays, handset: { kind: "desktop" } } }))
})
