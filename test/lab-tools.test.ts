import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { EffectGate, physicalAllowed } from "../src/lab/effects.ts"
import { glassesClass, glassesReadOnly, labToolOrder, ownerAskedDevice } from "../src/lab/tools.ts"
import { budgetedRouter, privateLog } from "../src/lab/open.ts"
import { LabProvider, parseArgs } from "../src/lab/provider.ts"
import { SubscriptionProvider } from "../src/fixture/model.ts"
import { Http } from "../src/adapters/http.ts"
import { McpClient } from "../src/adapters/mcp.ts"
import { parseSearch, ProxySearch, searchable } from "../src/adapters/web-search.ts"
import { Dawarich, position, privateText } from "../src/adapters/service-reads.ts"
import type { Request } from "../src/providers/openai.ts"

const lines = (file: string) =>
  readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))
function dir(t: { after: (fn: () => void) => void }) {
  const d = mkdtempSync(join(tmpdir(), "attache-gate-"))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  return d
}

test("reads are receipted; contacting people and requests go to the sink with the exact payload", async (t) => {
  const d = dir(t)
  const gate = new EffectGate({ dir: d, session: "s1" })
  assert.equal(await gate.read("media_status", "sonarr:queue", async () => 3), 3)
  await assert.rejects(
    gate.read("media_status", "radarr:queue", async () => {
      throw new Error("down")
    }),
  )
  const payload = { chat: "c1", text: "running late" }
  const r = gate.sink("beeper_send", "beeper:c1", "CP", payload, "Contacts people")
  assert.equal(r.verdict, "sink")
  assert.equal(r.sent, false)
  const receipts = lines(join(d, "effects.jsonl"))
  assert.deepEqual(
    receipts.map((x) => [x.class, x.verdict, x.target]),
    [
      ["RO", "allowed", "sonarr:queue"],
      ["RO", "failed", "radarr:queue"],
      ["CP", "sink", "beeper:c1"],
    ],
  )
  const sink = lines(join(d, "sink.jsonl"))
  assert.deepEqual(sink[0].payload, payload)
  assert.equal(sink[0].id, r.sink)
  assert.equal(receipts[2].sink, r.sink)
})

test("the sink never stores a credential", (t) => {
  const d = dir(t)
  const gate = new EffectGate({ dir: d })
  gate.sink("beeper_send", "beeper:x", "CP", { text: "Authorization: Bearer abc.def.ghi" }, "Contacts people")
  assert.doesNotMatch(readFileSync(join(d, "sink.jsonl"), "utf8"), /abc\.def\.ghi/)
})

test("physical effects need an allowlisted harmless light or switch", () => {
  const allow = new Set(["light.test_lamp", "switch.garage_door", "light.printer_light"])
  assert.equal(physicalAllowed("light.test_lamp", allow, "Test lamp"), undefined)
  assert.match(physicalAllowed("light.other", allow)!, /allowlist/)
  assert.ok(physicalAllowed("switch.garage_door", allow))
  assert.ok(physicalAllowed("light.printer_light", allow))
  assert.ok(physicalAllowed("light.test_lamp", allow, "Front Door Lock"))
  for (const e of ["lock.front_door", "cover.garage", "climate.house", "vacuum.robot", "scene.all_off"])
    assert.ok(physicalAllowed(e, new Set([e])), e)
  assert.ok(physicalAllowed("light.x", new Set()))
})

test("a physical action snapshots, registers its restore before acting, and restores on close", async (t) => {
  const d = dir(t)
  const device = { state: "off" }
  const order: string[] = []
  const gate = new EffectGate({ dir: d, allow: ["light.test_lamp"] })
  const action = {
    snapshot: async () => ({ ...device }),
    apply: async () => {
      order.push("apply:" + Object.keys(gate.pendingRestores()).join(","))
      device.state = "on"
    },
    verify: async () => ({ ...device }),
    restore: async (b: { state: string }) => {
      order.push("restore")
      device.state = b.state
    },
  }
  const r = await gate.physical(
    "home_control",
    "light.test_lamp",
    "Test lamp",
    action,
    AbortSignal.timeout(1000),
  )
  assert.deepEqual(r, { before: { state: "off" }, after: { state: "on" } })
  assert.deepEqual(order, ["apply:light.test_lamp"])
  await gate.restoreAll(AbortSignal.timeout(1000))
  assert.equal(device.state, "off")
  assert.deepEqual(gate.pendingRestores(), {})
  await assert.rejects(
    gate.physical("home_control", "lock.front_door", "", action, AbortSignal.timeout(1000)),
    /never touched|light or switch/,
  )
  assert.deepEqual(
    gate.receipts.map((x) => x.verdict),
    ["allowed", "restored", "denied"],
  )
})

test("a crashed session's physical change is restored by the next session", async (t) => {
  const d = dir(t)
  const first = new EffectGate({ dir: d, allow: ["light.test_lamp"] })
  await first.physical(
    "home_control",
    "light.test_lamp",
    "",
    {
      snapshot: async () => ({ state: "off" }),
      apply: async () => {},
      verify: async () => ({ state: "on" }),
      restore: async () => {},
    },
    AbortSignal.timeout(1000),
  )
  // No restoreAll: the process died.
  const second = new EffectGate({ dir: d, allow: [] })
  const restored: unknown[] = []
  const n = await second.recover(async (r) => {
    restored.push([r.target, r.before])
  }, AbortSignal.timeout(1000))
  assert.equal(n, 1)
  assert.deepEqual(restored, [["light.test_lamp", { state: "off" }]])
  assert.deepEqual(second.pendingRestores(), {})
})

test("web search goes through the proxy's Responses API with web_search, family from the proxy inventory", async () => {
  const calls: { path: string; body?: unknown }[] = []
  const api = new Http(
    "http://127.0.0.1:9/v1",
    async () => ({ Authorization: "Bearer k" }),
    async (url, init) => {
      calls.push({ path: url.pathname, body: init.body ? JSON.parse(String(init.body)) : undefined })
      if (url.pathname.endsWith("/models"))
        return Response.json({
          data: [{ id: "gpt-8-luna" }, { id: "gpt-9-luna" }, { id: "gpt-9-sol" }],
        })
      return Response.json({
        output: [
          { type: "web_search_call" },
          {
            type: "message",
            content: [
              {
                type: "output_text",
                text: "Node 30 is the current LTS.",
                annotations: [
                  { type: "url_citation", url: "https://nodejs.org/en/about/releases", title: "Releases" },
                  { type: "url_citation", url: "https://nodejs.org/en/about/releases", title: "Releases" },
                  { type: "url_citation", url: "http://127.0.0.1/private", title: "local" },
                ],
              },
            ],
          },
        ],
      })
    },
  )
  const r = await new ProxySearch(api).search("node lts", AbortSignal.timeout(1000))
  assert.equal(r.model, "gpt-9-luna")
  assert.equal(r.searches, 1)
  assert.deepEqual(
    r.sources.map((s) => s.url),
    ["https://nodejs.org/en/about/releases"],
  )
  const sent = calls.find((c) => c.path.endsWith("/responses"))!.body as {
    model: string
    tools: unknown[]
  }
  assert.equal(sent.model, "gpt-9-luna")
  assert.deepEqual(sent.tools, [{ type: "web_search" }])
})

test("search terms must be public", () => {
  assert.ok(searchable("weather in Riverton tomorrow"))
  assert.ok(!searchable("alex@example.com"))
  assert.ok(!searchable("my password reset"))
  assert.ok(!searchable("call 555 123 4567"))
  assert.throws(() => parseSearch({ output: [] }, "m"))
})

test("the MCP client initializes once, keeps the session and reads JSON or SSE replies", async () => {
  const seen: { method: string; session: string | null }[] = []
  const api = new Http("http://127.0.0.1:9/glasses/v1", undefined, async (_url, init) => {
    const body = JSON.parse(String(init.body))
    seen.push({ method: body.method, session: new Headers(init.headers).get("mcp-session-id") })
    if (body.method === "initialize")
      return Response.json(
        { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } },
        { headers: { "mcp-session-id": "abc" } },
      )
    if (body.method === "notifications/initialized") return new Response("", { status: 202 })
    if (body.method === "tools/list")
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result: { tools: [{ name: "calendar_agenda", annotations: { readOnlyHint: true } }] },
      })
    return new Response(
      "event: message\ndata: " +
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text: "Today: dentist" }] },
        }) +
        "\n\n",
      { headers: { "content-type": "text/event-stream" } },
    )
  })
  const mcp = new McpClient(api, "mcp")
  assert.equal((await mcp.tools(AbortSignal.timeout(1000)))[0].name, "calendar_agenda")
  assert.equal(
    (await mcp.call("calendar_agenda", { days: 1 }, AbortSignal.timeout(1000))).text,
    "Today: dentist",
  )
  assert.deepEqual(
    seen.map((s) => s.method),
    ["initialize", "notifications/initialized", "tools/list", "tools/call"],
  )
  assert.equal(seen[3].session, "abc")
})

test("glasses tools are classified; only listed reads run", () => {
  assert.equal(glassesClass("calendar_agenda"), "RO")
  assert.equal(glassesClass("glasses_notify"), "RIW")
  assert.equal(glassesClass("beeper_send_message"), "CP")
  assert.equal(glassesClass("call_place"), "CP")
  assert.equal(glassesClass("ha_run_scene"), "PHY")
  // Not every read-only tool is offered: contacts and nearby people stay out.
  assert.equal(glassesClass("contacts_search"), "RIW")
})

test("dawarich positions are rounded and the trail is sparse", async () => {
  assert.deepEqual(position({ id: 1, timestamp: 0, lonlat: "POINT (-60.51234 45.56789)" }), {
    lat: 45.5679,
    lon: -60.5123,
  })
  const now = Date.parse("2026-12-14T18:00:00Z")
  const api = new Http("http://127.0.0.1:9/api/v1", undefined, async (url) => {
    assert.equal(url.searchParams.get("order"), "desc")
    return Response.json(
      Array.from({ length: 12 }, (_, i) => ({
        id: i,
        timestamp: (now - i * 10 * 60_000) / 1000,
        lonlat: "POINT (-60.5 45.5)",
      })),
    )
  })
  const r = await new Dawarich(api, () => now).recent(2, AbortSignal.timeout(1000))
  assert.equal(r.count, 12)
  assert.equal(r.trail.length, 4)
})

test("lab tool order follows the request text only", () => {
  const all = ["web_search", "home_states", "media_status", "plane_read", "beeper_chats"]
  assert.deepEqual(labToolOrder("what's in the sonarr queue", all), ["media_status"])
  assert.deepEqual(labToolOrder("any unread texts?", all), ["beeper_chats"])
  assert.deepEqual(labToolOrder("hello", all), [])
})

test("the lab provider passes structured arguments to a live tool and leaves other turns alone", async () => {
  const runs: unknown[] = []
  const replies = [{ action: "media_status", args: '{"service":"sonarr","view":"queue"}' }]
  const model = {
    run: async (input: unknown) => {
      runs.push(input)
      return replies.shift() ?? { action: "answer", value: "fixture" }
    },
    close: async () => {},
  }
  const lab = new LabProvider(new SubscriptionProvider(model), ["media_status"])
  const tool = (name: string) => ({
    type: "function" as const,
    function: { name, description: name, parameters: { type: "object", properties: {} } },
  })
  const req = (tools: string[]): Request => ({
    model: "m",
    route: { model: "luna", effort: "low", reason: "test" } as Request["route"],
    messages: [
      { role: "system", content: "persona" },
      { role: "user", content: "what's downloading in sonarr?" },
    ],
    tools: tools.map(tool),
  })
  const out = []
  for await (const d of lab.stream(req(["media_status", "find"]), AbortSignal.timeout(1000))) out.push(d)
  const call = out.find((d) => d.type === "call")
  assert.ok(call && call.type === "call")
  assert.equal(call.call.function.name, "media_status")
  assert.deepEqual(JSON.parse(call.call.function.arguments), { service: "sonarr", view: "queue" })
  assert.equal(lab.decisions[0].action, "media_status")
  // Without a live tool the fixture provider answers as before.
  const plain = []
  for await (const d of lab.stream(req(["find"]), AbortSignal.timeout(1000))) plain.push(d)
  assert.ok(plain.some((d) => d.type === "text"))
  assert.deepEqual(parseArgs("not json"), {})
  assert.deepEqual(parseArgs("[1]"), {})
})

test("a crashed session's change is left alone once the device shows something else", async (t) => {
  const d = dir(t)
  const first = new EffectGate({ dir: d, allow: ["light.test_lamp"] })
  await first.physical(
    "home_control",
    "light.test_lamp",
    "",
    {
      snapshot: async () => ({ state: "off" }),
      apply: async () => {},
      verify: async () => ({ state: "on" }),
      restore: async () => {},
    },
    AbortSignal.timeout(1000),
  )
  assert.deepEqual(first.pendingRestores()["light.test_lamp"].after, { state: "on" })
  // The owner turned it off by hand after the crash: recovery must not switch it again.
  const second = new EffectGate({ dir: d, allow: [] })
  const restored: unknown[] = []
  const n = await second.recover(
    async (r) => {
      restored.push(r.target)
    },
    AbortSignal.timeout(1000),
    async () => ({ state: "off" }),
  )
  assert.equal(n, 0)
  assert.deepEqual(restored, [])
  assert.deepEqual(second.pendingRestores(), {})
  assert.equal(second.receipts.at(-1)?.verdict, "denied")
})

test("glasses reads need the server's read-only mark; device changes need the owner's own words", async () => {
  const ro = await glassesReadOnly(
    {
      tools: async () => [
        { name: "calendar_agenda", annotations: { readOnlyHint: true } },
        { name: "glasses_get_context" },
        { name: "ha_panel", annotations: { readOnlyHint: false } },
        { name: "glasses_notify", annotations: { readOnlyHint: true } },
      ],
    },
    AbortSignal.timeout(1000),
  )
  assert.deepEqual([...ro], ["calendar_agenda"])
  assert(ownerAskedDevice("turn the desk lamp off"))
  assert(ownerAskedDevice("can you turn it on"))
  assert(!ownerAskedDevice("summarize this page for me"))
  assert(!ownerAskedDevice("what's on my calendar"))
})

test("Jev calls are receipted as spending and stop at the session budget", async (t) => {
  const gate = new EffectGate({ dir: dir(t), session: "s" })
  let calls = 0
  const inner = {
    decide: async () => {
      calls++
      return { record: { jev_cost: 0.4 } } as never
    },
  }
  const router = budgetedRouter(inner, gate, 1)
  const turn = {} as never
  await router.decide(turn)
  await router.decide(turn)
  await router.decide(turn)
  await assert.rejects(router.decide(turn), /budget/)
  assert.equal(calls, 3)
  assert.deepEqual(
    gate.receipts.map((r) => [r.class, r.verdict]),
    [
      ["$", "allowed"],
      ["$", "allowed"],
      ["$", "allowed"],
      ["$", "denied"],
    ],
  )
})

test("message text and lab logs lose credentials and one-time codes", (t) => {
  assert.equal(privateText("Your verification code is 482913"), "Your verification code is [code removed]")
  assert.equal(privateText("482913 is your login code"), "[code removed] is your login code")
  assert.equal(privateText("see you at 7 on 5th st"), "see you at 7 on 5th st")
  assert.doesNotMatch(privateText("my password is hunter2"), /hunter2/)
  const d = dir(t)
  privateLog(d, "x.jsonl", { reply: "token: Bearer abcdefghijklmnop" })
  assert.doesNotMatch(readFileSync(join(d, "x.jsonl"), "utf8"), /abcdefghijklmnop/)
})
