import test from "node:test"
import crypto from "node:crypto"
import { syncBuiltinESMExports } from "node:module"
import assert from "node:assert/strict"
import { ManualClock, redact, sensitive, token } from "../src/core/util.ts"
import { Store } from "../src/core/store.ts"
import { loadSettings } from "../src/core/settings.ts"
import { World } from "../src/fixture/world.ts"
import { Runtime } from "../src/core/runtime.ts"
import { Deterministic } from "../src/providers/openai.ts"
import { loadPersona } from "../src/providers/context.ts"
import { Agent } from "../src/providers/agent.ts"
import { Registry } from "../src/tools/registry.ts"

test("private values, escaped strings and header continuations stay out of normal conversation", () => {
  const marker = token()
  const examples = [
    "Authorization: Bot " + marker,
    "Set-Cookie: flag=value; session=" + marker,
    "DISCORD_BOT_TOKEN=" + marker,
    JSON.stringify({ gateway_token: "two words \\" + marker }),
    JSON.stringify({ apiKey: "two words \u0022 " + marker }),
    "client_secret='" + marker + "'",
    ["https://discord.com", "api", "v10", "webhooks", "123", marker].join("/"),
    [token().slice(0, 24), token().slice(-6), marker].join("."),
    "Basic " + Buffer.from(":" + marker).toString("base64"),
  ]
  for (const [i, text] of examples.entries()) {
    assert.ok(sensitive(text), "sensitive class " + i)
    assert.equal(redact(text).includes(marker), false, "class " + i)
    assert.equal(sensitive(redact(text)), false, "repeat " + i)
  }
  for (const text of [
    "What’s a basic recipe?",
    "I need basic information.",
    "Show the basic rules.",
    "Refer to a bot token in the manual.",
    "https://example.invalid/story?sig=demo&utm_source=link",
    "Keep my ticket in the app.",
  ]) {
    assert.equal(redact(text), text)
  }
})

test("a credential in a metadata field or escaped tool argument never reaches history, dispatch or another call", async (t) => {
  const clock = new ManualClock(),
    store = new Store(":memory:", clock),
    world = new World(clock)
  t.after(() => {
    world.close()
    store.close()
  })
  const marker = token(),
    field = "bot_token=" + marker
  const provider = new Deterministic(() => [
    { type: "usage", input: 5, output: 4, upstream: field, priority: field },
    {
      type: "call",
      call: {
        id: "check",
        type: "function",
        function: {
          name: "lookup",
          arguments: JSON.stringify({ subject: field }).replace("bot", "b\\u006ft"),
        },
      },
    },
    { type: "stop" },
  ])
  const agent = new Agent({
    provider,
    registry: new Registry(store),
    persona: loadPersona(),
    allow: () => new Set(),
  })
  const runtime = new Runtime(store, loadSettings(), { ...world, answer: agent.answer })
  const request = world.turn("Which book did we discuss?")
  for (const data of [
    { room: field },
    { device: field },
    { selection: field },
    { reply: { message: field, venue: request.venue } },
  ]) {
    assert.throws(() => runtime.accept({ ...request, ...data }))
  }
  assert.equal(store.rows("inbox").length, 0)
  const r = await runtime.receive(request)
  assert.equal(r.state, "failed")
  assert.equal(provider.calls, 1)
  assert.ok(!store.rows<{ name: string }>("metric").some((x) => x.data.name === "tool"))
  for (const table of ["inbox", "run", "metric", "outbox", "spill", "effect"]) {
    assert.equal(JSON.stringify(store.rows(table)).includes(marker), false, table)
  }
})

test("locally generated opaque IDs cannot randomly trigger credential rejection", (t) => {
  const prefix = ["s", "k", "-"].join("")
  const collision = prefix + "q".repeat(29)
  assert.equal(sensitive(collision), true)
  const draw = t.mock.method(crypto, "randomBytes")
  try {
    draw.mock.mockImplementationOnce(() => Buffer.from(collision, "base64url"))
    draw.mock.mockImplementationOnce(() => Buffer.alloc(24, 7), 1)
    syncBuiltinESMExports()
    const fresh = token()
    assert.equal(draw.mock.callCount(), 2)
    assert.equal(fresh.length, 32)
    assert.equal(sensitive(fresh), false)
    assert.equal(sensitive(collision), true)
  } finally {
    draw.mock.restore()
    syncBuiltinESMExports()
  }
})
