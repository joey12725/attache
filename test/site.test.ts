import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { once } from "node:events"
import { setTimeout as pause } from "node:timers/promises"
import type { AddressInfo } from "node:net"
import { connect } from "../src/connected.ts"
import { exampleSite as raw } from "../src/fixture/site.ts"
import { Store } from "../src/core/store.ts"
import { hour, key, ManualClock, minute, sha, token } from "../src/core/util.ts"
import { channelDeclaration, memoryChannels } from "../src/adapters/channels.ts"
import { Http, type Fetcher } from "../src/adapters/http.ts"
import { ServiceReadiness } from "../src/ops/readiness.ts"
import { Gate } from "../src/ops/gate.ts"
import { defaultAlarmScripts, parseSite, probes } from "../src/ops/site.ts"
import { requiredEvidence, routes } from "../src/ops/bindings.ts"
import { fixture } from "../src/fixture/app.ts"

const zone = "America/Menominee"
function system(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "attache-site-")),
    clock = new ManualClock(),
    store = new Store(":memory:", clock)
  t.after(() => {
    store.close()
    rmSync(root, { force: true, recursive: true })
  })
  const site = parseSite(raw()),
    gate = new Gate(store, site)
  const permit = {
    site: key(site),
    until: clock.now() + hour,
    epochs: Object.fromEntries(routes.map((r) => [r, 1])),
    evidence: Object.fromEntries(requiredEvidence.map((n) => [n, sha(n)])),
  }
  const handover = () => {
    for (const route of routes) {
      gate.fences.freeze(route, "hermes", 0)
      gate.fences.transfer({
        route,
        epoch: 0,
        from: "hermes",
        to: "attache",
        drained: true,
        approved: true,
        receiptsVerified: true,
        destinationVerified: true,
        snapshot: "test",
        checkpoint: "frozen",
        ownerProof: "simulation",
        wakeCursor: "offset",
        validUntil: clock.now() + hour,
      })
    }
    gate.acquire(permit)
  }
  let busy = false,
    missing = false
  const keys = new Map<string, string>(),
    requests: string[] = []
  const resolve = async (name: string) => {
    if (!keys.has(name)) keys.set(name, token())
    return keys.get(name)!
  }
  const fetcher: Fetcher = async (url, init) => {
    requests.push(url.hostname + url.pathname)
    const respond = (x: unknown) => Response.json(x)
    switch (url.hostname + url.pathname) {
      case "memory.invalid/v1/channels":
        return respond((missing ? [] : memoryChannels).map((name) => channelDeclaration(name)))
      case "plane.invalid/api/v1/users/me/":
        return respond({ id: "agent" })
      case "plane.invalid/api/v1/workspaces/lab/projects/p/states/":
        return respond(Object.values(site.plane.states).map((id) => ({ id })))
      case "home.invalid/api/states/light.one":
      case "home.invalid/api/states/media_player.clock":
        return respond({
          entity_id: url.pathname.split("/").at(-1),
          state: "off",
          last_updated: new Date(clock.now()).toISOString(),
        })
      case "home.invalid/api/config":
        return respond({ time_zone: zone, version: "local" })
      case "home.invalid/api/services":
        return respond([
          {
            domain: "script",
            services: Object.fromEntries(
              Object.values(defaultAlarmScripts).map((s) => [s.replace(/^script\./, ""), {}]),
            ),
          },
        ])
      case "discord.invalid/users/@me":
        return respond({ id: "112", bot: true })
      case "discord.invalid/oauth2/applications/@me":
        return respond({ id: "112" })
      case "discord.invalid/channels/122":
        return respond({ id: "122", type: 0, guild_id: "222" })
      case "discord.invalid/channels/122/permissions/member/112":
        return respond({ permissions: String((1n << 40n) - 1n) })
      case "discord.invalid/channels/111":
        return respond({ id: "111", type: 1, recipients: [{ id: "123" }] })
      case "provider.invalid/models":
        return respond({ data: ["astra", "luna", "sol"].map((family) => ({ id: "gpt-71-" + family })) })
      case "composio.invalid/tools/execute/GOOGLECALENDAR_EVENTS_LIST": {
        const req = JSON.parse(String(init.body))
        return respond({
          successful: true,
          data: {
            items: busy
              ? [
                  {
                    id: "event",
                    status: "confirmed",
                    summary: "Private conflict",
                    start: { dateTime: req.arguments.timeMin },
                    end: { dateTime: req.arguments.timeMax },
                  },
                ]
              : [],
          },
        })
      }
    }
    throw Error("No external network in tests")
  }
  return {
    site,
    root,
    store,
    clock,
    gate,
    permit,
    handover,
    resolve,
    fetcher,
    requests,
    block: () => {
      busy = true
    },
    missing: (outage = true) => {
      missing = outage
    },
  }
}
async function serving(t: TestContext) {
  const s = system(t)
  s.handover()
  return listening(t, s)
}
async function listening(t: TestContext, s: ReturnType<typeof system>, readiness?: ServiceReadiness) {
  const live = await connect({ ...s, readiness })
  live.server.listen(0, "127.0.0.1")
  await once(live.server, "listening")
  t.after(() => {
    live.stop()
    live.server.close()
  })
  const url = "http://127.0.0.1:" + (live.server.address() as AddressInfo).port
  const post = async (role: string, path: string, data?: unknown) =>
    fetch(url + path, {
      method: data ? "POST" : "GET",
      headers: { "x-attache-client": role, Authorization: "Bearer " + (await s.resolve("client." + role)) },
      body: data ? JSON.stringify(data) : undefined,
    })
  return { ...live, ...s, post }
}
test("probes never write, startup requires the handover and a live lease, loss fences the next request", async (t) => {
  const s = system(t)
  const { site, gate, fetcher, requests, permit, resolve, clock, store } = s
  const safe: Fetcher = async (url, init) => {
    assert.equal(init.method, "GET")
    return fetcher(url, init)
  }
  assert.equal((await probes(site, resolve, safe)).ok, true)
  s.missing()
  assert.deepEqual((await probes(site, resolve, safe)).gaps, ["memory"])
  assert.throws(() => gate.acquire(permit))
  assert.throws(() => parseSite({ ...raw(), discord: { ...raw().discord, dm: "122" } }))
  s.handover()
  assert.throws(() => new Gate(store, site).acquire(permit))
  const effect = gate.fetch("home", fetcher),
    url = new URL("https://home.invalid/api/config")
  await effect(url, {})
  const before = requests.length
  clock.advance(16000)
  await assert.rejects(effect(url, {}))
  assert.equal(requests.length, before)
  const replacement = new Gate(store, site)
  replacement.acquire(permit)
  replacement.fences.freeze("home", "attache", 1)
  assert.throws(() => replacement.assert("home"))
  gate.release()
  replacement.assert("memory")
  replacement.release()
})
test("a direct turn crosses the full connected HTTP service with zero model requests, one receipt and authenticated per-client access", async (t) => {
  const { post, requests, gate, app } = await serving(t)
  const request = { session: "coding", id: "first", text: "how many qts is 1.5l + 1 gallon?" }
  const r = await post("device", "/v1/jobs", request)
  assert.equal(r.status, 202)
  const { id } = (await r.json()) as { id: string }
  for (let i = 0; i < 20 && app.runtime.active.size; i++) await pause(10)
  const result = (await (await post("device", "/v1/jobs/" + id)).json()) as {
    text: string
    events: unknown[]
  }
  assert.match(result.text, /5\.59/)
  assert.equal(result.events.length, 1)
  assert.equal((await post("owner", "/v1/jobs/" + id)).status, 403)
  assert.equal((await post("observer", "/v1/jobs", request)).status, 403)
  assert.equal((await post("source", "/v1/jobs", request)).status, 403)
  assert.equal(requests.length, 0)
  gate.fences.freeze("ingress", "attache", 1)
  assert.equal((await post("device", "/ready")).status, 503)
  assert.equal((await post("device", "/v1/jobs", { ...request, id: "second" })).status, 410)
})
test("peer proposes and selects over HTTP, then fresh calendar conflict wins before confirmation", async (t) => {
  const { post, clock, block, requests } = await serving(t)
  const now = clock.now(),
    scope = {
      peer: "peer",
      activity: "Coffee",
      zone,
      duration: 30,
      from: now + hour,
      through: now + 3 * hour,
      expires: now + hour,
      fields: ["slots", "duration"],
    }
  const auth = { event: "coffee", scope }
  assert.equal((await post("peer", "/v1/peer/authorize", auth)).status, 403)
  const { correlation } = (await (await post("owner", "/v1/peer/authorize", auth)).json()) as {
    correlation: string
  }
  const free = { correlation, windows: [{ start: scope.from, end: scope.through }], at: now, priceCents: 0 }
  assert.equal((await post("peer", "/v1/peer/availability", free)).status, 200)
  const request = { version: 1, correlation, event: "first", at: now, request: { type: "propose" } }
  const other = (await (
    await post("owner", "/v1/peer/authorize", { ...auth, event: "different-event" })
  ).json()) as { correlation: string }
  assert.notEqual(other.correlation, correlation)
  assert.deepEqual(await (await post("peer", "/v1/peer/invitations", { version: 1 })).json(), {
    version: 1,
    invitations: [],
  })
  assert.equal((await post("observer", "/v1/peer/invitations", { version: 1 })).status, 403)
  assert.equal((await post("peer", "/v1/peer/invitations", { version: 1, peer: "another" })).status, 400)
  assert.equal(
    (await post("peer", "/v1/peers", { ...request, correlation: other.correlation, event: "independent" }))
      .status,
    410,
  )
  assert.equal(requests.length, 0)
  const proposal = (await (await post("peer", "/v1/peers", request)).json()) as { slots: unknown[] }
  assert.equal(proposal.slots.length, 3)
  const choice = proposal.slots[0]
  const selected = await post("peer", "/v1/peers", {
    ...request,
    event: "second",
    request: { type: "select", slot: choice },
  })
  assert.equal(selected.status, 200)
  const decision = { correlation, event: "explicit", choice, withdraw: false }
  assert.equal((await post("peer", "/v1/peer/decision", decision)).status, 403)
  block()
  const result = (await (await post("owner", "/v1/peer/decision", decision)).json()) as { state: string }
  assert.equal(result.state, "conflict")
  assert.doesNotMatch(JSON.stringify(result), /Private|location|title/)
  assert.equal(requests.length, 6)
})
test("post-delivery projection failure retries without replaying an answer", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "attache-projection-")),
    clock = new ManualClock(),
    lab = fixture(dir, { clock, persist: false })
  t.after(() => {
    lab.close()
    rmSync(dir, { force: true, recursive: true })
  })
  const after = lab.app.ports.after
  lab.app.ports.after = () => {
    throw Error("temporarily unavailable")
  }
  const r = await lab.app.receive(lab.world.turn("2+3"))
  assert.equal(r.state, "done")
  assert.equal(lab.store.rows("after-delivery").length, 1)
  lab.app.ports.after = after
  clock.advance(minute)
  await lab.install.poll()
  assert.equal(lab.store.rows("after-delivery").length, 0)
  assert.equal(lab.world.transport.sends, 1)
  assert.equal(lab.world.db.rows("memory").length + lab.store.rows("memory-receipt").length >= 2, true)
})

test("the Home Assistant probe notices renamed mapped entities without enumerating devices", async (t) => {
  const { site, resolve, fetcher, requests } = system(t)
  const response = await probes(site, resolve, async (url, init) => {
    if (url.pathname === "/api/states/light.one")
      return Response.json({ entity_id: "light.other", state: "off", last_updated: new Date().toISOString() })
    return fetcher(url, init)
  })
  assert.deepEqual(response.gaps, ["home"])
  assert.ok(!requests.includes("home.invalid/api/states"))
  assert.throws(() => parseSite({ ...site, rooms: [{ name: "Bedroom", lights: ["scene.dinner"] }] }))
  assert.throws(() =>
    parseSite({ ...site, rooms: [...site.rooms, { name: "Study", lights: ["light.one"] }] }),
  )
  assert.throws(() =>
    parseSite({ ...site, rooms: [{ name: "Bedroom", lights: [], dinner: "media_player.not_a_scene" }] }),
  )
})

test("morning index URLs are confined to approved origins and the configured Plane workspace", () => {
  const site = raw()
  const reports = {
    ...site.reports,
    allowedLinks: ["https://music.invalid", "https://plane.invalid"],
    artistIndex: "https://music.invalid/likes",
    workIndex: "https://plane.invalid/lab/projects/p/views/completed",
  }
  assert.equal(parseSite({ ...site, reports }).reports.workIndex, reports.workIndex)
  for (const changes of [
    { workIndex: "https://plane.invalid/other/all" },
    { workIndex: "https://music.invalid/lab/issues" },
    { artistIndex: "https://music.invalid.other.invalid" },
    { artistIndex: "https://music.invalid/likes?utm_content=me" },
    { workIndex: "https://plane.invalid/lab/../other/list" },
    { artistIndex: "https://music.invalid/likes?%6bey=invalid" },
  ]) {
    assert.throws(() => parseSite({ ...site, reports: { ...reports, ...changes } }))
  }
})

test("the Discord probe checks identity, DM, exact guild, media, history, threads and optional voice without fetching a message", async (t) => {
  const { site, fetcher, resolve } = system(t)
  site.discord.private = ["122"]
  site.discordVoice = { channels: ["322"], address: "Attaché", consent: false }
  let fault = ""
  const requested = new Set<string>()
  const inspect: Fetcher = async (url, init) => {
    if (url.hostname !== "discord.invalid") return fetcher(url, init)
    assert.equal(init.method, "GET")
    requested.add(url.pathname)
    if (fault === "application" && url.pathname === "/oauth2/applications/@me")
      return Response.json({ id: "110" })
    if (fault === "group" && url.pathname === "/channels/111")
      return Response.json({ id: "111", type: 1, recipients: [{ id: "123" }, { id: "999" }] })
    const audio = url.pathname.startsWith("/channels/322")
    if (url.pathname.endsWith("/permissions/member/112")) {
      const required = audio ? [10, 20, 21] : [10, 11, 15, 16, 35, 38]
      const p = required.reduce((v, b) => (b.toString() === fault ? v : v | (1n << BigInt(b))), 0n)
      return Response.json({ permissions: fault === "number" ? Number(p) : p.toString() })
    }
    if (audio) return Response.json({ id: "322", type: fault === "audio" ? 0 : 2, guild_id: "222" })
    if (url.pathname === "/channels/122")
      return Response.json({
        id: "122",
        type: 0,
        guild_id: fault === "guild" ? "224" : "222",
        permission_overwrites: [
          { id: "222", type: 0, deny: fault === "public" ? "0" : "1024", allow: "0" },
          { type: 1, id: "123", allow: "1024", deny: "0" },
          { type: fault === "role" ? 0 : 1, id: fault === "peer" ? "126" : "112", allow: "1024", deny: "0" },
        ],
      })
    return fetcher(url, init)
  }
  assert.deepEqual((await probes(site, resolve, inspect)).gaps, [])
  assert.equal(requested.size, 7)
  assert.ok(![...requested].some((p) => p.includes("messages")))
  for (fault of [
    "group",
    "application",
    "audio",
    "number",
    "guild",
    "public",
    "role",
    "peer",
    "10",
    "11",
    "15",
    "16",
    "35",
    "38",
    "20",
    "21",
  ]) {
    assert.deepEqual((await probes(site, resolve, inspect)).gaps, ["discord"], fault)
  }
})
test("ambiguous channel identities and unsupported private or voice bindings cannot start", () => {
  for (const discord of [
    { free: ["111"] },
    { private: ["999"] },
    { mention: ["122"] },
    { guild: "123" },
    { dm: "112" },
  ]) {
    const site = raw()
    assert.throws(() => parseSite({ ...site, discord: { ...site.discord, ...discord } }))
  }
  for (const channels of [["111"], ["122"], ["415", "415"]])
    assert.throws(() => parseSite({ ...raw(), discordVoice: { channels, consent: false } }))
})

function reviewed(t: TestContext) {
  const s = system(t)
  const transfer = { action: "activate", id: key("reviewed"), permit: key(s.permit) }
  s.store.put("operator", "transfer", transfer)
  s.handover()
  const verify = () => probes(s.site, s.resolve, s.fetcher)
  const advance = (ms: number) => {
    while (ms > 0) {
      const step = Math.min(5000, ms)
      s.clock.advance(step)
      s.gate.renew()
      ms -= step
    }
  }
  return { ...s, transfer, verify, advance }
}

test("only a successful start under the exact same transfer can resume with isolated dependencies", async (t) => {
  const s = reviewed(t)
  const { gate, store, transfer, permit } = s
  const clean = await s.verify()
  assert.ok(clean.ok)
  const first = new ServiceReadiness(gate, clean)
  s.missing()
  const broken = await s.verify()
  assert.throws(() => new ServiceReadiness(gate, broken))
  assert.equal(store.get("service", "verified-boot"), undefined)
  first.opened()
  first.close()
  gate.release()
  assert.throws(() => gate.acquire({ ...permit, until: permit.until + 1 }))
  gate.acquire(permit)
  for (const name of ["clients", "credentials", "discord", "printer", "unknown"])
    assert.throws(() => new ServiceReadiness(gate, { ...broken, gaps: ["memory", name] }))
  assert.throws(() => new ServiceReadiness(gate, { ...broken, site: key("other") }))
  assert.throws(() => new ServiceReadiness(gate, { ...broken, ok: true }))
  const resumed = new ServiceReadiness(gate, broken)
  resumed.opened()
  assert.equal(resumed.status().accepting, true)
  store.put("operator", "transfer", { ...transfer, id: key("different evidence") })
  assert.throws(() => gate.assert("ingress"))
  assert.equal(resumed.status().accepting, false)
  gate.release()
  gate.acquire(permit)
  assert.throws(() => new ServiceReadiness(gate, broken))
  store.put("recovery", "hold", { restored: true })
  assert.throws(() => new ServiceReadiness(gate, clean))
})

test("a registry outage permits an authenticated direct answer, holds memory, then verifies one write after recovery", async (t) => {
  const s = reviewed(t)
  const { gate, site, clock, store, advance, resolve, requests } = s
  const cold = new ServiceReadiness(gate, await s.verify())
  cold.opened()
  cold.close()
  gate.release()
  gate.acquire(s.permit)
  s.missing()
  const ready = new ServiceReadiness(gate, await s.verify())
  const original = s.fetcher
  let writes = 0,
    stored: Record<string, unknown> | undefined
  s.fetcher = async (url, init) => {
    if (url.hostname === "ingest.invalid" && url.pathname === "/v1/ingest/messages") {
      writes++
      assert.ok(new Headers(init.headers).has("Idempotency-Key"))
      stored = JSON.parse(String(init.body)).messages[0]
      return Response.json({
        received: 1,
        rejected: [],
        receipts: [{ kind: "message", id: 1, version: 1, stored_hash: "valid" }],
      })
    }
    if (url.hostname === "memory.invalid" && url.pathname === "/v1/sql")
      return Response.json({
        rows: stored
          ? [
              {
                ...stored,
                id: 1,
                thread_external_id: "alpha",
                ingested_at: new Date(clock.now()).toISOString(),
                version: 1,
              },
            ]
          : [],
      })
    return original(url, init)
  }
  const live = await listening(t, s, ready)
  const { post, app, gateway } = live
  // Exercise real admission and recovery without opening the public Gateway.
  gateway.start = () => {}
  const request = { session: "coding", id: "limited", text: "how many qts is 1.5l + 1 gallon?" }
  assert.equal((await post("device", "/v1/jobs", request)).status, 503)
  await live.start()
  const health = await post("device", "/ready")
  assert.equal(health.status, 503)
  assert.deepEqual(await health.json(), {
    mode: "live",
    ok: false,
    accepting: true,
    degraded: true,
    gaps: ["memory"],
  })
  assert.equal((await post("device", "/health")).status, 200)
  requests.length = 0
  const state = await app.memory.remember({
    id: key("checked-note"),
    channel: "attache.notes",
    kind: "note",
    thread: "alpha",
    actor: "principal",
    observed: clock.now(),
    known: clock.now(),
    version: 1,
    confidence: 1,
    content: "Take the earlier train.",
    visibility: "private",
  })
  assert.equal(state, "pending")
  assert.equal(writes, 0)
  assert.equal(store.rows("memory-receipt").length, 0)
  const response = await post("device", "/v1/jobs", request)
  assert.equal(response.status, 202)
  const { id } = (await response.json()) as { id: string }
  for (let i = 0; i < 40 && app.runtime.active.size; i++) await pause(10)
  const job = (await (await post("device", "/v1/jobs/" + id)).json()) as { text: string; events: unknown[] }
  assert.match(job.text, /5\.59/)
  assert.equal(job.events.length, 1)
  await ready.retry(site, resolve, s.fetcher)
  assert.deepEqual(requests, [])
  advance(15000)
  await Promise.all([ready.retry(site, resolve, s.fetcher), ready.retry(site, resolve, s.fetcher)])
  assert.deepEqual(requests, ["memory.invalid/v1/channels"])
  assert.deepEqual(ready.status().gaps, ["memory"])
  s.missing(false)
  advance(29999)
  await ready.retry(site, resolve, s.fetcher)
  assert.equal(requests.length, 1)
  advance(1)
  await ready.retry(site, resolve, s.fetcher)
  assert.deepEqual(requests, Array(2).fill("memory.invalid/v1/channels"))
  assert.equal((await post("device", "/ready")).status, 200)
  assert.equal(await app.memory.flushDue(1), 1)
  assert.equal(writes, 1)
  assert.equal(store.rows("memory-receipt").length, 1)
  assert.equal((await post("device", "/v1/jobs", request)).status, 202)
  assert.equal(store.rows("run").length, 1)
  gate.fences.freeze("ingress", "attache", 1)
  assert.equal(ready.status().accepting, false)
  assert.equal((await post("device", "/v1/jobs", { ...request, id: "late" })).status, 410)
})

test("held endpoints stop before credentials, beforeDispatch and reservation, and unaffected endpoints stay open", async (t) => {
  const s = reviewed(t)
  const { site, store, gate, advance, resolve, fetcher } = s
  const report = await s.verify()
  const clean = new ServiceReadiness(gate, report)
  clean.opened()
  clean.close()
  store.put("task-cache", "index", { rows: [] })
  const missing = ["home", "models", "directions", "research", "plane", "libraries", "memory"]
  const ready = new ServiceReadiness(gate, { ...report, ok: false, gaps: missing })
  ready.opened()
  assert.equal(store.get("task-cache", "index"), undefined)
  assert.ok(store.get("read-epoch", "events"))
  assert.ok(store.get("read-epoch", "list"))
  const calls: string[] = []
  const request = (name: string) =>
    new Http(
      "https://local.invalid",
      async () => {
        calls.push("resolve")
        return {}
      },
      ready.protect(name, async () => {
        calls.push("network")
        return Response.json({})
      }),
    ).request("check", {
      signal: AbortSignal.timeout(1000),
      method: "POST",
      beforeDispatch: async () => {
        calls.push("preflight")
      },
      eligible: () => {
        calls.push("reserve")
        return true
      },
    })
  for (const name of [
    "home",
    "provider",
    "directions",
    "herenow",
    "brave",
    "plane",
    "books",
    "seerr",
    "memory",
    "ingest",
  ])
    await assert.rejects(request(name))
  assert.deepEqual(calls, [])
  await request("composio")
  assert.deepEqual(calls, ["resolve", "preflight", "reserve", "network"])
  advance(15000)
  await ready.retry(site, resolve, async (url, init) => {
    assert.equal(init.method, "GET")
    if (url.hostname === "plane.invalid") return Response.json({ id: "another-assistant" })
    return fetcher(url, init)
  })
  assert.deepEqual(ready.status().gaps, ["directions", "plane", "research"])
  await request("home")
  await assert.rejects(request("plane"))
  assert.equal(calls.length, 8)
  advance(30000)
  await assert.rejects(
    ready.retry(site, resolve, async (url, init) => {
      gate.fences.freeze("plane", "attache", 1)
      return fetcher(url, init)
    }),
  )
  assert.equal(ready.status().accepting, false)
  await assert.rejects(request("plane"))
  assert.equal(calls.length, 8)
})

test("a host observation batch is atomic, retryable and scoped, and a silent timer appears beside a fresh job", async (t) => {
  const s = reviewed(t)
  const { post, hub, store, clock, app } = await listening(t, s)
  const now = clock.now(),
    path = "/v1/observations"
  const evidence = {
    checked: now,
    online: true,
    start: now - 1000,
    finish: now,
    exit: 0,
    valid: true,
    rows: 2,
    schema: "record.v1",
    canary: true,
    destination: now,
    receipt: "synthetic-target-reference",
  }
  const first = { job: "calendar.primary", evidence: { ...evidence, lastTimer: now - 4 * minute } },
    next = { job: "mail.primary", evidence }
  const batch = { samples: [first, next] }
  const submit = (data: unknown) => post("observer", path, data)
  assert.equal((await post("device", path, batch)).status, 403)
  assert.equal((await submit({ samples: [first, first] })).status, 400)
  assert.equal((await submit({ samples: [first, { job: "desktop.pull", evidence }] })).status, 403)
  assert.equal(hub.monitor.snapshot().at, 0)
  assert.equal(store.get("probe", first.job), undefined)
  assert.equal(store.get("sample", first.job), undefined)
  const expected = { samples: batch.samples.map(({ job }) => ({ job, state: "healthy" })) }
  assert.deepEqual(await (await submit(batch)).json(), expected)
  assert.deepEqual(await (await submit(batch)).json(), expected)
  assert.equal(hub.monitor.snapshot().fresh, 2)
  assert.equal(JSON.stringify(store.rows("sample")).includes(evidence.receipt), false)
  clock.advance(1000)
  const changed = { ...first, evidence: { ...first.evidence, checked: clock.now(), http: 401 } }
  assert.equal(
    (await submit({ samples: [changed, { ...next, evidence: { ...evidence, rows: 0 } }] })).status,
    409,
  )
  assert.equal(hub.monitor.snapshot().at, now)
  assert.deepEqual(hub.monitor.cases(), [])
  assert.equal((await submit({ ...next, evidence: { ...evidence, checked: now - 1 } })).status, 409)
  assert.equal((await submit({ ...next, evidence: { ...evidence, checked: clock.now() + 1 } })).status, 410)
  s.advance(minute)
  assert.deepEqual(
    await (await submit({ ...next, evidence: { ...evidence, checked: clock.now() } })).json(),
    expected.samples[1],
  )
  const snapshot = hub.monitor.snapshot()
  assert.equal(snapshot.at, clock.now())
  assert.equal(snapshot.fresh, 1)
  assert.deepEqual(snapshot.exceptions, [{ name: "calendar.primary stale", since: now + minute }])
  const progress = async (job: string) => {
    const r = await post("device", "/v1/jobs", { session: "status", id: token(), text: "/progress " + job })
    assert.equal(r.status, 202)
    const { id } = (await r.json()) as { id: string }
    for (let i = 0; i < 30 && app.runtime.active.size; i++) await pause(5)
    return ((await (await post("device", "/v1/jobs/" + id)).json()) as { text: string }).text
  }
  assert.match(await progress(first.job), /check has expired.*Checked 1 min ago/)
  assert.match(await progress(next.job), /Verified at the destination.*Checked just now/)
  s.advance(1000)
  await submit({ ...next, evidence: { ...evidence, checked: clock.now(), http: 401 } })
  const warning = await progress(next.job)
  assert.match(warning, /Credential rejected.*Last verified result 1 min ago/)
  assert.doesNotMatch(warning, /synthetic-target|receipt|composio/)
  assert.equal(s.requests.length, 0)
})

test("a source wake waits for a verified observation at or after the triggering event", async (t) => {
  const s = reviewed(t)
  const { app, clock, post, store } = await listening(t, s)
  const { wakes } = app
  const source = "collector",
    subject = "calendar.assistant",
    kind = "refresh"
  wakes.install({
    id: "check-once",
    source,
    kind,
    subject,
    action: "source.inspect",
    destination: "internal",
    version: 1,
    expires: clock.now() + hour,
    filter: {},
    once: true,
    attempts: 4,
    zone,
    catchUp: "once",
    debounceMs: 0,
  })
  const observe = async (http: number) => {
    const checked = clock.now()
    const read = await post("observer", "/v1/observations", {
      job: subject,
      evidence: {
        checked,
        start: checked - 10,
        finish: checked,
        exit: 0,
        valid: true,
        rows: 2,
        schema: "record.v1",
        canary: true,
        online: true,
        destination: checked,
        receipt: "calendar-check",
        http,
      },
    })
    assert.equal(read.status, 200)
  }
  await observe(200)
  s.advance(1000)
  assert.equal(
    wakes.ingest({ id: "fresh", source, kind, subject, revision: 1, at: clock.now(), fields: {} }),
    1,
  )
  await wakes.poll()
  assert.equal(store.rows("trigger", { status: "pending" }).length, 1)
  s.advance(minute)
  await observe(401)
  await wakes.poll()
  assert.equal(store.rows("trigger", { status: "pending" }).length, 1)
  s.advance(2 * minute)
  await observe(200)
  await wakes.poll()
  assert.equal(store.rows("trigger", { status: "verified" }).length, 1)
  assert.equal(store.rows("rule", { status: "disabled" }).length, 1)
})

test("model probes detect a rolled back proxy after a verified boot and hold only its dependency until a newer release returns", async (t) => {
  const s = reviewed(t)
  let version = "80.10"
  const transport: Fetcher = async (url, init) => {
    if (url.hostname !== "provider.invalid") return s.fetcher(url, init)
    assert.equal(url.pathname, "/models")
    assert.equal(init.method, "GET")
    return Response.json({
      data: ["astra", "luna", "sol"].map((f) => ({ id: "gpt-" + (f === "sol" ? version : "81") + "-" + f })),
    })
  }
  const check = () => probes(s.site, s.resolve, transport, s.store)
  const start = new ServiceReadiness(s.gate, await check())
  start.opened()
  start.close()
  assert.equal(s.store.get("codex-release", "sol"), "gpt-80.10-sol")
  version = "80.9"
  const next = await check()
  assert.deepEqual(next.gaps, ["models"])
  const readiness = new ServiceReadiness(s.gate, next)
  readiness.opened()
  assert.throws(() => readiness.protect("provider", transport).assertReady!())
  readiness.protect("home", transport).assertReady!()
  version = "81.1"
  s.advance(15001)
  await readiness.retry(s.site, s.resolve, transport)
  readiness.protect("provider", transport).assertReady!()
  assert.equal(s.store.get("codex-release", "sol"), "gpt-81.1-sol")
})

test("connected chat through the jobs API reports the requested release, survives a rolling upgrade and withholds a conflicting reply", async (t) => {
  const s = system(t)
  s.handover()
  const next = s.fetcher
  const sent: string[] = []
  let inventory = 0,
    version = "71.9",
    response: "echo" | "omit" | "switch" = "echo"
  s.fetcher = async (url, opts) => {
    if (url.hostname !== "provider.invalid") return next(url, opts)
    if (url.pathname === "/models") {
      inventory++
      return Response.json({
        data: [
          { id: "gpt-71.1-sol" },
          { id: "gpt-" + version + "-sol" },
          { id: "gpt-73-astra" },
          { id: "gpt-71-luna" },
        ],
      })
    }
    assert.equal(url.pathname, "/chat/completions")
    const body = JSON.parse(String(opts.body))
    assert.equal(body.stream, true)
    assert.doesNotMatch(JSON.stringify(body.messages), /\/models|\/model last|\/model sol|gpt-71\.9-sol/)
    sent.push(body.model)
    const data = {
      model: response === "omit" ? undefined : response === "switch" ? "gpt-71.1-sol" : body.model,
      choices: [{ index: 0, finish_reason: "stop", delta: { content: "The brightest lantern wins." } }],
    }
    return new Response("data: " + JSON.stringify(data) + "\n\ndata: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    })
  }
  const { post, app } = await listening(t, s)
  let id = 0
  const say = async (text: string, session = "a") => {
    const ack = await post("device", "/v1/jobs", { id: "device-" + ++id, session, text })
    assert.equal(ack.status, 202)
    const job = ((await ack.json()) as { id: string }).id
    for (let n = 0; n < 80 && app.runtime.active.size; n++) await pause(5)
    const result = (await (await post("device", "/v1/jobs/" + job)).json()) as { text: string; state: string }
    return result
  }
  assert.match((await say("/model sol")).text, /71\.9-sol/)
  assert.match((await say("Suggest a name for a lantern contest")).text, /brightest lantern/)
  assert.equal(inventory, 1)
  assert.deepEqual(sent, ["gpt-71.9-sol"])
  version = "71.10"
  assert.match((await say("/models")).text, /71\.10-sol/)
  assert.match((await say("/model last")).text, /71\.9-sol.*provider reported/)
  assert.doesNotMatch((await say("/model last", "b")).text, /gpt-/)
  response = "omit"
  assert.match((await say("Suggest another slogan for that lantern contest")).text, /brightest lantern/)
  assert.match((await say("/model last")).text, /71\.10-sol.*upstream unreported/)
  assert.equal(inventory, 2)
  response = "switch"
  const held = await say("Try an even shorter phrase")
  assert.equal(held.state, "failed")
  assert.match(held.text, /Codex release/)
  assert.doesNotMatch(held.text, /brightest lantern/)
  assert.match((await say("How many qts is 1.5l + 1 gallon?")).text, /5\.59/)
  assert.deepEqual(sent, ["gpt-71.9-sol", "gpt-71.10-sol", "gpt-71.10-sol"])
  await say("/reset")
  assert.doesNotMatch((await say("/model last")).text, /gpt-/)
  assert.equal(inventory, 2)
})
test("audio can use the current proxy defaults or stable aliases, including a distinct route for attachments", () => {
  const site = raw()
  assert.equal(parseSite(site).provider.attachmentTranscription, undefined)
  const configured = {
    ...site.provider,
    realtime: "voice-live",
    transcription: "voice-caption",
    attachmentTranscription: "voice-file",
  }
  assert.deepEqual(parseSite({ ...site, provider: configured }).provider, configured)
  for (const field of ["realtime", "transcription", "attachmentTranscription"]) {
    for (const model of ["voice-2020-12-31", "gpt-90.8-sol", "voice_v2"])
      assert.throws(() => parseSite({ ...site, provider: { ...configured, [field]: model } }))
  }
})
