import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { threadSnapshot, T3Runner, type T3Port } from "../src/adapters/t3.ts"
import { fixture } from "../src/fixture/app.ts"
import { Store } from "../src/core/store.ts"
import { Fault, iso, ManualClock, sha } from "../src/core/util.ts"
import { briefFor } from "../src/work/workers.ts"

const signal = new AbortController().signal
const initial = "gpt-82.2-sol"
const next = "gpt-82.10-sol"
const provider = "codex"
const result = {
  kind: "page",
  revision: 1,
  digest: sha("page"),
  url: "https://example.org/calendar",
  summary: "Calendar",
}
const clock = new ManualClock()
function projection(
  threadId = "thread",
  userMessageId = "message",
  model = initial,
  serial = 1,
  projectId = "project",
) {
  const modelSelection = { instanceId: provider, model }
  const providerInstanceId = provider,
    providerThreadId = "provider"
  const runId = "run" + serial,
    rootNodeId = "root" + serial,
    attemptId = "attempt" + serial,
    providerTurnId = "turn" + serial
  const status = "completed"
  return {
    thread: {
      id: threadId,
      projectId,
      branch: "main",
      updatedAt: iso(clock.now()),
      providerInstanceId,
      modelSelection,
    },
    runs: [
      {
        id: runId,
        threadId,
        userMessageId,
        ordinal: serial,
        activeAttemptId: attemptId,
        status,
        providerThreadId,
        providerInstanceId,
        modelSelection: { ...modelSelection },
      },
    ],
    attempts: [
      {
        id: attemptId,
        rootNodeId,
        runId,
        attemptOrdinal: 1,
        status,
        providerInstanceId,
        providerThreadId,
        providerTurnId,
      },
    ],
    providerTurns: [
      {
        id: providerTurnId,
        providerThreadId,
        ordinal: serial,
        status,
        runAttemptId: attemptId,
        model: model as string | undefined,
        promptDropped: false,
      },
    ],
    nodes: [
      {
        id: "output" + serial,
        threadId,
        runId,
        rootNodeId,
        providerThreadId,
        providerTurnId,
        runtimeRequestId: null as string | null,
        kind: "assistant_message",
        status,
      },
    ],
    messages: [
      {
        threadId,
        runId,
        nodeId: ("output" + serial) as string | null,
        role: "assistant",
        text: JSON.stringify(result),
        streaming: false,
      },
    ],
    runtimeRequests: [] as {
      id: string
      nodeId: string
      providerTurnId: string
      kind: string
      status: string
      responseCapability: { type: string }
    }[],
    turnItems: [] as unknown[],
  }
}
type Projection = ReturnType<typeof projection>
function active(p: Projection) {
  p.runs[0].status = p.attempts[0].status = p.providerTurns[0].status = "running"
  p.messages[0].text = JSON.stringify({ checkpoint: "Calendar dates verified" })
  return p
}

test("a protocol 2 read never borrows output, identity or checkpoints from a previous run or a superseded attempt", () => {
  const before = projection(),
    p = projection("thread", "second", next, 2)
  p.runs.push(...before.runs)
  p.attempts.push(...before.attempts)
  p.providerTurns.push(...before.providerTurns)
  p.nodes.push(...before.nodes)
  const old = { ...before.messages[0], text: JSON.stringify({ ...result, summary: "Stale" }) }
  p.messages.push(
    old,
    { ...old, runId: "run2" },
    { ...old, runId: "run2", nodeId: "output2", streaming: true },
  )
  const current = threadSnapshot({ threadId: p.thread.id, projection: p })
  assert.deepEqual(current.artifact, result)
  assert.equal(current.reported, next)
  assert.equal(current.modelConflict, undefined)
  p.attempts[0].attemptOrdinal = 2
  p.attempts[1].runId = "run2"
  p.attempts[1].status = "superseded"
  p.nodes[1].runId = "run2"
  p.messages.shift()
  assert.equal(threadSnapshot(p).artifact, undefined)
  active(p)
  p.messages[0].runId = "run2"
  assert.doesNotMatch(threadSnapshot(p).progress, /dates verified/)
  p.messages.unshift({ ...p.messages[0], nodeId: "output2" })
  assert.match(threadSnapshot(p).progress, /dates verified/)
  p.providerTurns[0].model = undefined
  assert.equal(threadSnapshot(p).reported, undefined)
  p.providerTurns[0].promptDropped = true
  assert.throws(() => threadSnapshot(p))
})
test("only one pending live question from this attempt is answerable", () => {
  const p = active(projection())
  const q = {
    ...p.nodes[0],
    id: "q",
    kind: "user_input_request",
    runtimeRequestId: "request",
    status: "waiting",
  }
  p.nodes.push(q)
  p.runs[0].status = "waiting"
  const request = {
    id: "request",
    kind: "user_input",
    nodeId: q.id,
    providerTurnId: q.providerTurnId,
    status: "pending",
    responseCapability: { type: "live" },
  }
  p.runtimeRequests.push(request)
  const item = {
    type: "user_input_request",
    requestId: "request",
    threadId: q.threadId,
    runId: q.runId,
    nodeId: q.id,
    providerTurnId: q.providerTurnId,
    questions: [{ id: "choice", question: "Which week?" }],
  }
  p.turnItems.push(item)
  const s = threadSnapshot(p)
  assert.equal(s.state, "question")
  assert.equal(s.question, "Which week?")
  assert.equal(s.questionId, "choice")
  for (const change of [
    { kind: "auth_refresh" },
    { kind: "approval" },
    { responseCapability: { type: "message" } },
    { nodeId: "foreign" },
    { status: "resolved" },
    { providerTurnId: "previous" },
  ]) {
    p.runtimeRequests = [{ ...request, ...change }]
    assert.equal(threadSnapshot(p).question, undefined)
  }
  p.runtimeRequests = [request]
  for (const change of [
    { questions: [...item.questions, ...item.questions] },
    { type: "secret_request" },
    { responseMode: "message" },
    { runId: "other" },
  ]) {
    p.turnItems = [{ ...item, ...change }]
    assert.equal(threadSnapshot(p).question, undefined)
  }
})
test("mixed thread identities, partial completion and ambiguous ordinals fail closed", () => {
  const p = projection()
  assert.throws(() => threadSnapshot({ threadId: "wrong", projection: p }))
  assert.throws(() => threadSnapshot({ ...p, runs: [...p.runs, { ...p.runs[0], id: "run3" }] }))
  assert.throws(() => threadSnapshot({ ...p, providerTurns: [] }))
  assert.throws(() => threadSnapshot({ ...p, attempts: [] }))
  p.providerTurns[0].status = "running"
  assert.throws(() => threadSnapshot(p))
})

async function builder(t: TestContext, driftOnLaunch = false) {
  const root = mkdtempSync(join(tmpdir(), "builder-observe-"))
  const f = fixture(root, { auto: false, persist: false, clock })
  const run = f.app.inbox.get(f.app.accept(f.world.turn("Build a calendar page")).request)!
  const brief = briefFor(f.app.inbox, run)
  brief.model = initial
  const machine = { project: brief.project, device: brief.device, branch: "main", models: ["sol"], provider }
  const path = join(root, "readback.db")
  let db = new Store(path, clock)
  t.after(async () => {
    db.close()
    await f.app.drain()
    f.close()
    rmSync(root, { recursive: true, force: true })
  })
  const calls: {
    type: string
    messageId: string
    text: string
    modelSelection?: { model: string }
    dispatchMode?: { type: string }
  }[] = []
  let remote = projection(),
    current = initial,
    reads = 0,
    loseAck = false
  const port: T3Port = {
    async call(name, args) {
      assert.equal(name, "t3_call")
      assert.equal(args.machine, machine.device)
      const { threadId, initialMessage, command, fields } = args.payload as {
        threadId: string
        initialMessage: { messageId: string }
        command: (typeof calls)[number]
        fields: string[]
      }
      switch (args.method) {
        case "orchestration.launchThread":
          remote = projection(threadId, initialMessage.messageId, initial, 1, machine.project)
          const ack = structuredClone(remote)
          ack.providerTurns[0].model = driftOnLaunch ? next : undefined
          return { threadId, projection: ack }
        case "orchestration.getThreadProjection":
          assert.equal(threadId, remote.thread.id)
          assert.ok(fields.includes("providerTurns"))
          return remote
        case "orchestration.dispatchCommand":
          calls.push(command)
          if (loseAck) throw new Fault("unavailable")
          return {}
        default:
          assert.fail("unexpected controller method")
      }
    },
  }
  function connect() {
    const runner = new T3Runner(db, port, machine, async () => ({ ok: true, proof: "checked" }))
    runner.projection = true
    runner.resolveModel = async (family, effort, _, refresh) => {
      assert.equal(family, "sol")
      assert.equal(effort, brief.effort)
      assert.equal(refresh, true)
      reads++
      return current
    }
    return runner
  }
  let runner = connect()
  const start = runner.start("child", brief, signal)
  if (driftOnLaunch) await assert.rejects(start, (e) => e instanceof Fault && e.code === "model-changed")
  else await start
  return {
    calls,
    get runner() {
      return runner
    },
    get remote() {
      return remote
    },
    get reads() {
      return reads
    },
    held() {
      return db
        .rows<{ mismatch?: boolean }>("metric", { group: run.id })
        .some((x) => x.data.mismatch === true)
    },
    metrics() {
      return db
        .rows<{ name: string; selected: string; reported: boolean }>("metric", { group: run.id })
        .map((x) => x.data)
        .filter((x) => x.name === "model-request")
        .map((x) => [x.selected, x.reported])
    },
    restart() {
      db.close()
      db = new Store(path, clock)
      runner = connect()
    },
    change() {
      current = next
    },
    lose() {
      loseAck = true
    },
    advance() {
      remote = projection(remote.thread.id, calls.at(-1)!.messageId, current, 2, machine.project)
    },
  }
}
test("requested releases survive a restart. Only an upstream turn can confirm them", async (t) => {
  const x = await builder(t)
  x.remote.providerTurns[0].model = undefined
  await x.runner.read("child", signal)
  x.restart()
  x.change()
  assert.deepEqual(x.metrics(), [[initial, false]])
  x.remote.providerTurns[0].model = initial
  for (let i = 0; i < 3; i++) {
    const c = await x.runner.read("child", signal)
    assert.ok(typeof c === "object")
    assert.deepEqual(c.artifact, result)
  }
  assert.deepEqual(x.metrics(), [
    [initial, false],
    [initial, true],
  ])
  assert.equal(x.calls.length, 0)
  assert.equal(x.reads, 1)
})
test("a different release or provider blocks the output and all replies, while an owned run can still be interrupted", async (t) => {
  const x = await builder(t)
  const p = active(x.remote)
  x.restart()
  const read = () => x.runner.read("child", signal)
  const held = (e: unknown) => e instanceof Fault && e.code === "model-changed"
  p.thread.providerInstanceId = "another"
  await assert.rejects(read, held)
  p.thread.providerInstanceId = provider
  p.runs[0].modelSelection.model = next
  await assert.rejects(read, held)
  p.runs[0].modelSelection.model = initial
  p.providerTurns[0].model = next
  await assert.rejects(read, held)
  await assert.rejects(x.runner.control("child", "revise", signal, "Check"), held)
  const safe = await x.runner.read("child", signal, "cancel")
  assert.ok(typeof safe === "object")
  assert.equal(safe.artifact, undefined)
  assert.doesNotMatch(safe.progress, /Calendar/)
  await x.runner.control("child", "cancel", signal, undefined, safe.instance)
  assert.deepEqual(
    x.calls.map((x) => x.type),
    ["run.interrupt"],
  )
  assert.equal(x.held(), true)
  p.runs[0].userMessageId = "another"
  await assert.rejects(x.runner.control("child", "cancel", signal))
  assert.equal(x.calls.length, 1)
})
test("a repair resolves a fresh family release and reconciles a lost acknowledgment by message across restarts", async (t) => {
  const x = await builder(t)
  const c = await x.runner.read("child", signal)
  assert.ok(typeof c === "object")
  x.change()
  x.lose()
  x.runner.guidance = async (model) => ["Specific guidance for " + model]
  await assert.rejects(
    x.runner.control("child", "revise", signal, "Make the score legible", c.instance),
    (e) => e instanceof Fault && e.code === "unavailable",
  )
  assert.equal(x.calls[0].modelSelection?.model, next)
  assert.match(x.calls[0].text, /Specific guidance for gpt-82\.10-sol/)
  assert.doesNotMatch(x.calls[0].text, /82\.2-sol/)
  assert.equal(x.reads, 3)
  x.restart()
  await assert.rejects(x.runner.read("child", signal))
  await assert.rejects(x.runner.control("child", "revise", signal, "Make the score legible", c.instance))
  x.advance()
  x.remote.runs[0].userMessageId = "unrelated"
  await assert.rejects(x.runner.read("child", signal))
  x.remote.runs[0].userMessageId = x.calls[0].messageId
  const repaired = await x.runner.read("child", signal)
  assert.ok(typeof repaired === "object")
  assert.notEqual(repaired.instance, c.instance)
  assert.deepEqual(x.metrics(), [
    [initial, false],
    [initial, true],
    [next, true],
  ])
  assert.equal(x.calls.length, 1)
})
test("steering a running builder never silently substitutes a new release", async (t) => {
  const x = await builder(t)
  active(x.remote)
  x.change()
  await x.runner.control("child", "revise", signal, "Resume")
  assert.equal(x.calls[0].dispatchMode?.type, "steer_active")
  assert.equal(x.calls[0].modelSelection, undefined)
  assert.equal(x.reads, 1)
})

test("a conflict in the launch response stays held across a restart even if later observations omit or correct it", async (t) => {
  const x = await builder(t, true)
  x.restart()
  assert.equal(x.held(), true)
  for (const model of [undefined, initial]) {
    x.remote.providerTurns[0].model = model
    await assert.rejects(
      x.runner.read("child", signal),
      (e) => e instanceof Fault && e.code === "model-changed",
    )
  }
  assert.equal(x.calls.length, 0)
})

for (const drift of [false, true]) {
  test(
    "an end-to-end provider statement " +
      (drift
        ? "quarantines a conflicting result before independent review"
        : "links the checked result and settles the owned run"),
    async (t) => {
      const root = mkdtempSync(join(tmpdir(), "builder-controller-")),
        f = fixture(root, { clock, auto: false, persist: false })
      t.after(async () => {
        await f.app.drain()
        f.close()
        rmSync(root, { force: true, recursive: true })
      })
      const machine = { ...f.app.settings.worker, provider, branch: "main", models: ["sol"] }
      let remote: Projection,
        settled = false,
        reviews = 0
      const commands: string[] = []
      const runner = new T3Runner(
        f.store,
        {
          async call(name, args) {
            assert.equal(name, "t3_call")
            const payload = args.payload as {
              threadId: string
              initialMessage: { messageId: string }
              command: { type: string }
            }
            if (args.method === "orchestration.launchThread") {
              commands.push("launch")
              remote = projection(
                payload.threadId,
                payload.initialMessage.messageId,
                initial,
                1,
                machine.project,
              )
              if (drift) remote.providerTurns[0].model = next
              return { threadId: payload.threadId, projection: remote }
            }
            if (args.method === "orchestration.getThreadProjection") {
              return { ...remote, thread: { ...remote.thread, settledAt: settled ? iso(clock.now()) : null } }
            }
            assert.equal(args.method, "orchestration.dispatchCommand")
            commands.push(payload.command.type)
            settled = payload.command.type === "thread.settle"
            return {}
          },
        },
        machine,
        async (a) => {
          reviews++
          assert.deepEqual(a, result)
          return { ok: true, proof: "checked" }
        },
      )
      runner.resolveModel = async () => initial
      runner.projection = true
      f.app.workers.runner = runner
      const done = await f.app.receive(f.world.turn("Build a printable calendar page"))
      assert.equal(done.state, drift ? "failed" : "done")
      assert.equal(done.outcome?.url, drift ? undefined : result.url)
      assert.equal(reviews, drift ? 0 : 1)
      assert.deepEqual(commands, ["launch", "thread.settle"])
      assert.equal(f.store.rows("worker-control").length, 0)
      const status = await f.app.receive(f.world.turn("/model last"))
      assert.match(status.outcome!.text, drift ? /provider mismatch.*held/ : /provider reported/)
      assert.ok(status.outcome!.text.includes(initial))
      assert.ok(!status.outcome!.text.includes(next))
    },
  )
}
