import { test } from "node:test"
import assert from "node:assert/strict"
import { ManualClock, day, minute } from "../src/core/util.ts"
import { Store } from "../src/core/store.ts"
import { loadSettings } from "../src/core/settings.ts"
import { Runtime } from "../src/core/runtime.ts"
import { Memory, FixtureMemory } from "../src/memory/service.ts"
import { Learning, adjusted, type Feedback, type Pass } from "../src/memory/learning.ts"
import { Intake, wave, type Resolution } from "../src/work/intake.ts"
import { Preparation, type Forecast, type ReadOnly } from "../src/discovery/prepare.ts"
import { Discovery, type Goal, type Fact, type Search } from "../src/discovery/search.ts"
import { World } from "../src/fixture/world.ts"

function lab() {
  const clock = new ManualClock(),
    store = new Store(":memory:", clock),
    world = new World(clock)
  const rt = new Runtime(store, loadSettings(), world),
    memory = new Memory(store, new FixtureMemory(world.db))
  const learning = new Learning(memory, rt.settings.profile.timeZone)
  return {
    clock,
    store,
    rt,
    world,
    memory,
    learning,
    close: () => {
      store.close()
      world.close()
    },
  }
}

test("AT07 all original blockers must clear together. A stop outlives edits, time and an unrelated reversal", (t) => {
  const { learning, clock, close } = lab()
  t.after(close)
  const now = clock.now()
  const pass: Pass = {
    ref: "first",
    subject: "trip",
    actor: "owner",
    attributed: true,
    observed: now - 5,
    known: now - 4,
    kind: "conditional",
    scope: "route",
    blockers: ["fare", "layover"],
  }
  const history = [pass]
  const changes = [
    { condition: "fare", ref: "ticket", cleared: true, observed: now - 2, known: now, expires: now + day },
  ]
  const decide = () => learning.reconsider(history, "trip", "route", "summer", changes).state
  assert.equal(decide(), "closed")
  changes.push({ ...changes[0], condition: "layover", ref: "direct", known: now + 1 })
  assert.equal(decide(), "closed")
  clock.advance(2)
  assert.equal(decide(), "reconsider")
  assert.equal(decide(), "considered")
  history.push(
    { ...pass, ref: "stop", kind: "stop", expires: now + 1 },
    { ...pass, ref: "unrelated", kind: "reversal", reverses: "first" },
  )
  assert.equal(decide(), "stop")
  history.push({ ...pass, ref: "back", kind: "reversal", reverses: "stop", quoted: true })
  assert.equal(decide(), "stop")
  history.push({ ...pass, ref: "really-back", kind: "reversal", reverses: "stop" })
  assert.equal(decide(), "open")
  history.push({ ...pass, ref: "this-time", kind: "one-off", occasion: "summer" })
  assert.equal(decide(), "once")
  assert.equal(learning.reconsider(history, "trip", "route", "winter", changes).state, "open")
})
test("AT08 learn settled attributable occasions and restoration without acting or peeking at future evidence", () => {
  const owner = { occasion: 1, actor: "owner", context: "lounge", settled: "25", at: 10, knownAt: 11 }
  const past = [
    { ...owner, settled: "20" },
    owner,
    { ...owner, occasion: 2, actor: "guest", settled: "50" },
    { ...owner, occasion: 3, once: true },
    { ...owner, occasion: 4, context: "study" },
    { ...owner, occasion: 5, at: 20, knownAt: 45 },
  ]
  assert.equal(adjusted("40", "lounge", past, 44).value, "40")
  const result = adjusted("40", "lounge", past, 46)
  assert.deepEqual(result, { value: "25", basis: ["1", "5"], changed: true })
  past.push({ ...owner, occasion: 6, at: 46, knownAt: 47, settled: "40" })
  assert.equal(adjusted("40", "lounge", past, 48).value, "40")
  assert.equal(adjusted("40", "study", past, 48).value, "40")
})
test("feedback stays scoped and revocable, includes contrary evidence and bills only within the monthly cap", async (t) => {
  const { learning, memory, clock, close } = lab()
  t.after(close)
  const query = { owner: "owner", domain: "art", context: "poster", audience: "private" }
  const first: Feedback = {
    ...query,
    ref: "f1",
    revision: 1,
    feature: "texture",
    result: "poster",
    resultVersion: 3,
    observed: clock.now(),
    known: clock.now(),
    confidence: 1,
    positive: true,
    explicit: true,
  }
  const second = { ...first, ref: "f2", positive: false, explicit: false }
  const rows = [first, second, { ...first, ref: "other", audience: "public" }]
  let calls = 0
  const rank = {
    maxMicros: 600000,
    run: async () => {
      calls++
      return { refs: ["f1"], micros: 510000 }
    },
  }
  assert.deepEqual(
    (await learning.feedback(query, rows, rank)).map((x) => x.ref),
    ["f1", "f2"],
  )
  assert.equal(calls, 0)
  await learning.feedback(query, [first], rank)
  await learning.feedback(query, [first], rank)
  memory.invalidate("f1")
  await learning.feedback(query, [first], rank)
  assert.equal(calls, 1)
  assert.deepEqual(learning.meter(), { projected: 600000, realized: 510000, unsettled: 0 })
  await learning.feedback(query, [first], {
    maxMicros: 300000,
    run: async () => {
      throw Error()
    },
  })
  assert.equal(learning.meter().unsettled, 300000)
  for (let i = 0; i < 20; i++) {
    const id = learning.predict("art", String(i), 1, true)
    assert.equal(learning.label(id, "owner", "silent", clock.now()), false)
    assert.equal(learning.label(id, "guest", "dislike", clock.now()), false)
    assert.equal(learning.label(id, "owner", i < 17 ? "reuse" : "dislike", clock.now()), true)
  }
  assert.ok(learning.calibration("art").reduceQuestions)
  assert.equal(learning.calibration("film").total, 0)
})
test("two passive preparations at most, invalidated on source change, audience mismatch or interruption", async (t) => {
  const { store, clock, close } = lab()
  t.after(close)
  const prep = new Preparation(store)
  const scope = {
    principal: "p",
    audience: "private",
    subject: "walk",
    revision: 2,
    place: "home",
    calendar: "fri",
    source: "r1",
  }
  const need: Forecast = {
    intent: "when",
    subject: "walk",
    question: "what time",
    confidence: 0.86,
    refs: ["plan"],
    dependencies: ["clock"],
    cost: "lookup",
    estimatedWait: 600,
    expires: clock.now() + minute,
  }
  const reader: ReadOnly = {
    capability: "passive-read",
    fresh: () => true,
    read: async (n) => ({
      value: n.intent,
      refs: ["trail"],
      validUntil: clock.now() + minute,
      sourceVersion: "v2",
    }),
  }
  const needs = [need, need, { ...need, intent: "where" }, { ...need, intent: "extra" }]
  assert.equal(await prep.prepare("g", scope, needs, reader, () => false), 2)
  assert.equal(prep.take({ ...scope, audience: "shared" }, "when", reader), undefined)
  assert.equal(prep.take(scope, "when", reader)?.value, "when")
  assert.equal(prep.take(scope, "when", reader), undefined)
  prep.invalidate("trail")
  assert.equal(prep.take(scope, "where", reader), undefined)
  const inFlight = prep.prepare(
    "g",
    scope,
    needs,
    { ...reader, read: async () => new Promise(() => {}) },
    () => false,
  )
  prep.stop()
  assert.equal(await inFlight, 0)
  assert.equal(await prep.prepare("g", scope, [{ ...need, cost: "expensive" }], reader, () => false), 0)
})
test("quiet and incomplete connections stay private until checked. Edits, duplicate pitches and expired records cannot surface", async (t) => {
  const { store, clock, close } = lab()
  t.after(close)
  const d = new Discovery(store),
    now = clock.now()
  const goal: Goal = {
    id: "dinner",
    owner: "p",
    scope: "home",
    occasion: "fri",
    needs: ["venue", "food", "time"],
    checks: ["calendar", "diet"],
    deadline: now + day,
    benefit: 8,
    urgency: 2,
    effort: 1,
    attention: 2,
    alternative: 3,
  }
  const pool: Fact[] = goal.needs.map((tag) => ({
    ref: tag,
    source: tag,
    domain: tag,
    rev: 1,
    owner: "p",
    observed: now,
    known: now,
    expires: now + minute,
    offers: [tag],
    needs: [],
    constraints: [],
  }))
  let ready = false,
    costly = 0
  const search: Search = {
    history: [],
    changes: [],
    handled: () => false,
    describe: async () => "The garden has an opening while everyone is free for pasta.",
    checks: [
      {
        name: "diet",
        cost: 2,
        run: async () => {
          costly++
          return { ref: "diet", state: "yes", expires: now + minute }
        },
      },
      {
        name: "calendar",
        cost: 1,
        run: async () => ({ ref: "cal", state: ready ? "yes" : "unknown", expires: now + minute }),
      },
    ],
  }
  const find = () => d.find(goal, pool, search, new AbortController().signal)
  assert.equal(await find(), undefined)
  assert.equal(costly, 0)
  ready = true
  assert.equal(await find(), undefined)
  assert.ok(await d.consume("schedule", "1", undefined, ["cal"], async () => {}))
  assert.equal(await d.consume("schedule", "1", undefined, [], async () => assert.fail()), false)
  const offer = await find()
  assert.ok(offer)
  assert.equal(costly, 1)
  pool.push({ ...pool[0], rev: 2, deleted: true })
  assert.equal(await find(), undefined)
  pool.pop()
  d.handled(offer, "ignored")
  assert.equal(await find(), undefined)
  clock.advance(minute)
  assert.throws(() => d.handled(offer, "accepted"))
})
test("AT10 duplicate Wave promises reconcile against explicit cross-channel answers before filing or reminding", async (t) => {
  const { rt, world, memory, clock, close } = lab()
  t.after(close)
  const now = clock.now(),
    owner = rt.settings.profile.principalRef
  const recording = {
    session: "late",
    recorded: now - day,
    known: now,
    transcript: "I’ll get the head count.",
  }
  const structured = {
    ...recording,
    session: "two",
    transcript: { utterances: [{ id: "u", text: "Agreed", speaker: "p" }] },
  }
  assert.equal(wave([recording], now - 1).rows.length, 0)
  const parts = wave([recording, recording, structured], now, now - minute)
  assert.equal(parts.rows.length, 2)
  assert.ok(parts.investigate)
  assert.equal(parts.rows[0].speaker, undefined)
  const rows: Resolution[] = []
  const intake = new Intake(rt, memory, async () => ({ complete: true, through: clock.now(), rows }))
  const promise = {
    ref: parts.rows[0].ref,
    version: 1,
    source: "wave" as const,
    observed: now - day,
    known: now,
    principal: owner,
    actor: owner,
    counterparty: "person:1",
    action: "Get the head count",
    acceptance: recording.transcript,
    topic: "attending",
    occasion: "fri",
    waitingOn: "person:1",
    due: now + minute,
    remind: true,
    confidence: 1,
    accepted: true,
  }
  assert.equal(intake.add({ ...promise, ref: "quote", quoted: true }), undefined)
  const id = intake.add(promise)!
  assert.equal(intake.add({ ...promise, ref: "chat-1", source: "chat" }), id)
  assert.equal(intake.add(promise), id)
  await intake.poll()
  assert.equal(world.board.creates, 1)
  assert.equal(rt.inbox.get(id)?.state, "waiting")
  rows.push({
    kind: "answered",
    actor: "person:1",
    topic: "attending",
    occasion: "fri",
    verified: true,
    ref: "sms:24",
    observed: now,
    known: now,
  })
  clock.advance(minute)
  await rt.tick(true)
  await intake.poll()
  assert.equal(rt.inbox.get(id)?.state, "done")
  assert.equal(rt.inbox.get(id)?.proof, "sms:24")
  assert.equal(world.transport.sends, 0)
  assert.equal(world.board.items()[0].projection.state, "done")
  const id2 = intake.add({ ...promise, occasion: "sat", ref: "another" })!
  rows.push({ ...rows[0], occasion: "sat" })
  await intake.poll()
  assert.equal(rt.inbox.get(id2), undefined)
  assert.equal(world.board.creates, 1)
})
