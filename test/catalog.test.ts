import { test } from "node:test"
import assert from "node:assert/strict"
import { ManualClock, minute } from "../src/core/util.ts"
import { Http } from "../src/adapters/http.ts"
import { CodexCatalog, CodexProxy, resolveRelease, subscriptionEffort } from "../src/providers/catalog.ts"
import { Compatible, type Delta } from "../src/providers/openai.ts"
import { proxyScan } from "../src/delivery/scan.ts"
import { Store } from "../src/core/store.ts"
import { T3Runner } from "../src/adapters/t3.ts"
import { briefFor } from "../src/work/workers.ts"
import { fixture } from "../src/fixture/app.ts"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
const signal = new AbortController().signal
const rows = (...models: string[]) => models.map((model) => ({ model }))
test("selection respects the account and numeric release order across major, minor and patch versions", () => {
  const stable = rows(
    "gpt-5.6-sol",
    "gpt-80.3-sol",
    "gpt-80.11-sol",
    "gpt-80.11.2-sol",
    "gpt-90.1-astra",
    "gpt-80.2-luna",
  )
  const other = [
    ...rows(
      "gpt-99.1-sol-preview",
      "gpt-98.1-sol-test",
      "other-98-sol",
      "gpt-81.0-sol/obsolete",
      "sol",
      "gpt-97-sol\n",
      "gpt-1e8-sol",
    ),
    { model: "gpt-83.1-sol", hidden: true },
    { model: "gpt-84-sol", deprecated: true },
    { model: "gpt-85-sol", upgrade: "other" },
  ]
  assert.equal(resolveRelease([...other, ...stable.toReversed()], "sol").model, "gpt-80.11.2-sol")
  assert.equal(resolveRelease([...stable, ...rows("gpt-81-sol")], "sol").model, "gpt-81-sol")
  assert.equal(
    resolveRelease([...stable, { model: "gpt-87-neon", isDefault: true }], "default").model,
    "gpt-87-neon",
  )
  assert.throws(() => resolveRelease(stable, "default"), /unambiguous/)
  assert.throws(() =>
    resolveRelease(
      [
        { model: "gpt-80-astra", isDefault: true },
        { model: "gpt-80-luna", isDefault: true },
      ],
      "default",
    ),
  )
  assert.throws(() => resolveRelease(other, "sol"))
  assert.throws(() => resolveRelease(rows("gpt-88-sol", "gpt-88.0-sol"), "sol"))
  assert.throws(() => resolveRelease(stable, "gpt-5.6-sol"), /changed/)
  assert.throws(() =>
    resolveRelease([...stable, { model: "gpt-81-sol", efforts: ["low"] }], "sol", { effort: "medium" }),
  )
  assert.throws(() =>
    resolveRelease([...stable, { model: "gpt-81-sol", inputModalities: ["text"] }], "sol", { image: true }),
  )
})
test("refreshes without restart or redundant reads, holds a missing, incomplete or downgraded catalog, and recovers", async () => {
  const clock = new ManualClock()
  let releases = rows("gpt-25.1-sol"),
    reads = 0
  const service = new CodexCatalog(
    async () => {
      reads++
      return releases
    },
    () => clock.now(),
  )
  const current = () => service.resolve("sol")
  assert.deepEqual(await Promise.all(Array.from({ length: 5 }, current)), Array(5).fill("gpt-25.1-sol"))
  assert.equal(reads, 1)
  releases = rows("gpt-25.1-sol", "gpt-25.10-sol")
  clock.advance(minute)
  assert.equal(await current(), "gpt-25.10-sol")
  assert.equal(reads, 2)
  for (const list of [[], rows("gpt-25.1-luna"), rows("gpt-25.1-sol")]) {
    releases = list
    clock.advance(minute)
    await assert.rejects(current)
  }
  releases = rows("gpt-26-sol")
  service.expire()
  assert.equal(await current(), "gpt-26-sol")
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(service.resolve("sol", {}, ac.signal), /cancelled/)
})
test("one proxy resolves every chat and scan, rejects bypasses and never replays a failed generation", async () => {
  let current = "gpt-40-sol",
    status = 200
  const targets: string[] = [],
    sent: string[] = [],
    logged: string[] = []
  const api = new Http("https://codex.invalid/v1", undefined, async (url, init) => {
    targets.push(url.pathname)
    if (url.pathname === "/v1/models") {
      assert.equal(init.body, undefined)
      return Response.json({
        data: [
          { id: "gpt-5.6-sol" },
          { id: current, owned_by: "openai" },
          { id: "gpt-98-sol", owned_by: "other" },
          { id: "gpt-41-astra", input_modalities: ["text", "image"] },
        ],
      })
    }
    sent.push(JSON.parse(String(init.body)).model)
    return Response.json({}, { status })
  })
  const proxy = new CodexProxy(api, (role, id) => logged.push(role + " " + id))
  const invoke = (model: string, image = false) =>
    proxy.request("chat/completions", {
      signal,
      body: { model, messages: [{ content: image ? [{ type: "image_url" }] : "prompt" }] },
    })
  await invoke("sol")
  await invoke("astra", true)
  await assert.rejects(invoke("gpt-5.6-sol"), /Codex family/)
  await assert.rejects(invoke("fallback"))
  await assert.rejects(invoke("luna"))
  await assert.rejects(proxy.request("completions", { signal }))
  assert.equal(targets.filter((x) => x.endsWith("models")).length, 1)
  status = 404
  await assert.rejects(invoke("sol"))
  assert.deepEqual(sent, ["gpt-40-sol", "gpt-41-astra", "gpt-40-sol"])
  current = "gpt-41-sol"
  status = 200
  await invoke("sol")
  assert.equal(sent.at(-1), current)
  assert.equal(logged.at(-1), "sol " + current)
  assert.equal(targets.filter((x) => x.endsWith("models")).length, 2)
})
test("a worker launch uses the release from the current catalog, refuses an obsolete brief and retains ownership across upgrades", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "builder-model-"))
  const f = fixture(root, { persist: false, auto: false })
  const store = new Store(":memory:", new ManualClock())
  t.after(async () => {
    store.close()
    await f.app.drain()
    f.close()
    rmSync(root, { recursive: true, force: true })
  })
  const r = f.app.inbox.get(f.app.accept(f.world.turn("Build a party planner")).request)!
  const brief = briefFor(f.app.inbox, r)
  const sent: string[] = []
  let current = "gpt-99.2-sol"
  const runner = new T3Runner(
    store,
    {
      async call(name, args) {
        assert.equal(name, "t3_call")
        const payload = args.payload as {
          modelSelection: { provider: string; model: string }
          initialMessage: { text: string }
        }
        assert.equal(payload.modelSelection.provider, "codex")
        assert.ok(payload.initialMessage.text.includes(current))
        sent.push(payload.modelSelection.model)
        return {}
      },
    },
    { project: brief.project, device: brief.device, provider: "codex", branch: "main", models: ["sol"] },
    async () => ({ ok: false, proof: "" }),
  )
  runner.resolveModel = async (name) => resolveRelease(rows(current), name).model
  // This machine serves only Sol, so the builder's family here is Sol whatever it would prefer.
  brief.model = await runner.resolveModel("sol", brief.effort, signal)
  current = "gpt-99.3-sol"
  await assert.rejects(runner.start("worker", brief, signal), /changed/)
  assert.deepEqual(sent, [])
  brief.model = await runner.resolveModel("sol", brief.effort, signal)
  await runner.start("worker", brief, signal)
  current = "gpt-99.4-sol"
  await runner.start("worker", brief, signal)
  assert.deepEqual(sent, ["gpt-99.3-sol"])
})

test("/models checks current releases without prompting. Thread preferences follow an upgrade and never persist a version", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "catalog-session-"))
  const f = fixture(root, { persist: false, auto: false })
  t.after(async () => {
    await f.app.drain()
    f.close()
    rmSync(root, { recursive: true, force: true })
  })
  let available = rows("gpt-56.1-sol", "gpt-56-astra", "gpt-55-luna")
  const catalog = new CodexCatalog(async () => available)
  f.install.agent.options.provider.catalog = catalog
  const say = (text: string) => f.app.receive(f.world.turn(text))
  const chosen = await say("/model SOL")
  assert.match(chosen.outcome?.text ?? "", /56\.1-sol/)
  const sticky = () => f.app.inbox.focus(chosen.focus)?.model
  assert.equal(sticky(), "sol")
  available = rows("gpt-56.3-sol", "gpt-56-astra")
  const listed = await say("/models")
  assert.match(listed.outcome?.text ?? "", /56\.3-sol/)
  assert.match(listed.outcome?.text ?? "", /Luna · unavailable/)
  assert.equal((await say("/model luna")).state, "failed")
  assert.equal((await say("/model gpt-5.6-sol")).state, "failed")
  assert.equal(sticky(), "sol")
  await say("/model AUTO")
  assert.equal(sticky(), undefined)
  assert.equal(f.provider.calls, 0)
})

test("the newest seen release survives cold boots, stale caches and reordered lists without dispatching or pinning the old release", async (t) => {
  const path = mkdtempSync(join(tmpdir(), "catalog-restart-")),
    db = join(path, "catalog.sqlite")
  const clock = new ManualClock()
  let store = new Store(db, clock)
  t.after(() => {
    store.close()
    rmSync(path, { recursive: true, force: true })
  })
  let published = ["gpt-71.2-sol", "gpt-71.9-sol"]
  const sent: string[] = []
  const api = new Http("https://inventory.invalid/v1", undefined, async (url, opts) => {
    if (url.pathname.endsWith("/models")) return Response.json({ data: published.map((id) => ({ id })) })
    sent.push(JSON.parse(String(opts.body)).model)
    return Response.json({})
  })
  const boot = () => new CodexProxy(api, undefined, () => clock.now(), store)
  const ask = (p: CodexProxy, model = "sol") =>
    p.request("chat/completions", { signal, body: { model, messages: [] } })
  const first = boot()
  await ask(first)
  assert.equal(store.get("codex-release", "sol"), "gpt-71.9-sol")
  store.close()
  store = new Store(db, clock)
  published = ["gpt-71.2-sol", "gpt-72-astra"]
  const cold = boot()
  await assert.rejects(ask(cold), /downgrade/)
  await ask(cold, "astra")
  await assert.rejects(ask(cold), /downgrade/)
  assert.equal(store.get("codex-release", "sol"), "gpt-71.9-sol")
  published = ["gpt-71.10-sol", "gpt-71.9-sol"]
  await ask(cold)
  published = ["gpt-72-sol"]
  await ask(boot())
  // An already warm client has an older cached list.
  await assert.rejects(ask(cold), /downgrade/)
  await ask(cold)
  assert.deepEqual(sent, ["gpt-71.9-sol", "gpt-72-astra", "gpt-71.10-sol", "gpt-72-sol", "gpt-72-sol"])
  assert.deepEqual(
    store.rows("codex-release").map((r) => r.data),
    ["gpt-72-sol", "gpt-72-astra"],
  )
  store.put("codex-release", "sol", "broken")
  await assert.rejects(ask(boot()), /review/)
  assert.equal(sent.length, 5)
})

test("a proxy cannot switch models after a tool proposal or while reading a scan", async () => {
  const latest = "gpt-89.10-astra"
  let label: string | undefined = "gpt-89.9-astra",
    lists = 0,
    dispatches = 0
  const provider = new CodexProxy(
    new Http("https://catalog.invalid/v1", undefined, async (url, opts) => {
      if (url.pathname.endsWith("/models")) {
        lists++
        return Response.json({ data: [{ id: latest }, { id: "gpt-89.9-astra" }] })
      }
      const req = JSON.parse(String(opts.body))
      assert.equal(req.model, latest)
      dispatches++
      if (!req.stream)
        return Response.json({
          model: label,
          choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ text: "orchard" }) } }],
        })
      const chunks = [
        {
          model: latest,
          choices: [
            {
              finish_reason: "tool_calls",
              delta: {
                tool_calls: [{ index: 0, id: "proposal", function: { name: "find", arguments: "{}" } }],
              },
            },
          ],
        },
        { model: label, choices: [], usage: { prompt_tokens: 2, completion_tokens: 5 } },
      ]
      return new Response(
        chunks.map((c) => "data: " + JSON.stringify(c) + "\n\n").join("") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      )
    }),
  )
  const output: Delta[] = []
  const ask = async () => {
    for await (const e of new Compatible(provider).stream(
      {
        model: "astra",
        route: { model: "astra", priority: false, reason: "owner", sensitive: false, effort: "medium" },
        tools: [],
        messages: [],
      },
      signal,
    ))
      output.push(e)
  }
  const scan = proxyScan(provider, "astra")
  await assert.rejects(ask, /different Codex/)
  assert.equal(output.length, 0)
  assert.equal(dispatches, 1)
  await assert.rejects(scan(Buffer.from("fixture"), signal), /different Codex/)
  assert.equal(dispatches, 2)
  assert.equal(lists, 2)
  label = latest
  await ask()
  assert.deepEqual(
    output.map((e) => e.type),
    ["usage", "call", "stop"],
  )
  assert.equal(lists, 3)
  label = undefined
  assert.equal(await scan(Buffer.from("fixture"), signal), "orchard")
  assert.equal(dispatches, 4)
})

for (const rolling of [false, true]) {
  test(
    "a catalog change during guidance " +
      (rolling
        ? "stops a second conflict without launching"
        : "rebuilds the instructions and launches just once"),
    async (t) => {
      const root = mkdtempSync(join(tmpdir(), "builder-refresh-")),
        clock = new ManualClock()
      const f = fixture(root, { clock, persist: false, auto: false })
      t.after(async () => {
        await f.app.drain()
        f.close()
        rmSync(root, { recursive: true, force: true })
      })
      const machine = { ...f.app.settings.worker, provider: "codex", models: ["sol"], branch: "main" }
      const sent: string[] = [],
        prepared: string[] = []
      let version = 1,
        reads = 0
      const catalog = new CodexCatalog(
        async () => {
          reads++
          return rows("gpt-83." + version + "-sol")
        },
        () => clock.now(),
        f.store,
      )
      const runner = new T3Runner(
        f.store,
        {
          async call(name, params) {
            if (name === "t3_thread")
              return {
                threadId: params.threadId,
                projectId: machine.project,
                branch: "main",
                state: "running",
                progress: "Building",
                updatedAt: new Date(clock.now()).toISOString(),
              }
            assert.equal(params.method, "orchestration.launchThread")
            const payload = params.payload as {
              modelSelection: { model: string }
              initialMessage: { text: string }
            }
            sent.push(payload.modelSelection.model)
            assert.ok(payload.initialMessage.text.includes("Instructions for gpt-83.2-sol"))
            assert.ok(!payload.initialMessage.text.includes("gpt-83.1-sol"))
            return {}
          },
        },
        machine,
        async () => ({ ok: false, proof: "" }),
      )
      runner.resolveModel = (name, effort, signal, refresh) =>
        catalog.resolve(name, { effort: subscriptionEffort.parse(effort) }, signal, refresh)
      f.app.workers.runner = runner
      f.app.workers.guidance = {
        async brief(brief) {
          prepared.push(brief.model)
          brief.constraints.push("Instructions for " + brief.model)
          if (rolling || version === 1) version++
        },
      }
      const work = await f.app.receive(f.world.turn("Build a printable calendar page"))
      assert.deepEqual(prepared, ["gpt-83.1-sol", "gpt-83.2-sol"])
      assert.equal(reads, 3)
      assert.deepEqual(sent, rolling ? [] : ["gpt-83.2-sol"])
      assert.equal(f.store.rows("t3").length, rolling ? 0 : 1)
      assert.equal(work.state, rolling ? "failed" : "waiting")
      const info = await f.app.receive(f.world.turn("/model last"))
      assert.match(
        info.outcome!.text,
        rolling ? /don’t have/ : /Last builder.*gpt-83\.2-sol requested.*upstream unreported/,
      )
      assert.equal(f.app.inbox.focus(work.focus)?.last, work.id)
      const denied = await f.app.receive(f.world.turn("/model last", { audience: "shared" }))
      assert.doesNotMatch(denied.outcome!.text, /gpt-/)
    },
  )
}
test("a proxy can mark a listed release as superseded without removing its model ID", async () => {
  const api = new CodexProxy(
    new Http("https://fixture.invalid/v1", undefined, async () =>
      Response.json({
        data: [{ id: "gpt-82.6-sol", upgrade: "gpt-84-sol" }],
      }),
    ),
  )
  await assert.rejects(api.catalog.resolve("sol", {}, signal), /unambiguous/)
})
