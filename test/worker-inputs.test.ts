import { pdf } from "./fixtures/pages.ts"
import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { once } from "node:events"
import { fixture } from "../src/fixture/app.ts"
import { key, ManualClock, minute, token } from "../src/core/util.ts"
import { serve } from "../src/core/server.ts"
import { readInput, WorkerInputs } from "../src/work/inputs.ts"
import { Interchange } from "../src/ops/interchange.ts"
import type { Composio } from "../src/adapters/communication.ts"

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "transfer-")),
    clock = new ManualClock(),
    lab = fixture(root, { clock, persist: false, auto: false })
  t.after(async () => {
    await lab.app.drain()
    lab.close()
    rmSync(root, { recursive: true, force: true })
  })
  const { app, install, world } = lab,
    settings = app.settings.worker
  const client = {
    id: "studio",
    role: "worker" as const,
    project: settings.project,
    environment: settings.device,
  }
  const inputs = new WorkerInputs(client.id, app.inbox, install.vault)
  app.workers.inputs = inputs
  const open = async (text = "Make a page for Friday", body = "winter ".repeat(95000), ttl = 30 * minute) => {
    const turn = world.turn(text)
    const media = install.vault.put(Buffer.from(body), {
      type: "text/plain",
      actor: turn.actor,
      message: turn.message,
      revision: 1,
      name: "draft.txt",
      expiry: clock.now() + ttl,
    })
    const run = await app.receive({ ...turn, media: [media] })
    const scope = { request: run.id, revision: run.revision, ref: media.ref, worker: run.worker! }
    return { run, scope, media, body }
  }
  return { ...lab, root, clock, open, client, inputs }
}

test("a real private helper verifies a multi-chunk attachment before a worker result can be accepted", async (t) => {
  const { app, store, install, open, root, client, inputs, world } = setup(t)
  const { run, scope, body } = await open()
  assert.equal(run.state, "waiting")
  const brief = JSON.stringify(world.db.get("brief", scope.worker))
  assert.ok(brief.includes("attache-input " + run.id))
  assert.doesNotMatch(brief, /winter |draft.txt/)
  assert.equal(inputs.verified(run), false)
  world.runner.complete(scope.worker)
  await app.wake(run.id)
  assert.equal(app.inbox.get(run.id)?.state, "waiting")
  assert.equal(world.db.get<{ op: string }>("worker-op", key(scope.worker, "revise"))?.op, "revise")
  const api = new Interchange(store, {} as Composio, {}, app.settings.profile.timeZone).bind(install)
  const credential = token(),
    file = join(root, "auth")
  writeFileSync(file, credential, { mode: 0o600 })
  const server = serve({
    service: api,
    jobs: install.jobs,
    credentials: async () => credential,
    clients: [client],
    readiness: () => ({ ok: true, gaps: [], mode: "fixture" }),
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(typeof address === "object" && address)
  const env = {
    PATH: process.env.PATH,
    TMPDIR: root,
    ATTACHE_WORKER_CLIENT: client.id,
    ATTACHE_WORKER_FILE: file,
    ATTACHE_URL: "http://127.0.0.1:" + address.port,
  }
  const { stdout, stderr } = await promisify(execFile)(
    process.execPath,
    ["bin/attache-input", run.id, "1", scope.worker, scope.ref],
    { env },
  )
  assert.equal(stderr, "")
  assert.equal(readFileSync(stdout.trim(), "utf8"), body)
  assert.equal(statSync(stdout.trim()).mode & 0o077, 0)
  assert.ok(inputs.verified(run))
  assert.ok(!JSON.stringify(store.rows("worker-input")).includes(credential))
  world.runner.complete(scope.worker)
  await app.wake(run.id)
  assert.equal(app.inbox.get(run.id)?.state, "done")
  assert.throws(() => inputs.receive(client, { ...scope, offset: 0 }))
})
test("a correction during transfer fences the prior worker, and project, machine, role, file and receipt all have to match", async (t) => {
  const { app, world, inputs, open, client } = setup(t)
  const { scope, media } = await open()
  for (const alter of [
    { id: "other" },
    { project: "other" },
    { environment: "other" },
    { role: "owner" as const },
  ])
    assert.throws(() => inputs.receive({ ...client, ...alter }, { ...scope, offset: 0 }))
  assert.throws(() => inputs.receive(client, { ...scope, ref: token(), offset: 0 }))
  assert.throws(() => inputs.receive(client, { ...scope, offset: 256 * 1024 }))
  assert.throws(() => inputs.receive(client, { ...scope, received: media.digest }))
  const packet = inputs.receive(client, { ...scope, offset: 0 })
  assert.ok("data" in packet)
  assert.deepEqual(inputs.receive(client, { ...scope, offset: 0 }), packet)
  const next = await app.receive(world.turn("Saturday*"))
  assert.notEqual(next.worker, scope.worker)
  assert.throws(() => inputs.receive(client, { ...scope, offset: 256 * 1024 }))
  assert.throws(() => inputs.receive(client, { ...scope, received: media.digest }))
  const second = { ...scope, revision: next.revision, worker: next.worker! }
  const data = await readInput(second, async (body) => inputs.receive(client, body))
  await data.confirm()
  assert.ok(inputs.verified(next))
})
test("expired, unsafe, altered or unbound files cannot be transferred or pass review", async (t) => {
  const { app, inputs, open, client, clock, world } = setup(t)
  const { scope } = await open("Make a page for Monday", "studio", 10)
  await assert.rejects(
    readInput(scope, async (body) => ({
      ...inputs.receive(client, body),
      data: Buffer.from("broken").toString("base64"),
    })),
  )
  clock.advance(11)
  assert.throws(() => inputs.receive(client, { ...scope, offset: 0 }))
  const blocked = await open("Create a page for March", "Password reminder")
  assert.equal(blocked.run.state, "failed")
  assert.equal(world.runner.starts, 1)
  app.workers.inputs = undefined
  assert.equal((await open()).run.state, "failed")
  assert.equal(world.runner.starts, 1)
})

test("an additional attachment retains the earlier one, a message edit replaces it, and the prior grants close", async (t) => {
  const { app, install, world, inputs, client } = setup(t)
  const submit = (turn: ReturnType<typeof world.turn>, name: string) => {
    const m = install.vault.put(Buffer.from(name), {
      name: "sample.txt",
      type: "text/plain",
      actor: turn.actor,
      message: turn.message,
      revision: turn.revision ?? 1,
    })
    return app.receive({ ...turn, media: [m] })
  }
  const original = world.turn("Make a page for cycling")
  const first = await submit(original, "First")
  const old = { request: first.id, worker: first.worker!, revision: 1, ref: first.media[0].ref }
  const next = await submit(
    world.turn("", {
      reply: { venue: original.venue, thread: original.thread, message: original.message, revision: 1 },
    }),
    "Second",
  )
  assert.equal(next.state, "waiting")
  assert.equal(next.id, first.id)
  assert.equal(next.revision, 2)
  assert.equal(next.media.length, 2)
  assert.throws(() => inputs.receive(client, { ...old, offset: 0 }))
  const values: string[] = []
  for (const file of next.media) {
    const result = await readInput(
      { request: next.id, worker: next.worker!, revision: next.revision, ref: file.ref },
      async (b) => inputs.receive(client, b),
    )
    values.push(result.content.toString())
    await result.confirm()
  }
  assert.deepEqual(values, ["First", "Second"])
  assert.ok(inputs.verified(next))
  const edit = await submit({ ...original, event: token(), revision: 2 }, "Revised")
  assert.equal(edit.id, next.id)
  assert.equal(edit.media.length, 1)
  assert.equal(edit.revision, 3)
  for (const file of next.media)
    assert.throws(() =>
      inputs.receive(client, {
        request: next.id,
        worker: next.worker!,
        revision: next.revision,
        ref: file.ref,
        offset: 0,
      }),
    )
})

test("a builder receives only verified text from selected PDF pages with no file contents in its prompt", async (t) => {
  const { app, install, world, inputs, client } = setup(t)
  const attach = async (text: string, contents: Buffer) => {
    const turn = world.turn(text)
    const media = install.vault.put(contents, {
      name: "evidence.pdf",
      type: "application/pdf",
      message: turn.message,
      actor: turn.actor,
      revision: 1,
    })
    return app.receive({ ...turn, media: [media] })
  }
  const run = await attach(
    "Build a page from page 2 of this PDF",
    pdf(["Discard this draft", "Blue shutters", "Another draft"]),
  )
  assert.equal(run.state, "waiting")
  assert.equal(run.media.length, 1)
  const brief = JSON.stringify(world.db.get("brief", run.worker!))
  assert.doesNotMatch(brief, /Blue shutters|draft|evidence\.pdf|%PDF/)
  assert.match(brief, /extracted PDF page text/)
  const scope = { request: run.id, worker: run.worker!, revision: run.revision, ref: run.media[0].ref }
  const result = await readInput(scope, async (body) => inputs.receive(client, body))
  assert.equal(result.type, "txt")
  assert.equal(result.content.toString(), "[Page 2]\nBlue shutters")
  assert.equal(inputs.verified(run), false)
  assert.throws(() => inputs.receive(client, { ...scope, received: run.media[0].digest }))
  await result.confirm()
  assert.ok(inputs.verified(run))
  const locked = await attach("Make a page from the PDF", pdf(["Off limits"], true))
  assert.equal(locked.state, "failed")
  assert.match(locked.outcome!.text, /locked/)
  const gaps = await attach("Build a page from this list", pdf(["First", null]))
  assert.equal(gaps.state, "failed")
  assert.match(gaps.outcome!.text, /read page 2/)
  assert.equal(world.runner.starts, 1)
})
