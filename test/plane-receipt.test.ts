import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { tmpdir } from "node:os"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { Http, type Fetcher } from "../src/adapters/http.ts"
import { Plane } from "../src/adapters/plane.ts"
import { PlaneSync } from "../src/work/plane.ts"
import { Inbox } from "../src/core/inbox.ts"
import { Store } from "../src/core/store.ts"
import { Runtime } from "../src/core/runtime.ts"
import { loadSettings } from "../src/core/settings.ts"
import { key, ManualClock } from "../src/core/util.ts"
import { World } from "../src/fixture/world.ts"
import { exampleSite } from "../src/fixture/site.ts"
import type { Projection } from "../src/core/types.ts"

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "attache-projection-"))
  const clock = new ManualClock(),
    cfg = exampleSite().plane
  const world = new World(clock),
    changes: string[] = [],
    dropped = new Set<string>()
  let item: Record<string, unknown> | undefined,
    comments: Record<string, unknown>[] = []
  let afterComment: (() => void) | undefined
  const fetcher: Fetcher = async (url, init) => {
    if (url.pathname.endsWith("/users/me/")) return Response.json({ id: cfg.assistant })
    if (url.pathname.endsWith("/comments/")) {
      if (init.body) {
        changes.push("comment")
        comments.push({ ...JSON.parse(String(init.body)), created_by: cfg.assistant })
        afterComment?.()
        if (dropped.delete("comment")) throw Error("lost receipt acknowledgement")
      }
      return Response.json({ results: comments })
    }
    if (url.searchParams.has("external_id"))
      return item ? Response.json(item) : new Response(null, { status: 404 })
    if (!init.body) return Response.json({ results: [] })
    const data = JSON.parse(String(init.body))
    const operation = init.method === "POST" ? "create" : "close"
    changes.push(operation)
    item = { ...data, sequence_id: 51, id: "test", project: "p" }
    if (dropped.delete(operation)) throw Error("lost issue acknowledgement")
    return Response.json(item)
  }
  const open = () => {
    const store = new Store(join(root, "attache.sqlite"), clock)
    const inbox = new Inbox(store, loadSettings())
    const plane = new Plane(new Http(cfg.web, undefined, fetcher), store, cfg)
    return { inbox, store, sync: new PlaneSync(inbox, plane), plane }
  }
  let f = open()
  t.after(() => {
    f.store.close()
    world.close()
    rmSync(root, { recursive: true, force: true })
  })
  const { request } = f.inbox.record(world.turn("Make a page for Friday"))
  const r = f.inbox.get(request)!
  r.state = "done"
  r.outcome = { text: "Friday’s map & opening times", url: "https://example.org/plan?day=fri&size=2" }
  r.proof = key("delivery")
  r.progress = "Delivered"
  f.inbox.save(r)
  f.sync.stage(r)
  return {
    clock,
    cfg,
    request,
    dropped,
    changes,
    get item() {
      return item!
    },
    get f() {
      return f
    },
    get comments() {
      return comments
    },
    after: (op: () => void) => {
      afterComment = op
    },
    flush: () => f.sync.flush(request),
    restart: () => {
      f.store.close()
      f = open()
    },
    pending: () => f.store.rows<Projection>("plane-sync", { status: "pending" }).length,
  }
}

test("an offline completion survives a lost reply after create, comment and close, with independent reads and no duplicate operation", async (t) => {
  const a = setup(t)
  for (const drop of ["create", "comment", "close"]) a.dropped.add(drop)
  assert.equal(await a.flush(), false)
  assert.deepEqual(a.changes, ["create"])
  assert.equal(a.item.state, a.cfg.states.delivering)
  assert.equal(a.pending(), 1)
  a.restart()
  assert.equal(await a.flush(), false)
  assert.deepEqual(a.changes, ["create", "comment"])
  assert.equal(a.item.state, a.cfg.states.delivering)
  assert.match(String(a.comments[0].comment_html), /Friday.* map &amp; opening times/)
  assert.match(String(a.comments[0].comment_html), /day=fri&amp;size=2/)
  a.restart()
  assert.equal(await a.flush(), false)
  assert.equal(a.pending(), 1)
  assert.equal(a.item.state, a.cfg.states.done)
  a.restart()
  assert.equal(await a.flush(), true)
  assert.equal(a.f.inbox.get(a.request)?.plane?.key, "LAB-51")
  assert.equal(a.pending(), 0)
  assert.equal(a.f.store.get("plane-retry", a.request), undefined)
  assert.deepEqual(a.changes, ["create", "comment", "close"])
  assert.equal(await a.flush(), true)
  assert.deepEqual(a.changes, ["create", "comment", "close"])
})

test("a comment with a copied receipt ID, changed URL, wrong author, duplicate or hidden link cannot close the issue", async (t) => {
  for (const fault of ["text", "url", "actor", "duplicate", "missing", "hidden", "deleted"]) {
    const a = setup(t)
    a.after(() => {
      const c = a.comments[0],
        body = String(c.comment_html)
      if (fault === "text") c.comment_html = body.replace("Friday", "Sunday")
      if (fault === "url") c.comment_html = body.replace("example.org", "another.invalid")
      if (fault === "actor") c.created_by = "different-author"
      if (fault === "duplicate") a.comments.push({ ...c })
      if (fault === "missing") a.comments.pop()
      if (fault === "hidden") c.comment_html = body.replace("<a href", "<a hidden href")
      if (fault === "deleted") c.deleted_at = new Date(a.clock.now()).toISOString()
    })
    assert.equal(await a.flush(), false, fault)
    assert.equal(a.item.state, a.cfg.states.delivering, fault)
    a.restart()
    assert.equal(await a.flush(), false, fault)
    assert.deepEqual(a.changes, ["create", "comment"], fault)
    assert.equal(a.pending(), 1, fault)
  }
})

test("a human edit during close and a changed assignment on later readback hold the projection", async (t) => {
  for (const patch of [
    { state: "unexpected" },
    { assignees: ["person"] },
    { assignees: [] },
    { name: "edited" },
    { is_draft: true },
    { archived_at: "today" },
  ]) {
    const a = setup(t)
    a.after(() => Object.assign(a.item, patch))
    assert.equal(await a.flush(), false)
    assert.equal(a.pending(), 1)
    assert.deepEqual(a.changes, ["create", "comment"])
  }
  const a = setup(t)
  assert.equal(await a.flush(), true)
  a.item.assignees = ["someone-else"]
  assert.equal(await a.flush(), false)
  assert.equal(a.pending(), 1)
  assert.deepEqual(a.changes, ["create", "comment", "close"])
})

test("the board receives changed work and a five-minute reconciliation, while polling and retries stay bounded", async (t) => {
  const clock = new ManualClock(),
    store = new Store(":memory:", clock),
    world = new World(clock)
  t.after(() => {
    store.close()
    world.close()
  })
  const app = new Runtime(store, loadSettings(), world)
  let reads = 0,
    writes = 0
  const lookup = world.board.lookup.bind(world.board),
    upsert = world.board.upsert.bind(world.board)
  world.board.lookup = async (id) => {
    reads++
    return lookup(id)
  }
  world.board.upsert = async (...args) => {
    writes++
    return upsert(...args)
  }
  const r = await app.receive(world.turn("Build a page for Thursday"))
  await app.tick()
  const base = [reads, writes]
  assert.equal(world.board.items()[0].projection.state, "running")
  assert.equal(world.board.items()[0].projection.wait, undefined)
  for (let i = 0; i < 9; i++) {
    clock.advance(30000)
    await app.tick()
  }
  assert.deepEqual([reads, writes], base)
  clock.advance(30000)
  await app.tick()
  assert.deepEqual([reads, writes], [base[0] + 1, base[1]])
  world.board.offline = true
  world.runner.change(r.worker!, { progress: "Verified the menu" })
  await app.wake(r.id)
  await app.tick()
  const lost = reads
  for (let n = 0; n < 14; n++) {
    clock.advance(1000)
    await app.tick()
  }
  assert.equal(reads, lost)
  clock.advance(1000)
  await app.tick()
  assert.equal(reads, lost + 1)
  clock.advance(30_000)
  await app.tick()
  assert.equal(reads, lost + 2)
  clock.advance(15_000)
  const check = await app.receive(world.turn("/progress"))
  assert.match(check.outcome!.text, /Plane update is pending/)
  world.board.offline = false
  clock.advance(45_000)
  await app.tick()
  assert.equal(world.board.items()[0].projection.progress, "Verified the menu")
  assert.equal(writes, base[1] + 1)
  assert.equal(store.get("plane-retry", r.id), undefined)
})
