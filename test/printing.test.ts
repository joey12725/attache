import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, existsSync, rmSync, symlinkSync, statSync } from "node:fs"
import { join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { setTimeout as pause } from "node:timers/promises"
import { fixture } from "../src/fixture/app.ts"
import { ManualClock, day, minute, sha, iso, token } from "../src/core/util.ts"
import { Http } from "../src/adapters/http.ts"
import { Printer } from "../src/adapters/printers.ts"
import { Discord, DiscordRest } from "../src/surfaces/discord.ts"
import { Gateway } from "../src/surfaces/gateway.ts"
import { hardwareForm, type Confirmation, type PrinterPort, type PrinterState } from "../src/work/printing.ts"
import type { Input } from "../src/core/types.ts"

const body = Buffer.from("; synthetic fixture, no physical instructions\n")
const jpeg = Buffer.from([0xff, 0xd8, ...Array(80).fill(0), 0xff, 0xd9])
const form = {
  mode: "form",
  message: "Check that the bed is clear.",
  requestedSchema: {
    type: "object",
    properties: {
      bed_clear: { type: "boolean", title: "Bed clear" },
      hardware_confirmed: { type: "boolean", title: "Nozzle and filament confirmed" },
    },
    required: ["bed_clear", "hardware_confirmed"],
  },
}
const intent = "Print this on K2 in white PLA from slot A1"
function setup(t: TestContext, persist = false) {
  const dir = mkdtempSync(join(tmpdir(), "attache-print-")),
    clock = new ManualClock()
  let f = fixture(dir, { clock, persist })
  t.after(async () => {
    await f.app.drain()
    f.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const device = {
    pictureAge: 0,
    badSHA: false,
    loaded: true,
    idle: true,
    starts: 0,
    prepares: 0,
    forms: 0,
    real: form as unknown,
    state: { target: "K2", state: "idle", checked: clock.now() } as PrinterState,
  }
  const port: PrinterPort = {
    target: "K2",
    status: async () => ({ ...device.state, checked: clock.now() }),
    camera: async () => ({ at: clock.now() - device.pictureAge, type: "image/jpeg", bytes: jpeg }),
    prepare: async (file, slot, color) => ({
      id: "p" + ++device.prepares,
      target: "K2",
      fileSHA: device.badSHA ? sha("other") : sha(file),
      material: "PLA",
      slot,
      color,
      at: clock.now(),
      expires: clock.now() + 30 * minute,
      grams: 11,
      seconds: 720,
    }),
    recheck: async () => ({
      at: clock.now(),
      idle: device.idle,
      loaded: device.loaded,
      sha: device.badSHA ? sha("other") : sha(body),
    }),
    dispatch: async (_p, ask, s) => {
      device.forms++
      const answer = await ask(device.real, s)
      if (answer?.bed_clear && answer.hardware_confirmed && !s.aborted) device.starts++
    },
  }
  f.install.printing.port = port
  const upload = (extra: Partial<Input> = {}) => {
    const msg = f.world.turn(intent, { thread: undefined, ...extra })
    msg.media = [
      f.install.vault.put(body, {
        name: "hook.gcode",
        message: msg.message,
        type: "application/octet-stream",
        revision: 1,
        actor: msg.actor,
      }),
    ]
    return msg
  }
  const waiting = async () => {
    for (let i = 0; i < 500; i++) {
      const item = f.store.rows<Confirmation>("print-form").find((x) => f.install.printing.sessions.has(x.id))
      if (item?.data.remote) return item.data
      if (!f.install.printing.active.size) break
      await pause(10)
    }
    assert.fail("Expected a delivered printer form")
  }
  const answer = (h: Confirmation, yes = true) =>
    f.install.printing.answer(h.id, h.owner, h.venue, h.remote!, "button-event", yes)
  const done = async (id: string) => {
    await f.install.printing.active.get(id)?.pending
    return f.app.inbox.get(id)!
  }
  const reboot = async () => {
    await f.app.drain()
    f.close()
    f = fixture(dir, { clock, persist })
    f.install.printing.port = port
    await f.install.poll(true)
    return f
  }
  return { ...f, dir, device, clock, port, upload, waiting, answer, done, reboot }
}
test("one delayed hardware check, one start, independent matching progress and no second approval on retry", async (t) => {
  const { app, world, device, upload, waiting, answer, clock, done, install } = setup(t)
  const command = upload(),
    r = await app.receive(command),
    ask = await waiting()
  assert.equal(r.state, "waiting")
  assert.equal(device.starts, 0)
  const sent = world.transport.messages(r.id)
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /Nozzle and filament confirmed/)
  assert.equal(sent[0].media[0].digest, sha(jpeg))
  assert.equal((await app.receive(world.turn("2 + 2"))).state, "done")
  assert.equal(install.printing.answer(ask.id, "other", ask.venue, ask.remote!, "other", true), false)
  assert.equal(install.printing.answer(ask.id, ask.owner, ask.venue, "different", "other", true), false)
  clock.advance(15 * minute)
  device.state = {
    ...device.state,
    fileSHA: sha(body),
    job: "new",
    state: "printing",
    progress: 0.1,
    started: clock.now(),
  }
  assert.equal(answer(ask), true)
  assert.equal(answer(ask), false)
  const result = await done(r.id)
  assert.equal(result.state, "done")
  assert.match(result.outcome!.text, /verified progress/)
  await app.receive(command)
  assert.deepEqual([device.starts, device.forms, device.prepares], [1, 1, 1])
  const edit = upload({ message: command.message, revision: 2 })
  assert.equal((await app.receive(edit)).state, "failed")
  assert.equal(device.starts, 1)
})
test("expired, declined, changed and cancelled hardware checks cannot authorize physical actions", async (t) => {
  for (const reason of ["expired", "decline", "material", "file", "busy", "cancel"]) {
    await t.test(reason, async (t) => {
      const { device, app, upload, waiting, answer, clock, done, install } = setup(t)
      const r = await app.receive(upload()),
        ask = await waiting()
      if (reason === "material") device.loaded = false
      if (reason === "file") device.badSHA = true
      if (reason === "busy") device.idle = false
      if (reason === "expired") clock.advance(20 * minute)
      if (reason === "cancel") app.stop(r.id)
      assert.equal(answer(ask, reason !== "decline"), !["expired", "cancel"].includes(reason))
      if (reason === "expired") {
        await install.poll()
      }
      const result = await done(r.id)
      assert.equal(result.state, reason === "cancel" ? "cancelled" : "failed")
      assert.equal(device.starts, 0)
      if (reason !== "cancel") assert.equal(result.outcome?.media?.[0]?.digest, sha(body))
    })
  }
})
test("printer status and camera are private. Missing, stale or unsupported evidence cannot lead to a form", async (t) => {
  const { device, app, world, upload, done } = setup(t)
  assert.deepEqual(
    (await app.receive(world.turn("Show me the printer bed"))).outcome?.media?.map((m) => m.digest),
    [sha(jpeg)],
  )
  assert.match((await app.receive(world.turn("K2 status"))).outcome!.text, /K2 · idle/)
  assert.equal((await app.receive(world.turn("show the K2 bed", { audience: "shared" }))).state, "failed")
  await assert.rejects(app.receive(upload({ direct: false })), /auth/)
  for (const input of [
    upload({ audience: "shared" }),
    upload({ text: intent.replace("K2", "A1") }),
    world.turn(intent),
  ]) {
    assert.equal((await app.receive(input)).state, "failed")
  }
  assert.equal(device.prepares, 0)
  device.badSHA = true
  assert.equal((await app.receive(upload())).state, "failed")
  device.badSHA = false
  device.pictureAge = 16_000
  assert.equal((await done((await app.receive(upload())).id)).state, "failed")
  device.pictureAge = 0
  for (const q of [
    { ...form, message: "Payment token" },
    { ...form, mode: "url" },
    { ...form, requestedSchema: { ...form.requestedSchema, required: ["unknown"] } },
    {
      ...form,
      requestedSchema: {
        ...form.requestedSchema,
        properties: { bed_clear: { type: "string" } },
        required: ["bed_clear"],
      },
    },
  ]) {
    assert.equal(hardwareForm.safeParse(q).success, false)
    device.real = q
    assert.equal((await done((await app.receive(upload())).id)).state, "failed")
  }
  assert.equal(device.starts, 0)
})
test("a restart while the owner is away preserves the file, invalidates the old form and never resubmits", async (t) => {
  const { app, upload, waiting, device, reboot, answer } = setup(t, true)
  const r = await app.receive(upload()),
    ask = await waiting()
  const next = await reboot()
  assert.equal(answer(ask), false)
  assert.equal(next.app.inbox.get(r.id)?.state, "failed")
  assert.equal(next.app.inbox.get(r.id)?.outcome?.media?.[0]?.digest, sha(body))
  assert.deepEqual([device.forms, device.starts], [1, 0])
})
test("a disconnected start waits for matching progress across restart and rejects an older job with the same file", async (t) => {
  const { app, device, upload, waiting, answer, done, reboot, clock } = setup(t, true)
  const r = await app.receive(upload()),
    ask = await waiting()
  device.state = {
    ...device.state,
    fileSHA: sha(body),
    job: "old",
    started: clock.now() - minute,
    state: "complete",
    progress: 100,
  }
  assert.equal(answer(ask), true)
  assert.equal((await done(r.id)).state, "waiting")
  const next = await reboot()
  for (const values of [
    { progress: 0, job: "fresh", state: "printing", plan: "p1" },
    { progress: 20, plan: "other" },
    { plan: "p1", fileSHA: sha("wrong") },
  ] as const) {
    Object.assign(device.state, values)
    clock.advance(minute)
    await next.install.poll()
    assert.equal(next.app.inbox.get(r.id)?.state, "waiting")
  }
  Object.assign(device.state, { fileSHA: sha(body), progress: 20 })
  clock.advance(minute)
  await next.install.poll()
  assert.equal(next.app.inbox.get(r.id)?.state, "done")
  assert.deepEqual([device.forms, device.starts], [1, 1])
})

function processPrinter(f: ReturnType<typeof setup>) {
  const { dir, clock, store, install } = f
  let admitted = true
  function executable(role: string) {
    const path = join(dir, role)
    const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'"
    writeFileSync(
      path,
      "#!/bin/sh\nexec " +
        [process.execPath, resolve("test/fixtures/printer-mcp.mjs"), dir, role, String(clock.now())]
          .map(quote)
          .join(" ") +
        "\n",
      { mode: 0o700 },
    )
    return path
  }
  const home = new Http("https://example.invalid", undefined, async (url, init) => {
    assert.equal(url.pathname, "/api/camera_proxy/camera.printer")
    assert.equal(init.method, "GET")
    return new Response(new Uint8Array(jpeg), {
      headers: {
        "Content-Type": "image/jpeg",
        Date: new Date(clock.now()).toUTCString(),
        "Last-Modified": new Date(clock.now()).toUTCString(),
      },
    })
  })
  const printer = new Printer(
    {
      target: "K2",
      staging: dir,
      status: executable("status"),
      filament: executable("filament"),
      cfs: executable("cfs"),
      camera: "camera.printer",
    },
    home,
    store,
    () => {
      if (!admitted) throw Error("closed")
    },
  )
  install.printing.port = printer
  return {
    printer,
    close: () => {
      admitted = false
    },
    file: join(dir, sha(body) + ".gcode"),
    active: join(dir, "started"),
  }
}

test("stdio CFS form travels to a verified Discord DM with its current photo and back once, then reads the job separately", async (t) => {
  const f = setup(t),
    { app, clock, install, store, waiting, upload, done } = f
  const { printer, file, active } = processPrinter(f)
  const cfg = {
    owner: "1",
    bot: "2",
    guild: "3",
    dm: "4",
    free: ["5"],
    private: [],
    mention: [],
    mentionThread: false,
  }
  app.settings.privateVenue = cfg.dm
  const callbacks: number[] = []
  let published: any
  const api = new Http("https://discord.invalid", undefined, async (url, init) => {
    if (url.pathname.startsWith("/interactions/")) {
      const body = JSON.parse(String(init.body))
      callbacks.push(body.type)
      if (body.type === 7) assert.deepEqual(body.data.components, [])
      return new Response(null, { status: 204 })
    }
    if (init.method === "POST") {
      assert.ok(init.body instanceof FormData)
      const data = JSON.parse(String(init.body.get("payload_json")))
      const picture = init.body.get("files[0]") as File
      assert.equal(sha(Buffer.from(await picture.arrayBuffer())), sha(jpeg))
      published = {
        id: "100",
        author: { id: cfg.bot },
        channel_id: cfg.dm,
        content: data.content,
        components: data.components,
        timestamp: iso(clock.now()),
        attachments: [
          { id: "99", filename: picture.name, url: "https://fixture.invalid", size: picture.size },
        ],
      }
    }
    return Response.json(published)
  })
  const rest = new DiscordRest(api, store, cfg, install.vault, async () => jpeg)
  const gateway = new Gateway(new Discord(app, rest), async () => {
    throw Error("no session")
  })
  gateway.printing = install.printing
  const usual = app.outbox.transport
  app.outbox.transport = {
    send: (m, s) => (m.kind === "notice" ? rest.send(m, s) : usual.send(m, s)),
    inspect: (m, s) => (m.kind === "notice" ? rest.inspect(m, s) : usual.inspect(m, s)),
  }
  const r = await app.receive(upload({ venue: cfg.dm }))
  assert.equal(r.state, "waiting")
  const asked = await waiting()
  assert.equal(asked.remote, "100")
  assert.match(published.content, /Bed clear/)
  assert.match(published.content, /21.2 g/)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(existsSync(active), false)
  const [accept, decline] = published.components[0].components
  assert.equal(accept.custom_id, "print:" + asked.id + ":confirm")
  assert.equal(decline.custom_id, "print:" + asked.id + ":decline")
  const event = {
    id: "101",
    channel_id: cfg.dm,
    type: 3,
    user: { id: cfg.owner },
    data: accept,
    token: token(),
    message: published,
  }
  for (const other of [
    { user: { id: "88" } },
    { channel_id: "5" },
    { guild_id: cfg.guild },
    { message: { ...published, author: { id: "8" } } },
  ]) {
    await gateway.interaction({ ...event, ...other })
  }
  assert.deepEqual(callbacks, [])
  await gateway.interaction({ ...event, message: { ...published, id: "201" } })
  assert.deepEqual(callbacks, [4])
  assert.equal(existsSync(active), false)
  await gateway.interaction(event)
  await gateway.interaction(event)
  assert.deepEqual(callbacks, [4, 7, 4])
  const result = await done(r.id)
  assert.equal(existsSync(active), true)
  assert.equal(result.state, "done")
  assert.match(result.outcome!.text, /verified progress/)
  assert.ok(!JSON.stringify(store.rows("print-answer")).includes(event.token))
  clock.advance(day)
  await printer.cleanup()
  assert.equal(existsSync(file), false)
})
test("changed slice and route revocation during a real MCP form stop dispatch. Symlinked files never reach preflight", async (t) => {
  for (const scenario of ["changed", "symlink", "revoked"]) {
    await t.test(scenario, async (t) => {
      const f = setup(t),
        { app, waiting, upload, answer, done } = f
      const { file, active, close } = processPrinter(f)
      if (scenario === "symlink") symlinkSync(join(f.dir, "status"), file)
      const r = await app.receive(upload())
      if (scenario !== "symlink") {
        const ask = await waiting()
        if (scenario === "changed") writeFileSync(file, "changed")
        else close()
        assert.equal(answer(ask), true)
      }
      assert.equal((await done(r.id)).state, "failed")
      assert.equal(existsSync(active), false)
    })
  }
})
