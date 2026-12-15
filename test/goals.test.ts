import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { goalUpdate } from "../src/memory/goals.ts"
import { Interchange } from "../src/ops/interchange.ts"
import type { Composio } from "../src/adapters/communication.ts"
import { fixture } from "../src/fixture/app.ts"
import { ManualClock, minute } from "../src/core/util.ts"
import type { Input } from "../src/core/types.ts"
import type { MemoryRecord } from "../src/memory/service.ts"

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "goals-")),
    clock = new ManualClock(),
    lab = fixture(root, { clock, persist: false })
  const { app, install, world } = lab
  t.after(async () => {
    await app.drain()
    lab.close()
    rmSync(root, { recursive: true, force: true })
  })
  const ask = (text: string, extra: Partial<Input> = {}) => app.receive(world.turn(text, extra))
  const goals = install.goals,
    signal = AbortSignal.timeout(10000)
  const initial = {
    domain: "community",
    previous: 0,
    event: "owner-1",
    source: "revised plan",
    approved: true,
    goal: "Hold a picnic by the lake.",
  }
  return { ...lab, ask, clock, goals, signal, initial }
}
test("a current owner target stays separate from conversation history, permissions and external wording", async (t) => {
  const { ask, goals, signal, store, provider } = setup(t)
  const created = await ask("Set my money goal to Save for a telescope.")
  assert.match(created.outcome!.text, /updated/)
  assert.equal((await goals.view("money", signal)).version, 1)
  assert.match((await ask("What’s my money goal?")).outcome!.text, /telescope/)
  await ask("/goal community Plan a picnic.")
  await ask("Change my culture goal: Listen to a new quartet.")
  const all = await ask("/goals")
  assert.match(all.outcome!.text, /picnic/)
  assert.match(all.outcome!.text, /quartet/)
  assert.equal(store.rows("history").length, 0)
  assert.equal(store.rows("effect").length, 0)
  assert.equal(provider.calls, 0)
  const calls: string[] = []
  provider.respond = (r) => {
    calls.push(JSON.stringify(r.messages))
    return [{ type: "text", value: "Start small." }, { type: "stop" }]
  }
  await ask("Should I buy a stand for my garden?")
  assert.match(calls.at(-1)!, /telescope/)
  assert.doesNotMatch(calls.at(-1)!, /quartet|picnic/)
  await ask("Help me write an invitation to dinner with friends.")
  assert.doesNotMatch(calls.at(-1)!, /quartet|picnic|telescope/)
  await ask("Should I prioritize my money, community or culture goal?")
  assert.equal((calls.at(-1)!.match(/quartet|picnic|telescope/g) ?? []).length, 2)
  const retired = await ask("Clear my money goal.")
  assert.match(retired.outcome!.text, /cleared/)
  const view = await goals.view("money", signal)
  assert.equal(view.version, 2)
  assert.equal(view.state, "clear")
  assert.doesNotMatch((await ask("/goals")).outcome!.text, /telescope/)
})
test("a repeated decision has one receipt and stale, conflicting and unapproved changes are rejected", async (t) => {
  const { goals, initial, signal, world, clock } = setup(t)
  const q = { ...initial, expires: clock.now() + minute }
  assert.deepEqual(await goals.change(q, signal), { domain: "community", version: 1, verified: true })
  assert.equal((await goals.change(q, signal)).verified, true)
  assert.equal(world.db.rows("memory").length, 1)
  for (const change of [
    { domain: "income" },
    { event: "again" },
    { approved: false },
    { goal: "An entirely different idea." },
    { domain: "unknown", event: "next" },
  ])
    await assert.rejects(goals.change({ ...q, ...change }, signal))
  clock.advance(minute)
  assert.equal((await goals.view(initial.domain, signal)).state, "expired")
  const changes = await Promise.allSettled(
    ["Host a tea.", "Host a potluck."].map((goal, i) =>
      goals.change({ ...initial, goal, previous: 1, event: "new-" + i }, signal),
    ),
  )
  assert.equal(changes.filter((v) => v.status === "fulfilled").length, 1)
  assert.equal((await goals.view(initial.domain, signal)).version, 2)
  assert.equal(world.db.rows("memory").length, 2)
})
test("lost acknowledgements, stale snapshots and future observations leave the goal unavailable until verified", async (t) => {
  const { ask, goals, signal, initial, memory, install, world, clock } = setup(t)
  const available = memory.read.bind(memory)
  memory.loseAck = true
  memory.read = async () => undefined
  assert.equal((await goals.change(initial, signal)).verified, false)
  memory.read = available
  assert.equal((await goals.view(initial.domain, signal)).state, "pending")
  await assert.rejects(goals.change({ ...initial, event: "again", previous: 1 }, signal))
  assert.equal(await install.memory.flush(), 1)
  assert.equal((await goals.change(initial, signal)).verified, true)
  memory.offline = true
  assert.match((await ask("Change my community goal to Skip the picnic.")).outcome!.text, /unchanged/)
  memory.offline = false
  const stored = world.db.rows<MemoryRecord>("memory")[0].data
  const real = memory.read.bind(memory)
  for (const row of [
    undefined,
    { ...stored, actor: "stranger" },
    { ...stored, content: "other" },
    { ...stored, version: 2, known: clock.now() + minute },
  ]) {
    memory.read = async () => row!
    assert.equal((await goals.view(initial.domain, signal)).state, "unavailable")
  }
  memory.read = real
  assert.equal((await goals.view(initial.domain, signal)).goal, initial.goal)
})
test("shared audiences and unauthored voice cannot change targets or prompt private lookups", async (t) => {
  const { ask, goals, initial, signal, memory } = setup(t)
  await goals.change(initial, signal)
  let reads = 0
  const real = memory.read.bind(memory)
  memory.read = async (...a) => {
    reads++
    return real(...a)
  }
  for (const opts of [
    { audience: "shared" as const },
    { source: "glasses" as const, consent: false, device: "lenses" },
  ]) {
    const result = await ask("Clear my community goal", opts)
    assert.doesNotMatch(result.outcome?.text ?? "", /picnic|cleared/)
  }
  assert.equal(reads, 0)
  assert.equal((await goals.view(initial.domain, signal)).goal, initial.goal)
})

test("an approved goal change is checked and imported only by an owner", async (t) => {
  const { store, install, app, goals, signal } = setup(t)
  const api = new Interchange(store, {} as Composio, {}, app.settings.profile.timeZone).bind(install)
  const owner = { id: "owner", role: "owner" as const, environment: "lab", project: "review" }
  const item = { goal: "Build a reserve before ordering equipment." }
  const change = goalUpdate.parse({
    domain: "money",
    goal: item.goal,
    previous: 0,
    approved: true,
    source: "reviewed-plan/example",
    event: "review/example-money-0",
  })
  for (const path of ["goal", "status"]) {
    await assert.rejects(
      api("/v1/profile/" + path, path === "goal" ? change : { domain: "money" }, {
        ...owner,
        role: "worker",
      }),
    )
  }
  assert.equal((await goals.view("money", signal)).version, 0)
  const body = await api("/v1/profile/goal", change, owner)
  assert.deepEqual(body, { version: 1, domain: "money", verified: true })
  assert.deepEqual(await api("/v1/profile/status", { domain: "money" }, owner), {
    domain: "money",
    version: 1,
    state: "active",
  })
  assert.equal((await goals.view("money", signal)).goal, item.goal)
})
