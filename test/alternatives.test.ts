import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { Discovery, type Fact, type Goal, type Search } from "../src/discovery/search.ts"
import { alternatives, catalogue } from "../src/discovery/alternatives.ts"
import { ManualClock, day, minute } from "../src/core/util.ts"
import { Store } from "../src/core/store.ts"

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "search-")),
    path = join(root, "index.sqlite")
  const clock = new ManualClock(),
    now = clock.now()
  let store = new Store(path, clock),
    engine = new Discovery(store)
  t.after(() => {
    store.close()
    rmSync(root, { recursive: true, force: true })
  })
  const goal: Goal = {
    owner: "local",
    id: "storage",
    scope: "artist",
    occasion: "summer",
    deadline: now + day,
    needs: ["tool", "time"],
    checks: ["accessible"],
    benefit: 6,
    attention: 1,
    effort: 1,
    urgency: 1,
    alternative: 2,
  }
  const fact = (ref: string, domain: string, offers: string[], age = 0): Fact => ({
    ref,
    owner: goal.owner,
    source: domain,
    domain,
    rev: 1,
    observed: now - age,
    known: now - age,
    expires: now + day,
    constraints: [],
    offers,
    needs: [],
  })
  const pool = [
    fact("free", "calendar", ["time"]),
    ...Array.from({ length: 44 }, (_, i) => fact("tool" + i, "inventory", ["tool"], i * minute)),
  ]
  const calls: string[] = []
  const active = new Set<string>()
  const rules: Search = {
    version: "1",
    history: [],
    changes: [],
    handled: () => false,
    describe: async (_, facts) => facts.map((f) => f.ref).join(" "),
    checks: [
      {
        name: "accessible",
        cost: 1,
        run: async (facts) => {
          const tool = facts.find((f) => f.offers.includes("tool"))!
          calls.push(tool.ref)
          return { ref: "check" + tool.ref, state: active.has(tool.ref) ? "yes" : "no", expires: now + day }
        },
      },
    ],
  }
  const scan = () => engine.find(goal, pool, rules, new AbortController().signal)
  const restart = () => {
    store.close()
    store = new Store(path, clock)
    engine = new Discovery(store)
  }
  return { restart, engine: () => engine, scan, active, rules, goal, clock, now, pool, calls, fact }
}

test("bounded passes survive a restart, visit old evidence and retain the verified option through unrelated changes", async (t) => {
  const { scan, pool, active, calls, goal, engine, restart, fact } = setup(t)
  active.add("tool23")
  assert.equal(await scan(), undefined)
  assert.equal(calls.length, 8)
  assert.ok(engine().pending(goal))
  restart()
  assert.equal(await scan(), undefined)
  assert.equal(calls.length, 16)
  pool.push(fact("delivery", "shipping", ["unrelated"]))
  engine().invalidate(["delivery"])
  let seen = false
  for (let n = 0; n < 8; n++) {
    const before = calls.length
    const found = await scan()
    assert.ok(calls.length - before <= 8)
    if (found) seen = true
    if (seen) assert.ok(found?.dependencies.includes("tool23"))
    if (!engine().pending(goal)) break
  }
  assert.ok(seen)
  assert.equal(calls.length, 44)
  assert.equal(new Set(calls).size, 44)
  assert.equal(engine().pending(goal), false)
  restart()
  assert.ok((await scan())?.dependencies.includes("tool23"))
  assert.equal(calls.length, 44)
  const lost = pool.find((f) => f.ref === "tool23")!
  pool.push({ ...lost, rev: 2, deleted: true })
  assert.equal(await scan(), undefined)
  assert.equal(calls.length, 44)
})

test("a dynamically missing check is retried without disclosing the unverified proposal", async (t) => {
  const { scan, clock, rules, pool, now } = setup(t)
  pool.splice(2)
  let attempts = 0
  rules.checks[0].run = async () => {
    if (!attempts++) throw Error("transient loss")
    return { state: "yes", ref: "permission", expires: now + day }
  }
  assert.equal(await scan(), undefined)
  assert.equal(await scan(), undefined)
  assert.equal(attempts, 1)
  clock.advance(minute)
  assert.ok(await scan())
  assert.equal(attempts, 2)
})

test("nested alternatives resume exactly where they stopped even with many infeasible branches", (t) => {
  const { fact, goal, now } = setup(t)
  const rows = Array.from({ length: 9 }, (_, i) => [
    fact("a" + i, "inventory", ["tool"]),
    fact("b" + i, "calendar", ["time"]),
    fact("c" + i, "storage", ["space"]),
  ]).flat()
  for (const a of rows.filter((f) => f.domain === "inventory")) a.needs = ["space"]
  rows[0].needs = ["unavailable"]
  const graph = catalogue(goal, rows, now)
  const all = [...alternatives(goal, graph.offers)]
  assert.equal(all.filter((r) => r.facts).length, 8 * 9 * 9)
  let cursor: number[] = [],
    found: typeof all = []
  for (let i = 0; i < 100; i++) {
    const chunk: typeof all = []
    for (const step of alternatives(goal, graph.offers, cursor)) {
      chunk.push(step)
      if (chunk.length === 11) break
    }
    if (!chunk.length) break
    found.push(...chunk)
    cursor = chunk.at(-1)!.next
  }
  assert.deepEqual(found, all)
})

test("a discovery cannot promise uncommissioned work or claim a completed action from a source label or an old cache", async (t) => {
  const { pool, rules, scan, active, engine, restart } = setup(t)
  pool.length = 2
  active.add("tool0")
  const answer = "You could use the shop’s open bench for the frame. Want that time?"
  let version = 1
  for (const text of [
    "I’ll make the frame for you.",
    "You have time. **We will** build today.",
    "I'm about to send it.",
    "I'd suggest a visit. I already booked it.",
    "I sent a message to the studio.",
    "All set. The room is open.",
    "@everyone Meet at the shop.",
  ]) {
    rules.version = String(++version)
    rules.describe = async () => text
    assert.equal(await scan(), undefined, text)
  }
  rules.version = String(++version)
  rules.describe = async () => answer
  assert.equal((await scan())?.idea, answer)
  const store = engine().store
  const row = store.rows<import("../src/discovery/search.ts").Candidate>("hypothesis", { status: "ready" })[0]
  store.put(
    "hypothesis",
    row.id,
    { ...row.data, idea: "I’ll take care of it." },
    { group: row.group, status: "ready", due: row.due! },
  )
  restart()
  assert.equal(await scan(), undefined)
})
