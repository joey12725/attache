import { spawnSync } from "node:child_process"
import { test, type TestContext } from "node:test"
import { lensRow } from "./helpers/lenses.ts"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { day, hour, iso, ManualClock, minute, Fault } from "../src/core/util.ts"
import { Http } from "../src/adapters/http.ts"
import { MemoryStore } from "../src/adapters/memory-store.ts"
import type { Composio } from "../src/adapters/communication.ts"
import { WaveEvidence } from "../src/adapters/wave.ts"
import { fixture } from "../src/fixture/app.ts"
import type { Commitment } from "../src/work/intake.ts"
import { Interchange } from "../src/ops/interchange.ts"

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "wave-check-"))
  const clock = new ManualClock()
  const f = fixture(root, { clock, persist: false }),
    { install, app, store } = f
  t.after(async () => {
    await app.drain()
    f.close()
    rmSync(root, { recursive: true, force: true })
  })
  const now = clock.now(),
    at = now - 2 * day,
    known = now - minute
  const session = "sample",
    utterance = "sample:1",
    version = 1
  const speech = "I'll bring Rae the fabric tomorrow."
  const lens = {
    session,
    utterance,
    version,
    known,
    acceptance: speech,
    action: "Bring the fabric",
    counterparty: "Rae",
    topic: "quilting",
    occasion: "club",
    waitingOn: "Rae",
    remind: true,
    due: now + hour,
    accepted: true,
    quoted: false,
    confidence: 0.99,
    resolvedIdentity: true,
    groupSize: 2,
  }
  const row = {
    session,
    ref: session,
    version,
    known: iso(known),
    recorded: iso(at),
    ignored: null,
    total: 1,
    turn: utterance,
    turn_id: 301,
    speaker: "owner",
    quote: speech,
    turn_time: iso(at),
    turn_known: iso(known),
    turn_version: version,
    turn_ignored: null,
  }
  const source = {
    rows: [row] as object[],
    lens: [lens] as object[],
    down: false,
    joined: undefined as object[] | undefined,
    exact: 0,
    original: 301,
  }
  const api = new Http("https://data.invalid", undefined, async (url, init) => {
    if (url.pathname === "/v1/sql") {
      if (source.down) throw Error("offline")
      const { statement } = JSON.parse(String(init.body))
      if (statement.includes("JOIN api.lens_promises")) {
        assert.match(statement, /t\.id=301/)
        assert.match(statement, /ANY\(l\.source_message_ids\)/)
        assert.doesNotMatch(statement, /Rae|fabric|sample:1/)
        source.exact++
        return Response.json({ rows: source.joined ?? [] })
      }
      assert.match(statement, /NOT EXISTS/)
      assert.match(statement, /recordings\.wave/)
      assert.doesNotMatch(statement, /payload|device|place|speaker_label/)
      return Response.json({ rows: source.rows })
    }
    assert.equal(url.pathname, "/v1/lenses/promises/rows")
    return Response.json({
      rows: source.lens.map((x, i) =>
        lensRow("promises", "wave", x, (x as typeof lens).known ?? known, i, source.original),
      ),
      row_count: source.lens.length,
    })
  })
  const wave = new WaveEvidence(store, new MemoryStore(api, api), {
    ownerHandle: "owner",
    commitments: "promises",
  })
  wave.intake = install.intake
  install.intake.current = (c) => wave.valid(c)
  install.wiring.wave = wave
  const hub = new Interchange(store, {} as Composio, {}, app.settings.profile.timeZone),
    endpoint = hub.bind(install)
  install.intake.check = hub.resolve
  const call = (project: string, route: string, body: unknown) =>
    endpoint("/v1/" + route, body, { id: "evidence", project, role: "source", environment: "fixture" })
  const backup = (body: unknown) => call("wave.backup", "wave/evidence", body)
  const fallback = {
    session,
    recorded: at,
    known,
    version,
    transcript: speech,
    speaker: "owner",
    verified: true,
    utterance,
  }
  const resolutions = (answered = false) =>
    call("resolution", "resolutions", {
      topic: "quilting",
      occasion: "club",
      counterparty: "Rae",
      through: clock.now(),
      complete: true,
      rows: answered
        ? [
            {
              ref: "cross-channel",
              actor: "Rae",
              topic: "quilting",
              occasion: "club",
              kind: "answered",
              verified: true,
              observed: clock.now(),
              known: clock.now(),
            },
          ]
        : [],
    })
  const read = () =>
    wave.report(
      { through: clock.now(), from: now - day, date: "2026-12-11", windows: {} },
      new AbortController().signal,
      hub.resolve,
    )
  return { ...f, clock, now, row, lens, source, wave, read, resolutions, call, fallback, backup }
}

test("Wave verifies the exact attributed turn, withholds an unverified obligation, deduplicates retries and reconciles an answer", async (t) => {
  const { clock, read, world, store, install, resolutions } = setup(t)
  assert.equal((await read()).stories.length, 0)
  assert.equal(store.rows("intake").length, 1)
  await resolutions()
  assert.equal((await read()).stories.length, 1)
  await install.intake.poll()
  assert.equal(world.board.creates, 1)
  const second = await read()
  assert.equal(second.stories.length, 1)
  assert.equal(second.feed.state, "partial")
  assert.equal(
    store.rows<{ name: string }>("metric").filter((r) => r.data.name === "transcript-check").length,
    1,
  )
  assert.equal(store.rows("intake").length, 1)
  clock.advance(hour)
  await resolutions(true)
  assert.equal((await read()).stories.length, 0)
  await install.intake.poll()
  assert.equal(world.transport.sends, 0)
  assert.equal(store.rows("intake")[0].status, "closed")
  assert.equal(store.rows("run")[0].status, "done")
  assert.equal(world.board.creates, 1)
})

test("unattributed, ignored, quoted or edited turns never become work, even with a confident owner label in the lens", async (t) => {
  const { lens, row, read, resolutions, store, source, world, call, install } = setup(t)
  await resolutions()
  for (const edit of [
    { speaker: "guest" },
    { speaker: null },
    { ignored: "music" },
    { turn_ignored: "TV" },
    { turn_version: 2 },
    { quote: "No, someone else will bring that." },
  ]) {
    source.rows = [{ ...row, ...edit }]
    assert.equal((await read()).stories.length, 0)
  }
  source.rows = [row]
  for (const patch of [
    { quoted: true },
    { groupSize: 14 },
    { confidence: 0.85 },
    { accepted: false },
    { resolvedIdentity: false },
    { known: lens.known + hour },
  ]) {
    source.lens = [{ ...lens, ...patch }]
    assert.equal((await read()).stories.length, 0)
  }
  await assert.rejects(
    call("wave", "commitments", {
      source: "wave",
      actor: "fixture:owner",
      ref: "unlinked",
      version: 1,
      topic: "meeting",
      occasion: "one",
      observed: lens.known,
      known: lens.known,
      confidence: 1,
      waitingOn: "Kai",
      accepted: true,
      counterparty: "Kai",
      action: "Call Kai",
      acceptance: "I will call Kai",
    }),
    /auth/,
  )
  await install.intake.poll()
  assert.equal(store.rows("intake").length, 0)
  assert.equal(world.board.creates + world.transport.sends, 0)
})

test("a verified backup accepts strings and utterances when ingestion lags, retains hashes and never overrides suppressed primary turns", async (t) => {
  const { source, store, lens, row, read, resolutions, fallback, backup, call } = setup(t)
  await resolutions()
  source.rows = []
  await assert.rejects(call("mail", "wave/evidence", fallback), /auth/)
  assert.deepEqual(await backup(fallback), { accepted: true })
  assert.deepEqual(await backup(fallback), { accepted: false })
  await assert.rejects(backup({ ...fallback, transcript: "Edited in place" }), /conflict/)
  assert.equal((await read()).stories.length, 1)
  const data = JSON.stringify(store.rows("wave-backup"))
  assert.ok(!data.includes(fallback.transcript))
  assert.ok(!data.includes(fallback.session))
  const utterances = [
    { text: lens.acceptance, id: "other:2", speaker: "owner", verified: true, at: fallback.recorded },
  ]
  await backup({ ...fallback, session: "other", transcript: { utterances } })
  source.down = true
  source.lens = [{ ...lens, session: "other", utterance: "other:2", occasion: "week two" }]
  await read()
  assert.equal(store.rows("intake").length, 2)
  assert.equal(store.rows("grant").length, 0)
  source.down = false
  source.rows = [{ ...row, ignored: "false positive" }]
  source.lens = [lens]
  assert.equal((await read()).stories.length, 0)
})

test("a correction invalidates an open reminder before delivery and a new verified acceptance with the same meaning replaces it", async (t) => {
  const { clock, row, lens, source, read, resolutions, install, world, store, wave } = setup(t)
  await resolutions()
  await read()
  await install.intake.poll()
  const id = store.rows("intake")[0].id
  assert.ok(wave.valid(store.get<{ item: Commitment }>("intake", id)!.item))
  clock.advance(hour)
  const known = clock.now()
  source.rows = [{ ...row, turn_version: 2, turn_known: iso(known), quote: "I can't bring it." }]
  await resolutions()
  assert.equal((await read()).stories.length, 0)
  await install.intake.poll()
  assert.equal(store.rows("intake")[0].status, "held")
  assert.equal(world.transport.sends, 0)
  const revised = "I can bring the red fabric after all."
  source.lens = [{ ...lens, version: 3, known, acceptance: revised, action: "Bring the red fabric" }]
  source.rows = [{ ...row, turn_version: 3, turn_known: iso(known), quote: revised }]
  assert.equal((await read()).stories.length, 1)
  await install.intake.poll()
  assert.equal(world.transport.messages()[0].text, "Bring the red fabric")
  assert.equal(world.transport.sends, 1)
  assert.equal(world.board.creates, 1)
  assert.equal(store.rows("intake").length, 1)
})

test("a reply that lands during a cross-channel check fences its result and every cached owner view immediately", async (t) => {
  const { app, world, clock, read, resolutions, install, store } = setup(t)
  const ask = (s: string) => app.receive(world.turn(s))
  await resolutions()
  await read()
  await install.intake.poll()
  const id = store.rows("intake")[0].id
  const listed = await ask("What's due today?")
  assert.match(listed.outcome!.text, /Bring the fabric/)
  const tasks = await ask("What's on my plate?")
  assert.match(tasks.outcome!.text, /Bring the fabric/)
  const prior = install.intake.check
  clock.advance(hour)
  await resolutions()
  install.intake.check = async (c, s) => {
    const old = await prior(c, s)
    clock.advance(1)
    await resolutions(true)
    return old
  }
  await install.intake.poll()
  assert.equal(world.transport.messages(id).length, 0)
  assert.equal(app.inbox.get(id)?.state, "waiting")
  assert.equal((await ask("Mark the first one done.")).state, "failed")
  assert.equal((await ask("Mark LAB-1 done.")).state, "failed")
  const hidden = await ask("Show my tasks.")
  assert.match(hidden.outcome!.text, /couldn’t verify/)
  assert.doesNotMatch(hidden.outcome!.text, /fabric|Rae/)
  assert.doesNotMatch((await ask("What’s on deck?")).outcome!.text, /fabric|Rae/)
  assert.doesNotMatch((await ask("What's due today?")).outcome!.text, /fabric|Rae/)
  install.intake.check = prior
  await install.intake.poll()
  assert.equal(app.inbox.get(id)?.proof, "cross-channel")
  assert.equal(world.board.items()[0].projection.state, "done")
  assert.equal(world.transport.messages(id).length, 0)
})

for (const answered of [true, false]) {
  test(
    "a changed resolution during delivery suppresses the old submission, followed by " +
      (answered ? "a verified close" : "one fresh notification"),
    async (t) => {
      const { app, world, clock, read, resolutions, install, store } = setup(t)
      await resolutions()
      await read()
      await install.intake.poll()
      const id = store.rows("intake")[0].id
      clock.advance(hour)
      await resolutions()
      const send = app.outbox.transport.send.bind(app.outbox.transport)
      let intercepted = 0
      app.outbox.transport.send = async (m, s, eligible) => {
        assert.equal(m.ref, id)
        assert.equal(eligible?.(), true)
        clock.advance(10)
        await resolutions(answered)
        if (eligible?.() === false) {
          intercepted++
          throw new Fault("expired")
        }
        return send(m, s, eligible)
      }
      await install.intake.poll()
      assert.equal(intercepted, 1)
      assert.equal(world.transport.sends, 0)
      app.outbox.transport.send = send
      await install.intake.poll()
      clock.advance(minute)
      await resolutions(answered)
      await install.intake.poll()
      assert.equal(world.transport.messages(id).length, answered ? 0 : 1)
      assert.equal(app.inbox.get(id)?.state, answered ? "done" : "waiting")
      assert.equal(world.board.creates, 1)
    },
  )
}

test("a withdrawal hides an active task before its next wake, even from a recent numbered list", async (t) => {
  const { app, world, clock, read, resolutions, install, source, row, store } = setup(t)
  const ask = (s: string) => app.receive(world.turn(s))
  await resolutions()
  await read()
  await install.intake.poll()
  const id = store.rows("intake")[0].id
  assert.match((await ask("What's on my plate?")).outcome!.text, /Bring the fabric/)
  clock.advance(100)
  source.rows = [{ ...row, turn_version: 2, turn_known: iso(clock.now()), quote: "I can't come." }]
  assert.equal((await read()).stories.length, 0)
  assert.equal((await ask("Mark that one done.")).state, "failed")
  assert.equal((await ask("Complete LAB-1.")).state, "failed")
  assert.doesNotMatch((await ask("What's on my plate?")).outcome!.text, /fabric|Rae/)
  assert.doesNotMatch((await ask("What's due today?")).outcome!.text, /fabric|Rae/)
  assert.deepEqual(await install.tasks.search("fabric"), [])
  assert.equal(app.inbox.get(id)?.proof, undefined)
  assert.equal(world.board.items()[0].projection.state, "waiting")
  await install.intake.poll()
  assert.equal(store.rows("intake")[0].status, "held")
})

test("a reply arriving during preparation of a morning card cannot enter the returned report", async (t) => {
  const { clock, now, resolutions, install, read, wave } = setup(t)
  await resolutions()
  await read()
  await install.intake.poll()
  const data = await wave.report(
    { through: clock.now(), from: now - day, date: "2026-12-11", windows: {} },
    new AbortController().signal,
    async (c, s) => {
      const old = await install.intake.check(c, s)
      clock.advance(1)
      await resolutions(true)
      return old
    },
  )
  assert.deepEqual(data.stories, [])
  assert.equal(data.feed.state, "partial")
})

test("an edited commitment replaces the exact source. A delayed earlier version cannot resurrect it", async (t) => {
  const { app, clock, world, install, store } = setup(t)
  const owner = app.settings.profile.principalRef
  install.intake.check = async () => ({ through: clock.now(), rows: [], complete: true })
  const first: Commitment = {
    ref: "chat-a",
    actor: owner,
    principal: owner,
    counterparty: "friend",
    version: 2,
    source: "chat",
    observed: clock.now() - minute,
    known: clock.now(),
    accepted: true,
    action: "Bring the frame",
    acceptance: "I'll bring the frame.",
    topic: "exhibit",
    occasion: "dinner",
    waitingOn: owner,
    due: clock.now(),
    confidence: 1,
    remind: true,
  }
  const id = install.intake.add(first)!
  await install.intake.poll()
  assert.equal(world.transport.messages(id).length, 1)
  assert.equal(install.intake.add({ ...first, action: "Another action" }), undefined)
  assert.equal(install.intake.add({ ...first, version: 1, observed: clock.now() }), undefined)
  clock.advance(minute)
  assert.equal(
    install.intake.add({
      ...first,
      version: 3,
      action: "Bring the prints",
      acceptance: "I’ll bring prints.",
      known: clock.now(),
      due: clock.now() + minute,
    }),
    id,
  )
  await install.intake.poll()
  assert.equal(world.transport.messages(id).length, 1)
  clock.advance(minute)
  await install.intake.poll()
  assert.deepEqual(
    world.transport.messages(id).map((x) => x.text),
    ["Bring the frame", "Bring the prints"],
  )
  assert.equal(world.board.creates, 1)
  assert.equal(store.rows("intake").length, 1)
})

for (const phase of ["before-stage", "after-send"]) {
  test(
    "a killed promise worker checks the original receipt on boot and delivers exactly once — " + phase,
    async (t) => {
      const root = mkdtempSync(join(tmpdir(), "attache-promise-"))
      t.after(() => rmSync(root, { recursive: true, force: true }))
      const child = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
     import {fixture} from "./src/fixture/app.ts"
     import {ManualClock,minute} from "./src/core/util.ts"
     const clock=new ManualClock()
     const {app,install,world}=fixture(process.argv[1],{clock,auto:false})
     const owner=app.settings.profile.principalRef, now=clock.now()
     install.intake.check=async()=>({through:clock.now(),complete:true,rows:[]})
     const id=install.intake.add({ref:"chat",source:"chat",version:1,observed:now-minute,known:now,
       principal:owner,actor:owner,counterparty:"friend",topic:"camera",occasion:"outing",action:"Bring the tripod",
       acceptance:"I'll bring the tripod.",waitingOn:owner,confidence:1,accepted:true,due:now+minute,remind:true})
     await install.intake.poll()
     clock.advance(minute)
     if(process.argv[2]==="before-stage")app.outbox.stage=()=>process.kill(process.pid,"SIGKILL")
     else world.transport.onSend=m=>{if(m.ref===id)process.kill(process.pid,"SIGKILL")}
     await install.intake.poll()
   `,
          root,
          phase,
        ],
        { encoding: "utf8", timeout: 25000 },
      )
      assert.equal(child.signal, "SIGKILL", child.stderr)
      const clock = new ManualClock()
      clock.advance(minute + 250)
      const f = fixture(root, { clock, auto: false })
      t.after(() => f.close())
      const { app, install, world, store } = f,
        id = store.rows("intake")[0].id
      assert.equal(world.transport.messages(id).length, phase === "after-send" ? 1 : 0)
      let reads = 0
      install.intake.check = async () => {
        reads++
        return { through: clock.now(), complete: true, rows: [] }
      }
      await install.poll(true)
      await install.poll(true)
      assert.equal(reads, 1)
      assert.equal(world.transport.sends, phase === "after-send" ? 0 : 1)
      assert.deepEqual(
        world.transport.messages(id).map((m) => m.text),
        ["Bring the tripod"],
      )
      assert.equal(store.get<{ reminded: boolean }>("intake", id)!.reminded, true)
      assert.equal(world.board.items().length, 1)
      assert.equal(app.inbox.get(id)?.state, "waiting")
      assert.equal(store.rows("outbox", { status: "delivered" }).length, 1)
    },
  )
}
test("a superseded Plane mirror cannot authorize a newer promise, even with a matching item ID and current key", async (t) => {
  const { app, world, clock, install, store } = setup(t)
  const owner = app.settings.profile.principalRef
  install.intake.check = async () => ({ through: clock.now(), complete: true, rows: [] })
  const first: Commitment = {
    ref: "msg",
    source: "sms",
    actor: owner,
    principal: owner,
    observed: clock.now() - minute,
    known: clock.now(),
    version: 1,
    confidence: 1,
    accepted: true,
    topic: "archive",
    occasion: "friday",
    counterparty: "club",
    action: "Bring a camera",
    acceptance: "I'll bring a camera.",
    waitingOn: owner,
    due: clock.now() + hour,
  }
  const id = install.intake.add(first)!
  await install.intake.poll()
  const ask = (s: string) => app.receive(world.turn(s))
  const port = install.tasks.port!
  const previous = await port.task("LAB-1", new AbortController().signal)
  clock.advance(1000)
  install.intake.add({
    ...first,
    version: 2,
    known: clock.now(),
    action: "Bring the negatives",
    acceptance: "I’ll bring the negatives instead.",
  })
  await install.intake.poll()
  const task = port.task,
    open = port.openTasks
  port.task = async () => previous
  port.openTasks = async () => [previous]
  assert.doesNotMatch((await ask("What's due today?")).outcome!.text, /camera|negatives/)
  assert.equal((await ask("Mark LAB-1 done.")).state, "failed")
  assert.equal(app.inbox.get(id)?.state, "waiting")
  port.task = task
  port.openTasks = open
  await install.tasks.refresh(true)
  const result = await ask("What's due today?")
  assert.match(result.outcome!.text, /Bring the negatives/)
  assert.doesNotMatch(result.outcome!.text, /camera/)
  assert.equal((await ask("Mark the first one done.")).state, "done")
  assert.equal(store.rows("intake")[0].status, "closed")
})

test("a later Wave review can withdraw a quote without altering the transcript. A stale classification cannot restore it", async (t) => {
  const { read, clock, install, source, lens, world, store, resolutions } = setup(t)
  await resolutions()
  assert.equal((await read()).stories.length, 1)
  await install.intake.poll()
  assert.equal(world.board.creates, 1)
  clock.advance(hour)
  await resolutions()
  source.lens = [{ ...lens, quoted: true, known: clock.now() }, lens]
  assert.equal((await read()).stories.length, 0)
  source.lens = [lens]
  assert.equal((await read()).stories.length, 0)
  await install.intake.poll()
  assert.equal(store.rows("intake")[0].status, "held")
  assert.equal(world.transport.sends, 0)
  assert.equal(world.board.creates, 1)
})
test("the first conflicting attribution stays out in either order, including when the rejected version arrives before an older approval", async (t) => {
  const { read, clock, install, source, lens, world, store, resolutions } = setup(t)
  await resolutions()
  for (const rows of [[lens, { ...lens, accepted: false }], [{ ...lens, accepted: false }, lens], [lens]]) {
    source.lens = rows
    assert.equal((await read()).stories.length, 0)
  }
  assert.equal(store.rows("intake").length, 0)
  source.lens = [{ ...lens, known: clock.now() }]
  assert.equal((await read()).stories.length, 1)
  source.lens = [{ ...lens, accepted: false, known: clock.now() - 1 }]
  await read()
  await install.intake.poll()
  assert.equal(store.rows("intake")[0].status, "pending")
  assert.equal(world.board.creates, 1)
  assert.equal(world.transport.sends, 0)
})

function chatRecord(owner: string, now: number) {
  return {
    source: "chat" as const,
    ref: "file-one",
    version: 1,
    observed: now - minute,
    known: now,
    actor: owner,
    counterparty: "Rae",
    topic: "quilting",
    occasion: "club",
    action: "Bring the fabric",
    acceptance: "I’ll bring the fabric Saturday.",
    waitingOn: "Rae",
    confidence: 1,
    accepted: true,
    remind: true,
    due: now + hour,
  }
}
test("a corrected source prevents a due reminder during a pending lookup and before a delayed original", async (t) => {
  const { app, clock, call, world, store, install } = setup(t)
  const now = clock.now(),
    first = chatRecord(app.settings.profile.principalRef, now)
  let reads = 0
  const paused = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>()
  install.intake.check = async () => {
    reads++
    if (reads === 2) {
      paused.resolve()
      await resume.promise
    }
    return { complete: true, through: clock.now(), rows: [] }
  }
  const add = (row: object) =>
    call("chat", "commitments", row) as Promise<{ accepted: boolean; reference?: string }>
  const pending = await add(first)
  assert.equal(pending.accepted, true)
  await install.intake.poll()
  clock.advance(hour)
  const checking = install.intake.poll()
  await paused.promise
  const correction = { ...first, known: clock.now(), version: 2, quoted: true }
  assert.equal((await add(correction)).accepted, false)
  resume.resolve()
  await checking
  assert.equal((await add(first)).accepted, false)
  assert.equal((await add({ ...correction, quoted: false })).accepted, false)
  assert.equal(store.rows("intake")[0].status, "held")
  assert.equal((await add({ ...correction, ref: "second", accepted: false })).accepted, false)
  assert.equal((await add({ ...first, ref: "second" })).accepted, false)
  await install.intake.poll()
  assert.equal(reads, 2)
  assert.equal(world.transport.sends, 0)
  assert.equal(world.board.creates, 1)
  assert.doesNotMatch(
    (await app.receive(world.turn("What have I promised?"))).outcome!.text,
    /fabric|Saturday/,
  )
  assert.equal((await add({ ...first, version: 3, known: clock.now() })).reference, pending.reference)
  await install.intake.poll()
  assert.deepEqual(
    world.transport.messages(pending.reference).map((m) => m.text),
    ["Bring the fabric"],
  )
  assert.equal(world.board.creates, 1)
})
for (const initiallyClosed of [true, false])
  test(
    "closure retains only a compact resolution, blocks a delayed copy and permits a later fresh commitment — initially resolved " +
      initiallyClosed,
    async (t) => {
      const { app, clock, call, world, store, install, resolutions } = setup(t)
      const now = clock.now(),
        first = chatRecord(app.settings.profile.principalRef, now)
      await resolutions(initiallyClosed)
      const add = (row: object) => call("chat", "commitments", row) as Promise<{ reference: string }>
      const { reference: id } = await add(first)
      await install.intake.poll()
      if (!initiallyClosed) {
        clock.advance(minute)
        await resolutions(true)
        await install.intake.poll()
        assert.equal(app.inbox.get(id)!.state, "done")
      } else assert.equal(app.inbox.get(id), undefined)
      const closed = store.rows("intake")[0]
      assert.equal(closed.status, "closed")
      assert.doesNotMatch(JSON.stringify(closed), /fabric|Rae|file-one|quilting|club|Saturday|cross-channel/)
      clock.advance(15 * day)
      await app.tick()
      const duplicate = await call("mail", "commitments", {
        ...first,
        source: "mail",
        known: clock.now(),
        ref: "file-two",
      })
      assert.deepEqual(duplicate, { accepted: true, reference: id })
      await resolutions()
      await install.intake.poll()
      assert.deepEqual(store.rows("intake")[0].data, closed.data)
      assert.equal(world.board.creates, initiallyClosed ? 0 : 1)
      assert.equal(world.transport.sends, 0)
      const again = await add({
        ...first,
        version: 2,
        observed: clock.now(),
        known: clock.now(),
        due: clock.now(),
        action: "Bring the new spool",
        acceptance: "I’ll bring the new spool.",
      })
      assert.equal(again.reference, id)
      await install.intake.poll()
      assert.equal(app.inbox.get(id)!.state, "waiting")
      assert.equal(world.board.creates, 1)
      assert.deepEqual(
        world.transport.messages(id).map((m) => m.text),
        ["Bring the new spool"],
      )
    },
  )

test("a correct quotation on a lens attached to another source never creates an obligation", async (t) => {
  const { source, read, resolutions, install, store, world } = setup(t)
  source.original = 302
  await resolutions()
  assert.equal((await read()).stories.length, 0)
  await install.intake.poll()
  assert.equal(store.rows("intake").length, 0)
  assert.equal(world.board.creates, 0)
})

test("an old promise checks its exact original and latest classification before a due reminder, outside the scan and newest lens page", async (t) => {
  for (const mode of [
    "same",
    "missing",
    "edit",
    "withdraw",
    "speaker",
    "session",
    "link",
    "tied",
    "future",
  ]) {
    const { clock, lens, source, row, read, resolutions, install, store, wave, world } = setup(t)
    const claim = { ...lens, due: clock.now() + 4 * day }
    source.lens = [claim]
    await resolutions()
    await read()
    await install.intake.poll()
    assert.equal(world.board.creates, 1)
    const id = store.rows("intake")[0].id
    install.intake.verifyAcceptance = (c, s) => wave.recheck(c, s)
    clock.advance(4 * day)
    const record = {
      session: row.session,
      utterance: row.turn,
      words: row.quote,
      ignored: null,
      session_ignored: null,
      speaker: row.speaker,
      spoken: row.turn_time,
      learned: row.turn_known,
      original_version: row.turn_version,
      ...lensRow("promises", "wave", claim, claim.known),
    }
    const negative = {
      ...record,
      ...lensRow("promises", "wave", { ...claim, accepted: false }, clock.now(), 1),
    }
    source.rows = []
    source.lens = Array(101).fill({ unrelated: true })
    source.joined =
      mode === "missing"
        ? []
        : mode === "edit"
          ? [{ ...record, words: "Never mind that." }]
          : mode === "withdraw"
            ? [record, negative]
            : mode === "speaker"
              ? [{ ...record, speaker: "guest" }]
              : mode === "session"
                ? [{ ...record, session_ignored: "TV" }]
                : mode === "link"
                  ? [{ ...record, source_message_ids: [302] }]
                  : mode === "tied"
                    ? [{ ...record, updated_at: iso(clock.now()) }, negative]
                    : mode === "future"
                      ? [{ ...record, updated_at: iso(clock.now() + 1) }]
                      : [record]
    await resolutions()
    await install.intake.poll()
    assert.equal(source.exact, 1, mode)
    assert.equal(world.transport.messages(id).length, mode === "same" ? 1 : 0, mode)
    assert.equal(world.board.creates, 1)
    if (mode !== "same") {
      assert.equal(store.get<{ revision?: number }>("intake", id)?.revision, undefined, mode)
      clock.advance(minute)
      source.joined = [record]
      await resolutions()
      await install.intake.poll()
      assert.equal(world.transport.messages(id).length, ["withdraw", "tied"].includes(mode) ? 0 : 1, mode)
      assert.equal(world.board.creates, 1)
    }
  }
})
