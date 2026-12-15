import { test } from "node:test"
import assert from "node:assert/strict"
import { z } from "zod"
import { type RouteInput, choose, route, type Judgment } from "../src/providers/routing.ts"
import { loadSettings } from "../src/core/settings.ts"
import { context, loadPersona, Sessions } from "../src/providers/context.ts"
import { Store } from "../src/core/store.ts"
import { Fault, ManualClock, hour, key, token } from "../src/core/util.ts"
import { World } from "../src/fixture/world.ts"
import { Runtime, type Context } from "../src/core/runtime.ts"
import { Registry } from "../src/tools/registry.ts"
import { guestList } from "../src/tools/daily.ts"
import { Compatible, Deterministic, type Delta } from "../src/providers/openai.ts"
import { Http } from "../src/adapters/http.ts"
import { Agent } from "../src/providers/agent.ts"
import { unsupportedFields } from "../src/delivery/drafts.ts"

const settings = loadSettings(),
  persona = loadPersona()
const base: RouteInput = { surface: "discord", venue: "demo", now: 9 * hour }
const p: Judgment = {
  interpersonal: 0.2,
  continue: 0.1,
  luna: 0.6,
  low: 0.48,
  high: 0.1,
  technical: 0.2,
  fast: 0.8,
  urgent: 0.5,
}
const message = (text: string): Delta[] => [{ type: "text", value: text }, { type: "stop" }]

test("a draft with invented logistics is retried privately, never sent or saved as fact", async (t) => {
  const clock = new ManualClock(),
    world = new World(clock),
    store = new Store(":memory:", clock)
  t.after(() => {
    store.close()
    world.close()
  })
  const provider = new Deterministic((req) =>
    message(
      req.messages.at(-1)?.content.includes("unprovided")
        ? "Want to come over for pasta on Saturday?"
        : "Saturday at 7 PM. Can you bring $20?",
    ),
  )
  const agent = new Agent({ provider, registry: new Registry(store), persona, allow: () => new Set() })
  const runtime = new Runtime(store, settings, { ...world, answer: agent.answer })
  const run = await runtime.receive(world.turn("Draft a short invitation to a pasta dinner on Saturday."))
  assert.equal(run.outcome?.text, "Want to come over for pasta on Saturday?")
  assert.equal(provider.calls, 2)
  assert.doesNotMatch(JSON.stringify(new Sessions(store).tail(run.session)), /7 PM|\$20/)
  provider.respond = () => message("Meet me at 7 tomorrow at https://invalid.example/invite")
  const failed = await runtime.receive(world.turn("Write a thank-you note for lending me a camera."))
  assert.equal(failed.state, "failed")
  assert.match(failed.outcome?.text ?? "", /couldn’t verify/)
  assert.doesNotMatch(failed.outcome?.text ?? "", /https?:|tomorrow/)
  assert.equal(provider.calls, 4)
})
test("draft evidence recognizes equivalent times, separates destinations and checks percentages", () => {
  assert.deepEqual(unsupportedFields("Saturday at 07:00 p.m.", ["Saturday at 19:00"]), [])
  assert.deepEqual(unsupportedFields("See you at noon or 7:00 AM", ["12 PM or 7 a.m."]), [])
  assert.deepEqual(unsupportedFields("We can take 30% off on 2027-03-10", ["25% on 2027-03-11"]), [
    "date",
    "amount",
  ])
  assert.deepEqual(unsupportedFields("Use https://example.org/Note.", ["https://example.org/note"]), [
    "contact or link",
  ])
})

test("model continuity, owner overrides and scheduled priorities stay independent", async () => {
  const simple = route(settings, base, p)
  assert.deepEqual([simple.model, simple.effort, simple.priority], ["luna", "low", true])
  const prior = { route: simple, at: base.now - hour }
  assert.equal(route(settings, { ...base, prior }, { ...p, continue: 0.8, luna: 0 }).reason, "continuity")
  assert.equal(route(settings, { ...base, prior, correction: true }, { ...p, continue: 1 }).model, "sol")
  assert.equal(
    route(settings, { ...base, prior, social: true }, { ...p, interpersonal: 0.31 }).model,
    "astra",
  )
  assert.equal(route(settings, { ...base, explicit: "sol" }, { ...p, interpersonal: 1 }).model, "sol")
  assert.equal(route(settings, { ...base, sticky: "luna", delegate: true }, p).model, "sol")
  assert.equal(
    route(settings, { ...base, surface: "scheduled", explicit: "astra", sticky: "astra" }, p).model,
    "luna",
  )
  assert.equal(route(settings, { ...base, surface: "scheduled", heavy: true }, p).model, "sol")
  assert.equal((await choose(settings, base, "Slow", () => new Promise(() => {}))).reason, "surface-default")
})
test("all four real prefixes fit in UTF-8 including schemas, mandatory controls never truncate", () => {
  for (const k of ["chat", "scheduled", "voice", "voiceWorker"] as const) {
    const result = context(settings, persona, k, {
      now: 0,
      tools: Array.from({ length: 100 }, () => ({
        type: "function",
        function: { name: "name", description: "ÿ".repeat(120), parameters: {} },
      })),
      continuity: "a".repeat(3000),
      references: ["🙂".repeat(5000)],
      essential: "Sunday supersedes Saturday",
    })
    assert.ok(result.bytes <= settings.prefixBytes[k])
    assert.match(result.prefix, /Sunday supersedes Saturday/)
    assert.equal(
      Buffer.byteLength(result.prefix) + Buffer.byteLength(JSON.stringify(result.tools)),
      result.bytes,
    )
    assert.throws(() => context(settings, persona, k, { now: 0, tools: [], essential: "🙂".repeat(6000) }))
  }
})
test("compatible transport decodes split UTF-8, tool argument fragments, usage and truncated streams", async () => {
  const delta = (delta: unknown, finish_reason: string | null = null) => ({
    choices: [{ index: 0, delta, finish_reason }],
    model: "upstream",
  })
  const input = [
    delta({ content: "Ready 🎯" }),
    delta({ tool_calls: [{ index: 0, id: "c", function: { name: "find", arguments: '{"q":' } }] }),
    delta({ tool_calls: [{ index: 0, function: { arguments: "1}" } }] }, "tool_calls"),
    { choices: [], usage: { prompt_tokens: 9, completion_tokens: 3 } },
  ]
  const wire = input.map((x) => "data: " + JSON.stringify(x) + "\r\n\r\n").join("")
  let truncated = false
  const api = new Http("https://test.invalid/v1", undefined, async (url, opts) => {
    assert.equal(url.pathname, "/v1/chat/completions")
    const b = JSON.parse(String(opts.body))
    assert.equal(b.reasoning_effort, undefined)
    assert.equal(b.service_tier, undefined)
    const bytes = Buffer.from(wire + (truncated ? "" : "data: [DONE]\n\n"))
    return new Response(
      new ReadableStream({
        start(c) {
          for (const b of bytes) c.enqueue(Uint8Array.of(b))
          c.close()
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    )
  })
  const client = new Compatible(api)
  const run = async () => {
    const events: Delta[] = []
    for await (const event of client.stream(
      { model: "local", route: route(settings, base, p), messages: [], tools: [] },
      new AbortController().signal,
    ))
      events.push(event)
    return events
  }
  const events = await run()
  assert.equal(events[0].type === "text" && events[0].value, "Ready 🎯")
  assert.equal(events[1].type === "usage" && events[1].upstream, "upstream")
  assert.equal(events[2].type === "call" && events[2].call.function.arguments, '{"q":1}')
  truncated = true
  await assert.rejects(run())
})
test("AT18 quota fallback stays out of sensitive exchanges, direct control never touches the classifier", async (t) => {
  const clock = new ManualClock(),
    world = new World(clock),
    store = new Store(":memory:", clock)
  t.after(() => {
    store.close()
    world.close()
  })
  const fallback = new Deterministic(() => message("Check the herringbone fabric."))
  const provider = new Deterministic(() => {
    throw new Fault("quota")
  })
  let classifications = 0
  const agent = new Agent({
    provider,
    fallback,
    registry: new Registry(store),
    persona,
    allow: () => new Set(),
    classifier: async () => {
      classifications++
      return p
    },
  })
  const runtime = new Runtime(store, settings, { ...world, answer: agent.answer })
  assert.equal((await runtime.receive(world.turn("7 x 12"))).outcome?.text, "84")
  assert.equal(classifications, 0)
  assert.equal(
    (await runtime.receive(world.turn("Which texture?"))).outcome?.text,
    "Check the herringbone fabric.",
  )
  assert.equal((await runtime.receive(world.turn("Help me apologize to my girlfriend"))).state, "failed")
  assert.equal(fallback.calls, 1)
})
test("tool calls are schema checked, reads spill by session, and provider claims cannot manufacture effects", async (t) => {
  const clock = new ManualClock(),
    world = new World(clock),
    store = new Store(":memory:", clock)
  t.after(() => {
    store.close()
    world.close()
  })
  const registry = new Registry(store)
  const events: string[] = []
  const tool = {
    version: 1,
    permission: "internal",
    surfaces: ["discord" as const],
    deadline: 500,
    effect: "read" as const,
    idempotency: "pure" as const,
    description: "Read a record",
    input: z.object({ n: z.int() }).strict(),
    result: z.string(),
    verify: () => ["ref"],
    execute: async () => "A".repeat(16_000),
  }
  registry.register({ ...tool, name: "record" })
  registry.register({ ...tool, name: "delegate", delegate: true })
  const provider = new Deterministic((req) => {
    if (req.messages.at(-1)?.role === "tool") return message("Found \uE200cite\uE202turn2search1\uE201it.")
    return [
      {
        type: "call",
        call: { id: "a", type: "function", function: { name: "record", arguments: '{"n":1}' } },
      },
      { type: "stop" },
    ]
  })
  const agent = new Agent({
    provider,
    registry,
    persona,
    allow: () => new Set(["internal"]),
    notify: (_, e) => events.push(e.type),
  })
  const runtime = new Runtime(store, settings, { ...world, answer: agent.answer })
  const r = await runtime.receive(world.turn("Look up my notes."))
  assert.equal(r.outcome?.text, "Found it.")
  assert.deepEqual(events, ["tool-start", "tool-end"])
  const spill = store.rows("spill")[0]
  assert.equal(registry.spill(spill.id, r.session, 12000).text.length, 4002)
  assert.throws(() => registry.spill(spill.id, "other", 0))
  const accepted = runtime.accept(world.turn("look again")),
    job = runtime.inbox.get(accepted.request)!
  const ctx: Context = {
    runtime,
    run: job,
    fence: runtime.inbox.claim(job, hour)!,
    signal: new AbortController().signal,
    turn: runtime.inbox.source(job)!,
  }
  const scope = {
    model: "luna" as const,
    surface: "discord" as const,
    audience: "owner",
    allowed: new Set(["internal"]),
  }
  assert.equal((await registry.dispatch("delegate", { n: 2 }, ctx, scope)).state, "missing-capability")
  assert.equal((await registry.dispatch("record", { n: "2" }, ctx, scope)).state, "bad-input")
  assert.equal(
    (await registry.dispatch("record", { n: 2 }, ctx, { ...scope, allowed: new Set() })).state,
    "missing-capability",
  )
  provider.respond = () => message("I sent the message.")
  assert.equal((await runtime.receive(world.turn("Can you draft the message?"))).state, "failed")
})
test("AT02 compaction cannot erase arrivals or a newer correction", async (t) => {
  const clock = new ManualClock(),
    world = new World(clock),
    store = new Store(":memory:", clock),
    runtime = new Runtime(store, settings, world)
  t.after(() => {
    store.close()
    world.close()
  })
  const run = await runtime.receive(world.turn("Create a page for Friday"))
  const sessions = new Sessions(store)
  const put = (text: string) =>
    sessions.add(run.session, { role: "user", content: text, ref: token(), revision: 1, at: clock.now() })
  for (let i = 0; i < 10; i++) put("prior")
  const get = () => runtime.inbox.get(run.id)
  assert.equal(
    await sessions.compact(
      run.session,
      async () => {
        put("new arrival")
        return "facts"
      },
      get,
    ),
    true,
  )
  assert.equal(sessions.tail(run.session).at(-1)?.content, "new arrival")
  put("one more")
  assert.equal(
    await sessions.compact(
      run.session,
      async () => {
        runtime.accept(world.turn("Sunday*"))
        return "old"
      },
      get,
    ),
    false,
  )
  assert.match(get()!.text, /Sunday/)
  assert.equal(sessions.tail(run.session).length, 5)
})
test("AT12 group lookups batch independently, require stable identities and preserve unresolved choices", async () => {
  const guests = Array.from({ length: 54 }, (_, i) => ({ id: key(i), label: "Quinn", aliases: [] }))
  let count = 0,
    max = 0,
    calls = 0
  const list = await guestList(guests, "dinner", async (ids, event) => {
    calls++
    max = Math.max(++count, max)
    await Promise.resolve()
    count--
    return ids.flatMap((id) => [
      { id, event, confirmed: true, at: 1, ref: id, plusOnes: 0, food: "vegetarian", drink: "water" },
      { id, event: "different", confirmed: true, at: 3, ref: id, exchange: "in" },
    ])
  })
  assert.equal(list.length, 54)
  assert.equal(calls, 3)
  assert.equal(max, 3)
  assert.deepEqual(list[0].missing, ["exchange"])
})

test("capacity fallback receives the single safe question only and cannot request private history", async (t) => {
  const clock = new ManualClock(),
    world = new World(clock),
    store = new Store(":memory:", clock)
  t.after(() => {
    store.close()
    world.close()
  })
  const sessions = new Sessions(store),
    registry = new Registry(store)
  registry.register({
    name: "owner_only",
    permission: "memory",
    version: 1,
    surfaces: ["discord"],
    description: "Private lookups",
    deadline: 1000,
    input: z.object({}),
    result: z.string(),
    private: true,
    effect: "read",
    idempotency: "pure",
    execute: async () => {
      throw Error("Must not execute")
    },
    verify: () => [],
  })
  const received: string[] = []
  const primary = new Deterministic((req) => {
    received.push(JSON.stringify(req))
    throw new Fault("quota")
  })
  const alternate = new Deterministic((req) => {
    assert.equal(req.tools.length, 0)
    assert.equal(req.messages.length, 2)
    assert.equal(req.messages[1].content, "How does braided cord work?")
    assert.doesNotMatch(JSON.stringify(req), /sapphire|pine|lemon|Model router note|history_note|owner_only/i)
    return message("Several strands cross each other.")
  })
  let classified = 0
  const agent = new Agent({
    provider: primary,
    registry,
    persona,
    allow: () => new Set(["memory"]),
    fallback: alternate,
    priorEvidence: async () => ["pine"],
    sensitive: () => false,
    classifier: async () => {
      classified++
      return p
    },
  })
  const runtime = new Runtime(store, settings, { ...world, answer: agent.answer })
  const old = await runtime.receive(world.turn("6 + 2"))
  sessions.add(old.session, { ref: old.id, at: clock.now(), content: "sapphire", revision: 1, role: "user" })
  store.put("handoff", old.session, { summary: "lemon" })
  const result = await runtime.receive(world.turn("How does braided cord work?"))
  assert.equal(result.state, "done")
  assert.match(received[0], /sapphire.*lemon.*pine/)
  assert.match(received[0], /owner_only/)
  assert.equal(alternate.calls, 1)
  for (const text of [
    "What did my partner tell me?",
    "Help me apologize to my girlfriend",
    "How much is in my bank account?",
    "/model fallback Is the calendar free?",
  ]) {
    assert.equal((await runtime.receive(world.turn(text))).state, "failed")
  }
  assert.equal(classified, 1)
  assert.equal(alternate.calls, 1)
  assert.equal(
    runtime.store.rows("metric").filter((x) => (x.data as { name: string }).name === "limited-context")
      .length,
    1,
  )
  assert.notEqual(
    route(
      settings,
      {
        ...base,
        prior: {
          route: { model: "fallback", reason: "capacity", priority: false, sensitive: false, effort: "low" },
          at: base.now - 1000,
        },
      },
      { ...p, continue: 1 },
    ).model,
    "fallback",
  )
})
test("long private sessions compact between turns, skip obsolete revisions and preserve the latest correction within the voice byte limit", async (t) => {
  const clock = new ManualClock(),
    world = new World(clock),
    store = new Store(":memory:", clock)
  t.after(() => {
    store.close()
    world.close()
  })
  const runtime = new Runtime(store, settings, world),
    sessions = new Sessions(store)
  const old = world.turn("Make a page for Wednesday")
  const r = await runtime.receive(old)
  sessions.add(r.session, { ref: r.id, revision: 1, content: "Wednesday", role: "user", at: clock.now() })
  const replacement = await runtime.receive(world.turn("Friday*"))
  assert.equal(replacement.revision, 2)
  assert.equal(sessions.tail(r.session).length, 0)
  for (let i = 0; i < 49; i++)
    sessions.add(r.session, {
      role: "user",
      ref: key(i),
      at: clock.now(),
      revision: 1,
      content: "é".repeat(5555),
    })
  sessions.add(r.session, { ref: r.id, revision: 2, role: "user", at: clock.now(), content: "Friday*" })
  assert.equal(await sessions.compactIdle(runtime), 0)
  clock.advance(65000)
  assert.equal(await sessions.compactIdle(runtime), 1)
  assert.equal(await sessions.compactIdle(runtime), 0)
  const summary = store.get<{ summary: string; revision: number }>("handoff", r.session)!
  assert.equal(summary.revision, 2)
  assert.doesNotMatch(summary.summary, /Wednesday/)
  assert.ok(Buffer.byteLength(summary.summary) <= 3200)
  assert.equal(sessions.tail(r.session).length, 3)
  const context = sessions.continuity(sessions.tail(r.session), summary.summary, 1024)
  assert.ok(Buffer.byteLength(context) <= 1024)
  assert.equal(JSON.parse(context).turns.at(-1).content, "Friday*")
  assert.ok(!context.includes("Wednesday"))
})

test("a promise without a real wake is corrected once and the unsupported sentence stays out of delivery", async (t) => {
  const clock = new ManualClock(),
    world = new World(clock),
    store = new Store(":memory:", clock)
  t.after(() => {
    store.close()
    world.close()
  })
  let requests = 0
  const agent = new Agent({
    registry: new Registry(store),
    persona,
    allow: () => new Set(),
    provider: new Deterministic((req) => {
      requests++
      return message(
        req.messages.length === 2
          ? "I’ll keep an eye on it."
          : "I can read this service. A restart needs write access.",
      )
    }),
  })
  const runtime = new Runtime(store, settings, { ...world, answer: agent.answer })
  const result = await runtime.receive(world.turn("Will the library reset?"))
  assert.equal(requests, 2)
  assert.match(result.outcome!.text, /write access/)
  assert.equal(world.transport.messages().length, 1)
  assert.doesNotMatch(world.transport.messages()[0].text, /eye on/)
  assert.equal(store.rows("wake").length, 0)
})

test("playback promises require evidence, while the owner may draft their own follow-up", async (t) => {
  const clock = new ManualClock(),
    world = new World(clock),
    store = new Store(":memory:", clock)
  t.after(() => {
    store.close()
    world.close()
  })
  const provider = new Deterministic(() => message("I’ll start the music now."))
  const agent = new Agent({ registry: new Registry(store), persona, allow: () => new Set(), provider })
  const runtime = new Runtime(store, settings, { ...world, answer: agent.answer })
  const answer = await runtime.receive(world.turn("Where did the sound go?"))
  assert.equal(answer.state, "failed")
  assert.doesNotMatch(answer.outcome!.text, /start the music/)
  provider.respond = () => message("I’ll let you know when I get there.")
  const draft = await runtime.receive(
    world.turn("Draft a message saying I'll let her know when I get there."),
  )
  assert.equal(draft.outcome!.text, "I’ll let you know when I get there.")
  assert.equal(store.rows("effect").length, 0)
})

test("verification is scoped to an actual operation and to what the receipt proves", async () => {
  const { unsupportedAction } = await import("../src/providers/claims.ts")
  const started = { action: "print", capability: "device" as const, state: "applied" as const }
  const delivered = { action: "send", capability: "communicate" as const, state: "delivered" as const }
  const accepted = { ...started, state: "accepted" as const }
  const check = (line: string) => unsupportedAction(line, [started], false)
  assert.equal(check("I started the print."), false)
  for (const line of [
    "I started the print and emailed a picture.",
    "I started the print, then sent a receipt.",
    "I started the print. Booked the room.",
    "I printed your models.",
    "I paid the invoice.",
    "I’ll let you know when it finishes.",
  ])
    assert.equal(check(line), true, line)
  assert.equal(unsupportedAction("I printed your models.", [{ ...started, state: "complete" }], false), false)
  assert.equal(unsupportedAction("I started your job.", [accepted], false), true)
  assert.equal(unsupportedAction("I submitted your job.", [accepted], false), false)
  assert.equal(
    unsupportedAction("I started the print and emailed a picture.", [started, delivered], false),
    false,
  )
  assert.equal(
    unsupportedAction("The message was delivered.", [{ ...delivered, state: "accepted" }], false),
    true,
  )
  assert.equal(unsupportedAction("Set the project location to the existing folder.", [], false), false)
})
test("a compound reply gets a private repair after one verified effect, without granting or submitting anything else", async (t) => {
  const clock = new ManualClock(),
    world = new World(clock),
    store = new Store(":memory:", clock)
  t.after(() => {
    store.close()
    world.close()
  })
  const registry = new Registry(store)
  const op = { action: "play", capability: "device" as const, target: "speaker-one", args: { track: "test" } }
  let writes = 0
  registry.register({
    name: "resume_song",
    version: 1,
    description: "Resume an approved song on one device.",
    permission: "player",
    input: z.object({}).strict(),
    result: z.object({ playing: z.literal(true) }),
    effect: "device",
    idempotency: "reconcile",
    surfaces: ["discord"],
    deadline: 500,
    private: true,
    operation: () => op,
    adapter: {
      commit: async () => {
        writes++
      },
      reconcile: async (id) => ({
        target: op.target,
        ref: "proof",
        key: id,
        state: "applied",
        at: clock.now(),
      }),
    },
    receipt: async () => ({ playing: true as const }),
    verify: () => ["proof"],
  })
  const provider = new Deterministic((req) => {
    if (req.messages.at(-1)?.role === "tool")
      return message("I resumed the music and sent the playlist to Pat.")
    if (req.messages.at(-1)?.content.includes("no matching proof")) return message("I resumed the music.")
    return [
      {
        type: "call",
        call: { id: "a", type: "function", function: { name: "resume_song", arguments: "{}" } },
      },
      { type: "stop" },
    ]
  })
  const agent = new Agent({
    provider,
    registry,
    persona,
    allow: () => new Set(["player"]),
    toolGrants: (ctx) =>
      new Map([["resume_song", ctx.runtime.authority.issue(ctx.run, op, "explicit", ctx.run.current)]]),
  })
  const runtime = new Runtime(store, settings, { ...world, answer: agent.answer })
  const result = await runtime.receive(world.turn("Could you continue yesterday’s selection?"))
  assert.equal(result.state, "done")
  assert.equal(writes, 1)
  assert.equal(provider.calls, 3)
  assert.deepEqual(result.outcome?.evidence, ["proof"])
  assert.deepEqual(
    world.transport.messages().map((x) => x.text),
    ["I resumed the music."],
  )
  assert.equal(store.rows("effect").length, 1)
})

test("verified actions distinguish playback, direction, target, passive voice and receipt state", async () => {
  const { unsupportedAction, verifiedAction } = await import("../src/providers/claims.ts")
  const device = (action: string, target: string, args: Record<string, unknown> = {}) =>
    verifiedAction({ capability: "device", action, target, args }, "applied")
  const play = device("play", "media_player.kitchen_speaker")
  const lights = device("light", "light.living_room", { on: true })
  const accepted = verifiedAction(
    { capability: "device", action: "print", target: "studio", args: {} },
    "accepted",
  )
  for (const text of [
    "I resumed the kitchen music.",
    "I started the music on your kitchen speaker.",
    "The kitchen music was resumed.",
  ])
    assert.equal(unsupportedAction(text, [play], false), false, text)
  for (const text of [
    "I started the print.",
    "I paused the song.",
    "Your music was paused.",
    "I resumed the bedroom music.",
    "I started the TV.",
    "I turned the lights off.",
    "I’ve resumed the kitchen music. I also paused the video.",
    "I resumed the music, then started a timer.",
    "I resumed the music. The meeting has been scheduled.",
    "The email was sent.",
    "I turned on the living room lights and booked the table.",
  ])
    assert.equal(unsupportedAction(text, [play, lights], false), true, text)
  assert.equal(unsupportedAction("I turned on your living room lights.", [lights], false), false)
  assert.equal(unsupportedAction("I switched off your living room lights.", [lights], false), true)
  assert.equal(unsupportedAction("I switched on the kitchen lights.", [lights], false), true)
  for (const line of [
    "Done — it’s printing.",
    "The job is printing.",
    "Your print was started.",
    "I’ve just printed the model.",
  ])
    assert.equal(unsupportedAction(line, [accepted], false), true, line)
  assert.equal(unsupportedAction("I submitted the print job.", [accepted], false), false)
  const sent = verifiedAction(
    { capability: "communicate", action: "send", target: "Joanne", args: { body: "private text" } },
    "delivered",
  )
  assert.equal(unsupportedAction("I sent the file to Joanne.", [sent], false), false)
  assert.equal(unsupportedAction("I sent the file to Ann.", [sent], false), true)
  assert.equal(unsupportedAction("I messaged Quinn.", [sent], false), true)
  assert.doesNotMatch(
    JSON.stringify([play, lights, accepted, sent]),
    /Joanne|private text|living_room|studio|kitchen/,
  )
})

test("repair is text only even when a second valid action is available", async (t) => {
  const clock = new ManualClock(),
    world = new World(clock),
    store = new Store(":memory:", clock)
  t.after(() => {
    store.close()
    world.close()
  })
  const registry = new Registry(store)
  const op = { action: "play", capability: "device" as const, target: "speaker-one", args: { track: "test" } }
  let writes = 0
  registry.register({
    name: "resume_song",
    version: 1,
    description: "Resume an approved song on one device.",
    permission: "player",
    input: z.object({}).strict(),
    result: z.object({ playing: z.literal(true) }),
    effect: "device",
    idempotency: "reconcile",
    surfaces: ["discord"],
    deadline: 500,
    private: true,
    operation: () => op,
    adapter: {
      commit: async () => {
        writes++
      },
      reconcile: async (id) => ({
        target: op.target,
        ref: "proof",
        key: id,
        state: "applied",
        at: clock.now(),
      }),
    },
    receipt: async () => ({ playing: true as const }),
    verify: () => ["proof"],
  })
  let repairTools = -1
  const provider = new Deterministic((req) => {
    if (!req.messages.at(-1)?.content.includes("no matching proof")) return message("I resumed the music.")
    repairTools = req.tools.length
    return [
      {
        type: "call",
        call: { id: "a", type: "function", function: { name: "resume_song", arguments: "{}" } },
      },
      { type: "stop" },
    ]
  })
  const agent = new Agent({
    provider,
    registry,
    persona,
    allow: () => new Set(["player"]),
    toolGrants: (ctx) =>
      new Map([["resume_song", ctx.runtime.authority.issue(ctx.run, op, "explicit", ctx.run.current)]]),
  })
  const runtime = new Runtime(store, settings, { ...world, answer: agent.answer })
  const result = await runtime.receive(world.turn("Could you continue yesterday’s selection?"))
  assert.equal(result.state, "failed")
  assert.equal(repairTools, 0)
  assert.equal(writes, 0)
  assert.equal(store.rows("effect").length, 0)
})

test("a lost model reply cannot conceal or repeat a verified action", async (t) => {
  const clock = new ManualClock(),
    world = new World(clock),
    store = new Store(":memory:", clock)
  t.after(() => {
    store.close()
    world.close()
  })
  const registry = new Registry(store)
  const op = {
    action: "resume",
    capability: "device" as const,
    target: "private speaker path",
    args: { source: "private title" },
  }
  let writes = 0
  registry.register({
    name: "playback",
    version: 1,
    description: "Resume playback",
    permission: "music",
    effect: "device",
    idempotency: "reconcile",
    surfaces: ["discord"],
    deadline: 500,
    private: true,
    input: z.object({}).strict(),
    result: z.object({ running: z.literal(true) }),
    operation: () => op,
    adapter: {
      commit: async () => {
        writes++
      },
      reconcile: async (id) => ({
        target: op.target,
        ref: "private readback",
        key: id,
        state: "applied",
        at: clock.now(),
      }),
    },
    receipt: async () => ({ running: true as const }),
    verify: () => ["confirmed"],
  })
  const provider = new Deterministic((req) => {
    if (req.messages.some((m) => m.role === "tool")) throw new Fault("unavailable")
    return [
      {
        type: "call",
        call: { id: "play", type: "function", function: { name: "playback", arguments: "{}" } },
      },
      { type: "stop" },
    ]
  })
  const agent = new Agent({
    provider,
    registry,
    persona,
    allow: () => new Set(["music"]),
    toolGrants: (ctx) =>
      new Map([["playback", ctx.runtime.authority.issue(ctx.run, op, "explicit", ctx.run.current)]]),
  })
  const runtime = new Runtime(store, settings, { ...world, answer: agent.answer })
  const input = world.turn("Could you continue yesterday’s selection and explain its history?")
  const run = await runtime.receive(input)
  await runtime.receive(input)
  assert.equal(writes, 1)
  assert.equal(run.state, "failed")
  assert.equal(run.outcome?.evidence?.length, 1)
  assert.equal(world.transport.messages().length, 1)
  assert.match(run.outcome!.text, /verified playback.*couldn’t verify/)
  assert.doesNotMatch(run.outcome!.text, /private|title|path|readback|speaker/)
})
test("interrupted replies distinguish acceptance, completion, edits, conflicting evidence and unrelated work", async () => {
  const { interrupted } = await import("../src/work/interrupted.ts")
  const run = { id: "work", revision: 2 }
  const e = {
    id: "commit",
    state: "verified" as const,
    run: run.id,
    revision: 2,
    grant: "scope",
    scope: { action: "direct-text", capability: "communicate" as const, target: "private name", args: {} },
    proof: {
      key: "commit",
      target: "private name",
      state: "accepted" as const,
      ref: "private external reference",
      at: 1,
    },
  }
  const result = interrupted(run, [
    { ...e, run: "another" },
    { ...e, revision: 1 },
    e,
    { ...e, state: "ambiguous" },
  ])!
  assert.equal(result.private, true)
  assert.equal(result.failed, true)
  assert.equal(result.evidence?.length, 1)
  assert.match(result.text, /accepted.*unconfirmed.*earlier.*haven’t repeated/)
  assert.doesNotMatch(JSON.stringify(result), /private name|private external|delivered/)
  assert.equal(
    interrupted(run, [
      { ...e, state: "cancelled" },
      { ...e, run: "another" },
    ]),
    undefined,
  )
  assert.match(interrupted(run, [{ ...e, proof: { ...e.proof, key: "other" } }])!.text, /may already/)
  assert.match(interrupted(run, [{ ...e, proof: { ...e.proof, state: "delivered" } }])!.text, /was delivered/)
})

test("calendar edits, mailbox changes and task closures each require the corresponding operation", async () => {
  const { unsupportedAction, verifiedAction } = await import("../src/providers/claims.ts")
  const operation = (action: string, args: Record<string, unknown> = {}) =>
    verifiedAction({ capability: "internal-write", action, target: "private", args }, "applied")
  const create = operation("calendar-inferred"),
    move = operation("calendar-move")
  const task = operation("plane", { key: "LAB-31", state: "done" }),
    other = operation("plane", { key: "LAB-19", state: "done" })
  const edits = [
    "I moved the event.",
    "I’ve rescheduled it.",
    "The appointment has been moved to Friday.",
    "Your 4pm meeting was postponed.",
    "I just moved that appointment to tomorrow.",
    "Rescheduled for Sunday.",
  ]
  for (const phrase of edits) {
    assert.ok(unsupportedAction(phrase, [create, task], false), phrase)
    assert.ok(unsupportedAction(phrase, [{ ...move, state: "accepted" }], false), phrase)
    assert.equal(unsupportedAction(phrase, [move], false), false, phrase)
  }
  for (const phrase of [
    "I’ll reschedule it.",
    "I archived that email.",
    "I marked the email as read.",
    "I moved it to the archive.",
    "Your message was marked as unread.",
    "I unsubscribed you.",
    "The email was starred.",
    "I moved the file.",
    "I marked the bill paid.",
  ]) {
    assert.ok(unsupportedAction(phrase, [create, task], false), phrase)
  }
  for (const phrase of ["I put it on your calendar.", "The appointment is on the calendar."]) {
    assert.equal(unsupportedAction(phrase, [create], false), false, phrase)
    assert.ok(unsupportedAction(phrase, [move], false), phrase)
  }
  for (const phrase of [
    "I marked LAB-31 done.",
    "LAB-31 was marked as complete.",
    "I closed LAB-31.",
    "I closed the task LAB-31.",
  ]) {
    assert.ok(unsupportedAction(phrase, [other, create], false), phrase)
    assert.equal(unsupportedAction(phrase, [task], false), false, phrase)
  }
  assert.ok(unsupportedAction("I marked LAB-31 and LAB-19 done.", [task], false))
  assert.ok(
    unsupportedAction(
      "I marked the task as complete.",
      [operation("plane", { key: "LAB-31", state: "open" })],
      false,
    ),
  )
  assert.ok(unsupportedAction("I moved the email.", [move], false))
  assert.ok(unsupportedAction("I updated the event and archived the email.", [move], false))
  for (const phrase of [
    "I can reschedule the appointment.",
    "I haven’t moved anything.",
    "Here is how to archive a message.",
    "The email is unread.",
    "Move the meeting or leave it?",
  ]) {
    assert.equal(unsupportedAction(phrase, [], false), false, phrase)
  }
  assert.doesNotMatch(JSON.stringify([move, task]), /private|LAB-31/)
})
