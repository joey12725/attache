import { test, type TestContext } from "node:test"
import { lensRow } from "./helpers/lenses.ts"
import assert from "node:assert/strict"
import { generateKeyPairSync, sign } from "node:crypto"
import { execFileSync } from "node:child_process"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fixture } from "../src/fixture/app.ts"
import { exampleSite } from "../src/fixture/site.ts"
import { atomic } from "../src/core/files.ts"
import { lifecycle } from "../src/core/lifecycle.ts"
import {
  ManualClock,
  canonical,
  dateAt,
  hour,
  instant,
  iso,
  key,
  minute,
  requireThat,
} from "../src/core/util.ts"
import { Http } from "../src/adapters/http.ts"
import { MemoryStore } from "../src/adapters/memory-store.ts"
import { readHours, Venues, type HoursFormat } from "../src/surfaces/venues.ts"
import { parseSite } from "../src/ops/site.ts"
import { LiveUpdates, prepareUpdate, updateBytes } from "../src/ops/updates.ts"
import { Manuals } from "../src/tools/knowledge.ts"

const change = "Use the dated source and the confirmed place before choosing a departure time."
const signal = new AbortController().signal
function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "attache-updates-")),
    clock = new ManualClock()
  const rig = fixture(root, { clock, persist: false, auto: false })
  const { app, install } = rig
  t.after(async () => {
    await app.drain()
    rig.close()
    rmSync(root, { recursive: true, force: true })
  })
  const keys = generateKeyPairSync("ed25519"),
    publicKey = Buffer.from(keys.publicKey.export({ format: "jwk" }).x!, "base64url").toString("hex")
  const file = join(root, "next"),
    config = { file, publicKey }
  const site = parseSite({ ...exampleSite(), hoursLens: "venue_hours", updates: config })
  const draft = (sequence = 1, hours: HoursFormat = "iso") => ({
    sequence,
    hours,
    guides: { travel: change },
  })
  const pack = (sequence = 1, hours: HoursFormat = "iso") => {
    const payload = prepareUpdate(site, draft(sequence, hours))
    return { payload, signature: sign(null, updateBytes(payload), keys.privateKey).toString("hex") }
  }
  const stage = (doc = pack()) => atomic(file, JSON.stringify(doc))
  const zone = "America/Menominee",
    date = dateAt(clock.now(), zone)
  const flat = {
    id: "p",
    label: "Studio Nine",
    aliases: [],
    url: "https://studio.invalid/",
    zone,
    checked: clock.now() - minute,
    known: clock.now(),
    date,
    expires: clock.now() + hour,
    complete: true,
    verified: true,
    periods: [{ open: instant(date, "09:00", zone), close: instant(date, "16:00", zone) }],
  }
  const row = {
    ...flat,
    checked: iso(flat.checked),
    known: iso(flat.known),
    expires: iso(flat.expires),
    periods: [{ open: iso(flat.periods[0].open), close: iso(instant(date, "19:00", zone)) }],
  }
  const results = { rows: [row] as unknown[], access: true, requests: 0, before: async () => {} }
  const api = new Http("https://memory.invalid", undefined, async (url, request) => {
    assert.equal(url.pathname, "/v1/lenses/venue_hours/rows")
    assert.equal(url.searchParams.get("limit"), "101")
    assert.equal(request.method ?? "GET", "GET")
    results.requests++
    await results.before()
    return Response.json({
      lens: "venue_hours",
      rows: results.rows.map((x, i) => lensRow("venue_hours", "hours", x, flat.known, i)),
      row_count: results.rows.length,
    })
  })
  const source = new MemoryStore(api, api)
  const hours = (format: HoursFormat) => readHours(source, site.hoursLens!, format)
  const venues = (install.venues = new Venues(async () => [flat], install.selections))
  const ports = {
    store: app.store,
    config,
    site: key(site),
    manuals: install.manuals,
    admit: () => requireThat(results.access, "auth"),
    venues,
    hours,
  }
  const updates = new LiveUpdates(ports)
  const ask = () => app.receive(rig.world.turn("When does Studio Nine close?"))
  return {
    ...rig,
    clock,
    site,
    keys,
    root,
    file,
    draft,
    pack,
    stage,
    ports,
    updates,
    results,
    row,
    flat,
    ask,
  }
}

test("signed operator updates change one read adapter and guide together and restore the last accepted release", async (t) => {
  const { stage, ports, updates, install, ask, results, flat, pack } = setup(t)
  const initial = ports.manuals.revision
  assert.match((await ask()).outcome!.text, /4:00 PM/)
  stage()
  assert.equal(await updates.reload(signal), "activated")
  assert.equal(install.manuals.entries.travel, change)
  assert.notEqual(install.manuals.revision, initial)
  assert.match((await ask()).outcome!.text, /7:00 PM/)
  assert.equal(await updates.reload(signal), "unchanged")
  assert.equal(results.requests, 2)
  const restored = {
    ...ports,
    manuals: new Manuals(),
    venues: new Venues(async () => [], install.selections),
  }
  const boot = new LiveUpdates(restored)
  assert.equal(boot.sequence, 1)
  assert.equal(restored.manuals.entries.travel, change)
  assert.equal((await restored.venues.read(signal)).length, 1)
  results.rows = [flat]
  stage(pack(2, "milliseconds"))
  await updates.reload(signal)
  assert.match((await ask()).outcome!.text, /4:00 PM/)
  stage()
  await assert.rejects(updates.reload(signal))
  assert.equal(updates.sequence, 2)
})

test("changed bytes, another installation, unsafe permissions, revoked authority and stale probes preserve both old routes", async (t) => {
  const { pack, stage, updates, ports, results, row, file, site } = setup(t)
  const revision = ports.manuals.revision
  const altered = pack()
  altered.payload.guides.travel = change + " Another sentence."
  stage(altered)
  await assert.rejects(updates.reload(signal))
  const elsewhere = pack()
  elsewhere.payload.site = key("different")
  stage(elsewhere)
  await assert.rejects(updates.reload(signal))
  stage()
  chmodSync(file, 0o644)
  await assert.rejects(updates.reload(signal))
  assert.equal(results.requests, 0)
  stage()
  assert.throws(() =>
    prepareUpdate(site, { sequence: 1, guides: {}, hours: "iso", url: "https://external.invalid" }),
  )
  assert.throws(() => prepareUpdate(site, { sequence: 1, guides: { home: "Use it" }, hours: "iso" }))
  for (const rows of [
    [],
    [row, row],
    [{ ...row, complete: false }],
    [{ ...row, periods: [{ open: row.checked, close: row.checked }] }],
    [{ ...row, expires: row.checked }],
  ]) {
    results.rows = rows
    await assert.rejects(updates.reload(signal))
  }
  results.rows = [row]
  results.before = async () => {
    results.access = false
  }
  await assert.rejects(updates.reload(signal))
  results.access = true
  results.before = async () => {
    stage(pack(2))
  }
  await assert.rejects(updates.reload(signal))
  assert.equal(ports.manuals.revision, revision)
  assert.equal(ports.venues.revision, "initial")
  assert.equal(ports.store.rows("approved-update").length, 0)
})

test("an older in-flight read retries with the new decoder, and queued answers from the superseded reader cannot escape", async (t) => {
  const { stage, ports, updates, world, ask, flat, clock, app } = setup(t)
  world.transport.drop = 1
  const pending = await ask()
  assert.equal(pending.state, "delivering")
  const start = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>()
  ports.venues.read = async () => {
    start.resolve()
    await resume.promise
    return [flat]
  }
  const reading = ask()
  await start.promise
  stage()
  await updates.reload(signal)
  resume.resolve()
  assert.match((await reading).outcome!.text, /7:00 PM/)
  clock.advance(16_000)
  await app.tick()
  assert.doesNotMatch(
    world.transport
      .messages(pending.id)
      .map((m) => m.text)
      .join(" "),
    /4:00 PM/,
  )
})

test("a guide-only activation works on SIGHUP and shutdown cancels a later probe before it can commit", async (t) => {
  const { app, updates, ports, results, stage, pack } = setup(t)
  stage(pack(1, "milliseconds"))
  const accepted = Promise.withResolvers<void>(),
    probe = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>()
  const prior = process.listenerCount("SIGHUP")
  const service = await lifecycle({
    runtime: app,
    port: 0,
    poll: async () => {},
    close: () => {},
    reload: async (signal) => {
      const result = await updates.reload(signal)
      accepted.resolve()
      return result
    },
  })
  t.after(async () => {
    await service.shutdown()
  })
  process.emit("SIGHUP", "SIGHUP")
  await accepted.promise
  assert.equal(ports.manuals.entries.travel, change)
  assert.equal(results.requests, 0)
  stage(pack(2))
  results.before = async () => {
    probe.resolve()
    await resume.promise
  }
  process.emit("SIGHUP", "SIGHUP")
  await probe.promise
  const stopping = service.shutdown()
  resume.resolve()
  assert.equal(await stopping, true)
  assert.equal(updates.sequence, 1)
  assert.equal(process.listenerCount("SIGHUP"), prior)
})

test("offline operator utility uses a detached signature and never receives a private key", (t) => {
  const { site, root, keys, draft, pack } = setup(t)
  const path = (name: string) => join(root, name)
  atomic(path("site"), JSON.stringify(site))
  atomic(path("draft"), JSON.stringify(draft()))
  writeFileSync(path("public"), keys.publicKey.export({ type: "spki", format: "pem" }))
  const run = (cmd: string, ...names: string[]) =>
    execFileSync(process.execPath, ["tools/updates.ts", cmd, ...names.map(path)], {
      encoding: "utf8",
      env: { ...process.env, ATTACHE_SITE_FILE: path("site") },
      stdio: "pipe",
    }).trim()
  assert.equal(run("public", "public"), site.updates!.publicKey)
  const prepared = JSON.parse(run("prepare", "draft", "payload"))
  writeFileSync(path("sig"), sign(null, readFileSync(path("payload")), keys.privateKey))
  const sealed = run("seal", "payload", "sig", "approved")
  assert.equal(sealed, run("inspect", "approved"))
  assert.equal(JSON.parse(sealed).digest, prepared.digest)
  assert.equal(readFileSync(path("approved"), "utf8").trim(), canonical(pack()))
  assert.doesNotMatch(sealed, /departure|PRIVATE KEY/)
  assert.throws(() => run("seal", "payload", "sig", "approved"))
})
