import { test } from "node:test"
import assert from "node:assert/strict"
import { Runtime } from "../src/core/runtime.ts"
import { Store } from "../src/core/store.ts"
import { loadSettings } from "../src/core/settings.ts"
import { hour, iso, key, ManualClock, minute, sha, token } from "../src/core/util.ts"
import { World } from "../src/fixture/world.ts"
import { Peers, type Scope } from "../src/work/peer.ts"
import { Errands, printCheck, type ErrandPort } from "../src/work/errands.ts"
import { type Operation } from "../src/work/authority.ts"
import { advisor } from "../src/work/advisor.ts"
import { briefFor, consult } from "../src/work/workers.ts"
import { T3Runner, reviewByReadback, type Snapshot } from "../src/adapters/t3.ts"
import { Guides } from "../src/work/guidance.ts"

function lab() {
  const clock = new ManualClock(),
    store = new Store(":memory:", clock),
    world = new World(clock),
    app = new Runtime(store, loadSettings(), world)
  return {
    clock,
    store,
    app,
    world,
    close: () => {
      store.close()
      world.close()
    },
  }
}
test("AT05 and AT17 peers only see scoped slots and may not commit after availability changes", async (t) => {
  const { clock, store, close } = lab()
  t.after(close)
  const now = clock.now(),
    credential = token()
  let available = [{ start: now + hour, end: now + 5 * hour }]
  const peers = new Peers(store, { friend: credential }, async () => ({
    owner: available,
    peer: available,
    priceCents: 0,
    at: clock.now(),
  }))
  const scope: Scope = {
    peer: "friend",
    activity: "pickleball",
    duration: 45,
    zone: "America/Menominee",
    from: now,
    through: now + 8 * hour,
    expires: now + hour,
    fields: ["slots", "duration"],
  }
  const correlation = peers.authorize(scope, "explicit source")
  const request = (r: unknown) => ({ version: 1, event: token(), at: now, correlation, request: r })
  const initial = request({ type: "propose" })
  await assert.rejects(peers.receive("friend", "wrong", initial))
  await assert.rejects(
    peers.receive("friend", credential, request({ type: "propose", privateCalendar: true })),
  )
  const offer = await peers.receive("friend", credential, initial)
  assert.ok("slots" in offer && offer.slots && offer.slots.length === 3)
  assert.equal("zone" in offer, false)
  assert.equal("activity" in offer, false)
  await assert.rejects(peers.receive("friend", credential, initial))
  await peers.receive("friend", credential, request({ type: "select", slot: offer.slots[0] }))
  available = [{ start: now + 2 * hour, end: now + 5 * hour }]
  const revised = await peers.confirm(correlation, offer.slots[0], "owner-yes")
  assert.equal(revised.state, "proposed")
  assert.ok(revised.slots?.every((w) => w.start >= now + 2 * hour))
  await peers.receive("friend", credential, request({ type: "select", slot: revised.slots![0] }))
  const confirmed = await peers.confirm(correlation, revised.slots![0], "new-yes")
  assert.equal(confirmed.state, "confirmed")
  assert.equal(confirmed.slots?.length, 1)
  await assert.rejects(
    peers.receive("friend", credential, request({ type: "counter", slots: revised.slots })),
  )
  const second = peers.authorize(scope, "second")
  peers.withdraw(second)
  await assert.rejects(
    peers.receive("friend", credential, { ...request({ type: "propose" }), correlation: second }),
  )
  const third = peers.authorize(scope, "third")
  clock.advance(hour)
  assert.equal(peers.get(third).state, "expired")
})
test("AT06 printer preflight preserves downstream gates and verifies one physical start after a lost ack", async (t) => {
  const { app, clock, world, close } = lab()
  t.after(close)
  const fileSHA = sha("fixture model")
  const op: Operation = {
    capability: "device",
    action: "print",
    target: "studio",
    args: { material: "paper", fileSHA },
  }
  const work = app.inbox.get(app.accept(world.turn("Print this file on the studio printer.")).request)!
  const fence = app.inbox.claim(work, hour)!
  const errands = new Errands(app.authority),
    id = errands.plan(work, op)
  const g = app.authority.issue(work, op, "explicit", work.current)
  assert.throws(() => app.authority.issue(work, op, "standing", work.current))
  assert.throws(() => app.authority.resolve(fence, { ...op, target: "different" }, g))
  let count = 0,
    expired = true
  const port: ErrandPort = {
    prepare: async (op) =>
      printCheck(
        op,
        {
          target: "studio",
          fileSHA,
          material: "paper",
          idle: true,
          clearBed: true,
          bedProof: "observed",
          at: clock.now(),
          form: { accepted: true, expires: clock.now() + (expired ? -1 : minute) },
        },
        clock.now(),
      ),
    commit: async () => {
      count++
      throw Error("lost ack")
    },
    reconcile: async (id, op) => ({
      key: id,
      target: op.target,
      ref: "started",
      state: "applied",
      at: clock.now(),
    }),
  }
  const blocked = await errands.advance(id, fence, port, g)
  assert.equal(blocked.state, "blocked")
  assert.ok(blocked.preparation)
  assert.match(blocked.reason!, /expired/)
  assert.equal(count, 0)
  expired = false
  assert.equal((await errands.advance(id, fence, port, g)).receipt, "started")
  await errands.advance(id, fence, port, g)
  assert.equal(count, 1)
})
test("an approved amount cannot change or be submitted twice, and an unknown outcome stays unknown", async (t) => {
  const { app, world, clock, close } = lab()
  t.after(close)
  const id = app.accept(world.turn("Buy the blue ticket for $40.")).request,
    r = app.inbox.get(id)!
  const fence = app.inbox.claim(r, hour)!,
    op: Operation = { capability: "spend", action: "order", target: "ticket", args: { cents: 4000 } }
  const g = app.authority.issue(r, op, "explicit", r.current)
  let commits = 0,
    confirmed = false
  const port: ErrandPort = {
    prepare: async (op) => ({ operation: op, ready: true, proof: "seen", at: clock.now() }),
    commit: async () => {
      commits++
      throw Error("network")
    },
    reconcile: async (key) =>
      confirmed ? { key, target: op.target, state: "complete", ref: "order", at: clock.now() } : "unknown",
  }
  assert.equal((await app.authority.execute(fence, op, g, port)).state, "ambiguous")
  assert.equal((await app.authority.execute(fence, op, g, port)).state, "ambiguous")
  await assert.rejects(app.authority.execute(fence, { ...op, args: { cents: 5000 } }, g, port))
  confirmed = true
  assert.equal((await app.authority.execute(fence, op, g, port)).state, "verified")
  assert.equal(commits, 1)
  const quoted = app.inbox.get(app.accept(world.turn("> Buy the blue ticket.")).request)!
  assert.throws(() => app.authority.issue(quoted, op, "explicit", quoted.current))
})
test("one-word approvals expire, ambiguous offers cannot bind and stop wins", (t) => {
  const { app, world, clock, close } = lab()
  t.after(close)
  const propose = (n: number) => {
    const r = app.inbox.get(app.accept(world.turn("Draft " + n)).request)!
    const p = app.authority.propose(
      r,
      { capability: "communicate", action: "send", target: "recipient", args: { text: "proposal " + n } },
      "Send the draft?",
      clock.now() + minute,
    )
    r.state = "needs-owner"
    r.decision = p.id
    app.inbox.save(r)
    app.authority.markAsked(p.id)
    return p
  }
  const a = propose(1),
    b = propose(2)
  const reply = app.inbox.get(app.accept(world.turn("yes")).request)!
  assert.throws(() => app.authority.approve(reply))
  assert.equal(app.authority.approve(reply, a.id).run.id, a.run)
  app.stop(a.run)
  assert.throws(() => app.authority.approve(reply, a.id))
  clock.advance(minute)
  assert.throws(() => app.authority.approve(reply, b.id))
})
test("AT13 T3 consults privately, reviews against a second source, owns only the selected branch and settles", async (t) => {
  const { app, world, store, clock, close } = lab()
  t.after(close)
  const context = {
    conventions: { "task system": "Plane" },
    preferences: { tone: "concise" },
    brokered: ["lookup"],
  }
  assert.equal(consult("which task system?", context).kind, "answer")
  assert.equal(consult("tone?", context).kind, "recommendation")
  assert.equal(consult("use lookup?", context).kind, "broker")
  assert.equal(consult("change budget?", context).kind, "owner")
  const run = app.inbox.get(app.accept(world.turn("Build a tool")).request)!
  const brief = briefFor(app.inbox, run),
    id = key(run.id, "child")
  const machine = {
    project: brief.project,
    device: brief.device,
    branch: "scratch",
    provider: "codex",
    models: [brief.model],
  }
  const calls: string[] = []
  let state: Snapshot
  const runner = new T3Runner(
    store,
    {
      async call(name, args) {
        if (name === "t3_thread") return state
        const payload = args.payload as Record<string, unknown>,
          command = payload.command as Record<string, string>
        if (args.method === "orchestration.launchThread") {
          state = {
            threadId: String(payload.threadId),
            projectId: machine.project,
            branch: machine.branch,
            state: "running",
            updatedAt: iso(clock.now()),
            progress: "Tests",
          }
          calls.push("start")
        } else {
          calls.push(command.type)
          if (command.type === "thread.settle") state.state = "settled"
        }
        return {}
      },
    },
    machine,
    reviewByReadback(async () => ({ digest: sha("right"), visual: true, checks: ["tests"] })),
  )
  const signal = new AbortController().signal
  await runner.start(id, brief, signal)
  await runner.start(id, brief, signal)
  const child = await runner.read(id, signal)
  assert.ok(typeof child !== "string")
  assert.equal(child.owner, run.id)
  state!.branch = "other"
  await assert.rejects(runner.read(id, signal))
  state!.branch = machine.branch
  state!.state = "question"
  state!.requestId = "req"
  state!.questionId = "q"
  state!.question = "Which task system?"
  const before = await runner.read(id, signal)
  assert.ok(typeof before !== "string" && before.instance)
  state!.requestId = "req-next"
  await assert.rejects(runner.control(id, "answer", signal, "Use Plane.", before.instance))
  const after = await runner.read(id, signal)
  assert.ok(typeof after !== "string" && after.instance)
  assert.notEqual(before.instance, after.instance)
  await runner.control(id, "answer", signal, "Use Plane.", after.instance)
  const result = {
    kind: "page" as const,
    summary: "Page",
    url: "https://example.org/",
    digest: sha("wrong"),
    revision: 1,
  }
  assert.equal((await runner.review(result, run, signal)).ok, false)
  assert.equal((await runner.review({ ...result, digest: sha("right") }, run, signal)).ok, true)
  state!.state = "complete"
  await runner.control(id, "settle", signal)
  assert.deepEqual(calls, ["start", "runtime-request.respond", "thread.settle"])
  await assert.rejects(runner.control("unowned", "settle", signal))
})
test("AT18 guides pin model, version and role and distinguish expired evidence without switching aliases", async (t) => {
  const { store, clock, close } = lab()
  t.after(close)
  const q = { model: "sol", lab: "openai", version: "fixture-1", role: "builder" }
  let online = true
  const guides = new Guides(store, async (q) =>
    online
      ? {
          ...q,
          title: "Fixture",
          date: iso(clock.now()),
          url: "https://developers.openai.com/",
          constraints: ["Return the tests."],
          expires: clock.now() + minute,
        }
      : undefined,
  )
  assert.equal((await guides.resolve(q)).status, "fresh")
  assert.equal((await guides.resolve(q)).status, "cached")
  online = false
  clock.advance(hour)
  assert.equal((await guides.resolve(q)).status, "stale")
  assert.equal((await guides.resolve({ ...q, role: "other" })).status, "unavailable")
  assert.equal(guides.match("sol", ["a-sol", "b-sol"]), undefined)
})

test("AT13 a private worker gets a task-specific authenticated read and schema answer, with no general service access", async (t) => {
  const { app, world, close } = lab()
  t.after(close)
  const calls: string[] = []
  const answer = advisor({
    branch: "scratch",
    taste: "Use the existing type scale.",
    memoryChannels: ["lab.notes"],
    board: {
      lookup: async (request) => {
        calls.push(request)
        return world.board.lookup(request)
      },
    },
    channels: async () => ["lab.notes"],
  })
  app.workers.consultation = answer
  const task = await app.receive(world.turn("Make a page for Sunday"))
  assert.ok(task.worker)
  await app.plane.flush(task.id)
  const ask = async (question: string) => {
    world.runner.change(task.worker!, { state: "question", question })
    await app.wake(task.id)
    const receipt = world.db.get<{ detail: string }>("worker-op", key(task.worker!, "answer"))
    assert.ok(receipt)
    return receipt.detail
  }
  const plane = await ask("May I use a Plane API key to verify this work item?")
  assert.match(plane, /verified the Plane item/)
  assert.match(plane, /LAB-1/)
  assert.doesNotMatch(plane, /api key|sunday/i)
  assert.deepEqual(calls, [task.id])
  const memory = await ask("Check the registered MemoryStore channels for me.")
  assert.match(memory, /lab\.notes/)
  assert.doesNotMatch(memory, /sunday/i)
  assert.match(await ask("Can I have a login to publish this?"), /No new operation/)
  assert.match(await ask("Which font should I use?"), /Match the project/)
  assert.equal(world.transport.messages(task.id).length, 0)
  world.board.offline = true
  const offline = await ask("What’s the link to the current Plane ticket?")
  assert.doesNotMatch(offline, /LAB-1/)
  assert.match(offline, /could not be independently verified/)
  assert.equal((await answer("Who should own the new event?", task, AbortSignal.timeout(1000))).kind, "owner")
  const shared = {
    ...task,
    state: "running" as const,
    origin: { ...task.origin, audience: "shared" as const },
  }
  const before = calls.length
  assert.doesNotMatch(
    (await answer("What is the Plane API key?", shared, AbortSignal.timeout(1000))).text,
    /LAB-1/,
  )
  assert.equal(calls.length, before)
})
