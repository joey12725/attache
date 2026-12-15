import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fixture } from "../src/fixture/app.ts"
import { exampleSite } from "../src/fixture/site.ts"
import { type Input } from "../src/core/types.ts"
import { ManualClock, minute, key } from "../src/core/util.ts"
import { Http } from "../src/adapters/http.ts"
import { planeListSource } from "../src/adapters/plane-lists.ts"
import { planeConfig } from "../src/adapters/plane.ts"
import { Lists } from "../src/work/list-source.ts"
import type { Effect } from "../src/work/authority.ts"
import { SourceVersions, listDigest, sourceScope } from "../src/discovery/versions.ts"

function lab(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "attache-lists-")),
    clock = new ManualClock()
  let live = fixture(root, { clock })
  const ask = (text: string, extra: Partial<Input> = {}) => live.app.receive(live.world.turn(text, extra))
  const restart = () => {
    live.close()
    live = fixture(root, { clock })
    return live
  }
  t.after(() => {
    live.close()
    rmSync(root, { recursive: true, force: true })
  })
  return { ...live, clock, ask, restart }
}
test("a private grocery run uses exact open items, handles a number and remembers verified changes after restart", async (t) => {
  const { ask, provider, restart, world, store } = lab(t)
  assert.equal((await ask("What's still on my grocery list?")).outcome?.text, "Limes, Oats")
  assert.equal((await ask("Check off the second one")).outcome?.text, "Checked off Oats.")
  assert.equal((await ask("What's left?")).outcome?.text, "Limes")
  assert.equal((await ask("I got the limes.")).outcome?.text, "Checked off Limes.")
  assert.equal((await ask("What else do I need?")).outcome?.text, "That list is clear.")
  const added = await ask("Could you add Eggs, butter and green onions to my grocery list?")
  assert.equal(added.outcome?.evidence?.length, 3)
  assert.equal((await ask("How many are left?")).outcome?.text, "3 left.")
  assert.equal((await ask("Add eggs to my grocery list")).outcome?.text, "Already on the list — Eggs.")
  assert.equal(provider.calls, 0)
  assert.equal(world.board.items().length, 0)
  assert.equal(
    store.rows<Effect>("effect").every((x) => x.data.scope.action === "list" && !!x.data.proof),
    true,
  )
  assert.equal(store.rows("list-submit").length, 5)
  const live = restart()
  assert.equal((await ask("What's on the grocery list?")).outcome?.text, "Eggs, butter, green onions")
  assert.equal((await ask("Cross off eggs and butter")).outcome?.text, "Checked off Eggs, butter.")
  assert.equal((await ask("What’s checked off?")).outcome?.text, "Limes, Bread, Oats, Eggs, butter")
  assert.equal(live.provider.calls, 0)
})
test("consented voice can cross off a clear item without filing another task or turning it into a purchase", async (t) => {
  const { ask, world, store } = lab(t)
  const voice = { source: "glasses", device: "frames", consent: true } as const
  await ask("Read me my grocery list", voice)
  const changed = await ask("I picked up the limes", voice)
  assert.equal(changed.outcome?.text, "Checked off Limes.")
  assert.equal(world.board.items().length, 0)
  assert.deepEqual(
    store.rows<Effect>("effect").map((e) => e.data.scope.capability),
    ["internal-write"],
  )
  assert.equal(
    (await ask("Mark limes done on my grocery list")).outcome?.text,
    "Already checked off — Limes.",
  )
  assert.equal(store.rows("effect").length, 1)
})
test("the previous receipt is specific to device, time, delivery and list", async (t) => {
  const { ask, clock, world, store } = lab(t)
  await ask("What’s on my grocery list?", { device: "one" })
  assert.equal((await ask("Check off the second one", { device: "two" })).state, "failed")
  await ask("What’s on my grocery list?")
  clock.advance(5 * minute)
  assert.equal((await ask("Check off the first one")).state, "failed")
  world.transport.drop = 1
  assert.equal((await ask("What’s on my grocery list?")).state, "delivering")
  assert.equal((await ask("Check off the first one")).state, "failed")
  assert.equal((await ask("Check off Oats on my errands list")).state, "failed")
  assert.equal(store.rows("list-submit").length, 0)
})
test("a reordered selection needs a fresh view and a stale index never silently changes the item", async (t) => {
  const { ask, world, store } = lab(t)
  const first = await ask("What’s on my grocery list?")
  const rows = world.db.get<unknown[]>("fixture", "grocery")!
  world.db.put("fixture", "grocery", rows.toReversed())
  assert.match((await ask("Mark the second one done")).outcome!.text, /fresh list/)
  assert.equal(store.rows("effect").length, 0)
  await ask("What time is it?")
  world.db.put("fixture", "grocery", rows)
  assert.equal(
    (
      await ask("Mark the second one done", {
        reply: { message: first.origin.message, venue: "owner-dm", thread: "main" },
      })
    ).outcome?.text,
    "Checked off Oats.",
  )
})
test("unknown, duplicated, conditional, shared and forwarded requests cause no partial changes", async (t) => {
  const { ask, store, world, install } = lab(t)
  const backend = install.lists.port!.backend,
    read = backend.read
  let reads = 0
  backend.read = async (...args) => {
    reads++
    return read(...args)
  }
  for (const extra of [{ source: "speaker", consent: false }, { audience: "shared" }] as const) {
    assert.equal((await ask("Show me my grocery list", extra)).state, "failed")
    assert.equal((await ask("Add eggs to my grocery list", extra)).state, "failed")
  }
  assert.equal(reads, 0)
  await ask("Forwarded: check off limes on my grocery list")
  await ask("Add milk and send an email to my grocery list")
  await ask("Add eggs if we need them to my grocery list")
  await ask("Check off limes and bananas on my grocery list")
  await ask("Check off lime on my grocery list")
  const rows = world.db.get<Record<string, string>[]>("fixture", "grocery")!
  world.db.put("fixture", "grocery", [...rows, { ...rows[0], id: "d", label: "limes" }])
  assert.match((await ask("Check off Limes on my grocery list")).outcome!.text, /More than one/)
  assert.equal(store.rows("effect").length, 0)
  assert.equal(store.rows("list-submit").length, 0)
})
test("submitting a write expires external versions and cancels warmed list counts", async (t) => {
  const { ask, store, install, clock } = lab(t)
  const source = new SourceVersions(store, []),
    reads = install.wiring.lookup!
  const rows = await reads.list("grocery", AbortSignal.timeout(100))
  source.update("list", {
    sequence: 1,
    at: clock.now(),
    state: "current",
    scope: sourceScope("list", "grocery", []),
    digest: listDigest(rows),
  })
  reads.version = source.version
  reads.revision = source.revision
  await ask("What's on the grocery list?")
  assert.ok(source.version("list", "grocery"))
  await ask("Mark oats done on my grocery list")
  assert.equal(source.version("list", "grocery"), undefined)
  assert.equal((await ask("How many left?")).outcome?.text, "1 left.")
})
test("an ambiguous first write blocks a duplicate and recovers by readback after restart", async (t) => {
  const { ask, store, install, clock, restart } = lab(t)
  const port = install.lists.port!.backend,
    read = port.read,
    write = port.write
  let lost = false
  const before = await read("grocery", AbortSignal.timeout(100))
  port.read = async (...args) => (lost ? before : read(...args))
  port.write = async (...args) => {
    await write(...args)
    lost = true
    throw Error("lost response")
  }
  const result = await ask("Add juice to my grocery list")
  assert.equal(result.state, "waiting")
  assert.equal(store.rows("list-pending").length, 1)
  assert.equal((await ask("Add juice to my grocery list")).state, "failed")
  assert.equal(store.rows("list-submit").length, 1)
  const live = restart()
  clock.advance(7 * minute)
  await live.app.tick(true)
  assert.equal(live.app.inbox.get(result.id)?.outcome?.text, "Added juice.")
  assert.equal(live.store.rows("list-pending").length, 0)
  assert.equal(live.store.rows("list-submit").length, 1)
  assert.equal((await ask("What’s on the grocery list?")).outcome?.text, "Limes, Oats, juice")
})
test("an unavailable second item stops a batch and preserves the independently verified first result", async (t) => {
  const { ask, install, store } = lab(t)
  const backend = install.lists.port!.backend,
    write = backend.write
  backend.write = async (...args) => {
    if (args[1].label === "butter") throw Error("offline")
    await write(...args)
  }
  const partial = await ask("Add juice, butter and coffee to my grocery list")
  assert.equal(partial.state, "failed")
  assert.match(partial.outcome!.text, /Added juice.*couldn’t verify.*butter/)
  assert.equal(partial.outcome?.evidence?.length, 1)
  assert.equal(store.rows("list-submit").length, 1)
  assert.equal((await ask("What's on the grocery list?")).outcome?.text, "Limes, Oats, juice")
})

const binding = { id: "parent", code: "LAB-1", name: "grocery", title: "Groceries" }
function service(t: TestContext) {
  const s = lab(t)
  const c = planeConfig.parse({ ...exampleSite().plane, lists: [binding] })
  const item = (id: string, name: string, sequence_id: number, parent: string | null) => ({
    id,
    name,
    sequence_id,
    parent,
    updated_at: "2026-12-11T14:00:00Z",
    assignees: [c.principal],
    state: c.states.backlog,
    project: c.project,
    external_id: null as string | null,
    external_source: null as string | null,
  })
  const parent = item("parent", "Groceries", 1, null),
    lime = item("lime", "Limes", 2, "parent")
  const sibling = item("elsewhere", "Limes", 3, "other")
  const rows = [parent, sibling, lime]
  const writes: { method: string; body: Record<string, unknown>; path: string }[] = []
  const data = { wrongIdentity: false, partial: false, drop: false, empty: false, reads: 0, loop: false }
  const api = new Http("https://plane.invalid", undefined, async (url, init) => {
    const path = url.pathname
    if (path === "/api/v1/users/me/") return Response.json({ id: data.wrongIdentity ? "other" : c.assistant })
    if (path === "/api/v1/workspaces/lab/work-items/LAB-1/") return Response.json(parent)
    if (init.method === "GET") {
      assert.equal(path, "/api/v1/workspaces/lab/projects/p/work-items/")
      data.reads++
      const second = url.searchParams.get("cursor") === "second:1"
      return Response.json({
        total_results: rows.length,
        next_cursor: "second:1",
        next_page_results: data.loop || (!second && !data.partial),
        results: second ? rows.slice(2) : rows.slice(0, 2),
      })
    }
    const body = JSON.parse(String(init.body))
    writes.push({ path, method: init.method!, body })
    if (!data.empty) {
      if (init.method === "PATCH") Object.assign(lime, body)
      else rows.push({ ...item(key(body.external_id), body.name, rows.length + 1, body.parent), ...body })
    }
    if (data.drop) throw Error("response lost")
    return Response.json({})
  })
  const lists = new Lists(s.store, planeListSource(api, c))
  s.install.lists.port = lists
  s.install.wiring.lookup!.list = lists.rows
  delete s.install.wiring.lookup!.version
  return { ...s, api, rows, writes, data, lime, sibling, parent, lists, c }
}
test("Plane reads the exact parent across all pages, then verifies a PATCH and POST even after response loss", async (t) => {
  const { ask, data, writes, rows, lime, sibling, c } = service(t)
  assert.equal((await ask("What’s on my grocery list?")).outcome?.text, "Limes")
  data.drop = true
  assert.equal((await ask("Check off limes")).outcome?.text, "Checked off Limes.")
  assert.deepEqual(writes[0], {
    method: "PATCH",
    path: "/api/v1/workspaces/lab/projects/p/work-items/lime/",
    body: { state: c.states.done },
  })
  assert.equal(lime.state, c.states.done)
  assert.equal(sibling.state, c.states.backlog)
  assert.equal((await ask("Add corn to my grocery list")).outcome?.text, "Added corn.")
  const posted = writes[1]
  assert.equal(posted.method, "POST")
  assert.equal(posted.body.external_source, "attache-list")
  assert.equal(posted.body.parent, "parent")
  assert.deepEqual(posted.body.assignees, [c.principal])
  assert.equal(rows.length, 4)
  assert.equal((await ask("What’s on my grocery list?")).outcome?.text, "corn")
})
test("the read before dispatch catches a reassignment made while the PATCH was authenticating", async (t) => {
  const { ask, api, data, lime, writes } = service(t)
  let changed = false
  api.auth = async () => {
    if (data.reads === 2 && !changed) {
      changed = true
      lime.assignees = ["another-person"]
    }
    return {}
  }
  assert.equal((await ask("Check off limes on my grocery list")).state, "failed")
  assert.equal(changed, true)
  assert.equal(writes.length, 0)
})
test("editing the original question during the last login revokes the positional change", async (t) => {
  const { app, ask, world, api, data, writes } = service(t)
  const source = world.turn("What’s on my grocery list?")
  await app.receive(source)
  let edited = false
  api.auth = async () => {
    if (data.reads === 4 && !edited) {
      edited = true
      await app.receive(world.turn("What time is it?", { message: source.message, revision: 2 }))
    }
    return {}
  }
  await ask("Check off the first one")
  assert.equal(edited, true)
  assert.equal(writes.length, 0)
})
test("failed pagination, an invalid service identity, moved children and a renamed parent never produce a clear list or a write", async (t) => {
  const { ask, lists, data, writes, parent, lime } = service(t)
  const read = () => lists.read("grocery", AbortSignal.timeout(1000))
  data.partial = true
  await assert.rejects(read)
  data.partial = false
  data.loop = true
  await assert.rejects(read)
  data.loop = false
  data.wrongIdentity = true
  await assert.rejects(read)
  data.wrongIdentity = false
  lime.parent = "other"
  assert.equal((await ask("Mark limes done on my grocery list")).state, "failed")
  parent.name = "Something else"
  await assert.rejects(read)
  assert.equal((await ask("Add corn to my grocery list")).state, "failed")
  assert.equal(writes.length, 0)
})
test("an empty HTTP success is insufficient and no repeat write occurs during rechecks", async (t) => {
  const { ask, data, clock, app, writes } = service(t)
  data.empty = true
  const result = await ask("Add corn to my grocery list")
  assert.equal(result.state, "waiting")
  for (let n = 0; n < 4; n++) {
    clock.advance(minute)
    await app.tick()
  }
  assert.equal(app.inbox.get(result.id)?.proof, undefined)
  assert.equal(writes.length, 1)
  clock.advance(10 * minute)
  await app.tick()
  assert.equal(app.inbox.get(result.id)?.state, "failed")
  assert.equal(writes.length, 1)
})
test("a list name, project and parent are unique scope and cannot be reassigned implicitly", () => {
  const site = exampleSite()
  assert.throws(() => planeConfig.parse({ ...site.plane, lists: [binding, binding] }))
  assert.throws(() => planeConfig.parse({ ...site.plane, lists: [{ ...binding, code: "OTHER-1" }] }))
  assert.throws(() => planeConfig.parse({ ...site.plane, lists: [{ ...binding, name: "task" }] }))
})

test("a polite list addition is independent of prior work and a later calendar instruction remains a calendar request", async (t) => {
  const { ask, app, store } = lab(t)
  const previous = await ask("What’s on my grocery list?")
  const result = await ask("Please add coffee to my grocery list.")
  assert.notEqual(previous.id, result.id)
  assert.equal(app.inbox.get(previous.id)?.revision, 1)
  assert.equal(result.outcome?.text, "Added coffee.")
  const calendar = await ask("Put it on my calendar.")
  assert.match(calendar.outcome!.text, /openings/)
  assert.equal(store.rows("list-submit").length, 1)
})
test("a question about a purchase and a named change to another item do not complete an entry by accident", async (t) => {
  const { ask, store } = lab(t)
  await ask("What’s on my grocery list?")
  await ask("I got limes?")
  assert.equal(store.rows("effect").length, 0)
  assert.equal((await ask("Mark oats on the grocery list as done")).outcome?.text, "Checked off Oats.")
  assert.equal((await ask("Add “mac and cheese” to my grocery list")).outcome?.text, "Added mac and cheese.")
  assert.equal((await ask("What’s left?")).outcome?.text, "Limes, mac and cheese")
})
