import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fixture } from "../src/fixture/app.ts"
import { ManualClock, iso, token } from "../src/core/util.ts"
import { Http, type Fetcher } from "../src/adapters/http.ts"
import {
  Discord,
  DiscordRest,
  attachmentBudget,
  attachmentLimit,
  type DiscordMessage,
} from "../src/surfaces/discord.ts"
import {
  ShadowGateway,
  ShadowLedger,
  gatewayDenial,
  guardedDiscordFetch,
  shadowDenial,
  shadowIntents,
} from "../src/surfaces/discord-shadow.ts"

const api = "https://discord.com/api/v10/"
const u = (path: string) => new URL(path, api)

test("shadow policy refuses every Discord write except replies and typing in allowlisted channels", () => {
  const policy = { liveReply: ["500"] }
  for (const [method, path] of [
    ["PUT", "applications/12/commands"],
    ["POST", "applications/12/commands"],
    ["PATCH", "applications/12/commands/9"],
    ["DELETE", "applications/12/commands/9"],
    ["PUT", "applications/12/guilds/21/commands"],
    ["POST", "channels/400/messages"],
    ["POST", "channels/400/typing"],
    ["PATCH", "channels/500/messages/1"],
    ["DELETE", "channels/500/messages/1"],
    ["PUT", "channels/500/messages/1/reactions/%F0%9F%91%80/@me"],
    ["POST", "channels/500/messages/1/threads"],
    ["PATCH", "channels/500"],
    ["POST", "interactions/1/tok/callback"],
    ["POST", "webhooks/12/tok"],
    ["PATCH", "users/@me"],
    ["POST", "users/@me/channels"],
  ])
    assert.ok(shadowDenial(method, u(path), policy), method + " " + path)
  assert.equal(shadowDenial("POST", u("channels/500/messages"), policy), undefined)
  assert.equal(shadowDenial("POST", u("channels/500/typing"), policy), undefined)
  assert.equal(shadowDenial("GET", u("channels/400/messages?limit=5"), policy), undefined)
  assert.equal(shadowDenial("GET", u("applications/12/commands"), policy), undefined)
  assert.equal(shadowDenial("GET", new URL("https://evil.example/api/v10/users/@me"), policy), "host")
  // The default allowlist is empty: nothing may be sent anywhere.
  assert.equal(shadowDenial("POST", u("channels/500/messages"), { liveReply: [] }), "send-not-allowlisted")
})

test("the guarded fetcher blocks the bulk command PUT before the network and strips mentions from live replies", async () => {
  const seen: { method: string; path: string; body?: string }[] = []
  const inner: Fetcher = async (url, init) => {
    seen.push({ method: init.method ?? "GET", path: url.pathname, body: init.body as string })
    if (url.pathname.endsWith("/commands")) return Response.json([])
    return Response.json({
      id: "900",
      channel_id: "500",
      author: { id: "12", bot: true },
      content: "ok",
      timestamp: iso(Date.now()),
    })
  }
  const denied: string[] = []
  const http = new Http(
    "https://discord.com/api/v10",
    undefined,
    guardedDiscordFetch(inner, { liveReply: ["500"] }, (d) => denied.push(d.reason)),
  )
  const root = mkdtempSync(join(tmpdir(), "attache-shadow-"))
  const lab = fixture(root, { clock: new ManualClock(), persist: false, auto: true })
  try {
    const rest = new DiscordRest(
      http,
      lab.store,
      { owner: "11", bot: "12", dm: "20", guild: "21", free: ["500"], mention: [] },
      lab.install.vault,
    )
    await assert.rejects(rest.register(AbortSignal.timeout(1000)), /refused PUT application-commands/)
    // The GET snapshot is a read; the PUT never left the process.
    assert.deepEqual(
      seen.map((x) => x.method),
      ["GET"],
    )
    assert.deepEqual(denied, ["application-commands"])
    await assert.rejects(
      http.request("channels/400/messages", {
        method: "POST",
        body: { content: "hi" },
        signal: AbortSignal.timeout(1000),
      }),
      /refused/,
    )
    await http.request("channels/500/messages", {
      method: "POST",
      body: { content: "<@11> hi", allowed_mentions: { parse: ["users"] } },
      signal: AbortSignal.timeout(1000),
    })
    assert.deepEqual(JSON.parse(seen.at(-1)!.body!).allowed_mentions, { parse: [] })
    await assert.rejects(
      http.request("channels/500/messages", {
        method: "POST",
        body: { content: "x", components: [{ type: 1 }] },
        signal: AbortSignal.timeout(1000),
      }),
      /auth/,
    )
    assert.deepEqual(denied, ["application-commands", "send-not-allowlisted"])
  } finally {
    lab.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test("a passive gateway session only heartbeats, identifies without presence and resumes", async () => {
  assert.equal(gatewayDenial(1, 5), undefined)
  assert.equal(gatewayDenial(6, { token: "t", session_id: "s", seq: 1 }), undefined)
  assert.equal(gatewayDenial(2, { token: "t", intents: shadowIntents, properties: {} }), undefined)
  assert.equal(
    gatewayDenial(2, { token: "t", intents: shadowIntents, presence: { status: "online" } }),
    "presence",
  )
  assert.equal(gatewayDenial(2, { token: "t", intents: shadowIntents | 256 }), "intents")
  for (const op of [3, 4, 8, 14, 31]) assert.equal(gatewayDenial(op, {}), "opcode-" + op)
  const sent: { op: number; d: unknown }[] = []
  const denied: number[] = []
  const fake = Object.assign(new (await import("node:events")).EventEmitter(), {
    readyState: 1,
    send: (raw: string) => sent.push(JSON.parse(raw)),
    terminate() {},
    close() {},
  })
  const events: string[] = []
  const gw = new ShadowGateway(
    async () => "token-value",
    (t) => void events.push(t),
    () => fake as never,
  )
  gw.onDeny = (d) => denied.push(d.op)
  gw.start()
  await gw.packet({ op: 10, d: { heartbeat_interval: 60_000 } })
  assert.equal(sent[0].op, 2)
  assert.ok(!("presence" in (sent[0].d as object)))
  assert.equal(gw.send(3, { status: "invisible" }), false)
  assert.equal(gw.send(4, { guild_id: "21" }), false)
  assert.deepEqual(denied, [3, 4])
  await gw.packet({
    op: 0,
    t: "READY",
    s: 1,
    d: { session_id: "s1", resume_gateway_url: "wss://x.discord.gg" },
  })
  await gw.packet({ op: 0, t: "MESSAGE_CREATE", s: 2, d: {} })
  assert.deepEqual(events, ["READY", "MESSAGE_CREATE"])
  await gw.packet({ op: 10, d: { heartbeat_interval: 60_000 } })
  assert.equal(sent.at(-1)!.op, 6)
  gw.stop()
})

test("the ledger shadows what Hermes answers and pairs its reply by reference, auto-thread and channel", () => {
  const ledger = new ShadowLedger({ owner: "11", free: ["30"], liveReply: [] })
  ledger.ready({ user: { id: "12" } })
  ledger.guild({ threads: [{ id: "40", parent_id: "31", owner_id: "12" }] })
  const at = Date.parse("2026-12-14T15:00:00Z")
  const msg = (
    id: string,
    channel: string,
    content: string,
    extra: Partial<DiscordMessage> & { mentions?: { id: string }[] } = {},
  ) => ({
    id,
    channel_id: channel,
    guild_id: "21",
    author: { id: "11" },
    content,
    timestamp: new Date(at + Number(id)).toISOString(),
    ...extra,
  })
  assert.equal(ledger.owner({ ...msg("1", "20", "dm"), guild_id: undefined })?.kind, "dm")
  assert.equal(ledger.owner(msg("2", "30", "free channel"))?.kind, "free")
  assert.equal(ledger.owner(msg("3", "40", "bot thread"))?.kind, "thread")
  assert.equal(ledger.owner(msg("4", "31", "<@12> look", { mentions: [{ id: "12" }] }))?.text, "look")
  assert.equal(ledger.owner(msg("5", "31", "chatting with friends")), undefined)
  assert.equal(ledger.owner({ ...msg("6", "20", "a bot"), author: { id: "11", bot: true } }), undefined)
  assert.equal(ledger.owner({ ...msg("7", "20", "other"), author: { id: "99" } }), undefined)
  const bot = (id: string, channel: string, extra: Partial<DiscordMessage> = {}) => ({
    ...msg(id, channel, "reply"),
    author: { id: "12", bot: true },
    ...extra,
  })
  assert.deepEqual(
    [
      ledger.reply(bot("10", "30", { message_reference: { message_id: "2" } })),
      // Hermes starts a thread from the mention; the thread shares its ID.
      ledger.reply(bot("11", "4")),
      ledger.reply(bot("12", "40")),
      ledger.reply({ ...bot("13", "20"), guild_id: undefined }),
      ledger.reply(bot("14", "99")),
    ].map((r) => [r?.inbound, r?.match]),
    [
      ["2", "reference"],
      ["4", "thread"],
      ["3", "scope"],
      ["1", "scope"],
      [undefined, "unmatched"],
    ],
  )
  // Our own live replies are never mistaken for Hermes.
  assert.equal(ledger.reply(bot("15", "30"), new Set(["15"])), undefined)
  // Owner messages are never treated as replies.
  assert.equal(ledger.reply(msg("16", "30", "x")), undefined)
})

function receiver(t: TestContext, typing: boolean) {
  const root = mkdtempSync(join(tmpdir(), "attache-shadow-rx-")),
    clock = new ManualClock()
  const lab = fixture(root, { clock, auto: true, persist: false })
  t.after(() => {
    lab.close()
    rmSync(root, { recursive: true, force: true })
  })
  const calls: { method: string; path: string }[] = []
  const http = new Http("https://discord.invalid/api/v10", undefined, async (url, init) => {
    calls.push({ method: init.method ?? "GET", path: url.pathname })
    if (url.pathname.endsWith("/typing")) return new Response(null, { status: 204 })
    if (init.method === "POST") {
      const m = JSON.parse(String(init.body))
      return Response.json({
        id: "311",
        content: m.content,
        author: { id: "12", bot: true },
        timestamp: iso(clock.now()),
        channel_id: "20",
        nonce: m.nonce,
        attachments: [],
      })
    }
    return Response.json([])
  })
  const config = { owner: "11", bot: "12", dm: "20", guild: "21", free: [], mention: [], typing }
  const rest = new DiscordRest(http, lab.store, config, lab.install.vault, async (f) =>
    Buffer.from(f.filename),
  )
  const driver = new Discord(lab.app, rest)
  const send = (id: string, text: string): DiscordMessage => ({
    id,
    channel_id: "20",
    content: text,
    timestamp: iso(clock.now()),
    author: { id: "11" },
    attachments: [],
  })
  return { lab, calls, driver, send }
}

test("a message carrying a credential is answered with the value withheld instead of silently dropped", async (t) => {
  const { lab, driver, send } = receiver(t, false)
  const secret = "sk-proj-" + token() + token()
  const run = await driver.receive(send("1", "what's this key for? " + secret))
  assert.ok(run, "the message reached a turn")
  assert.match(run.text, /withheld/)
  assert.ok(!run.text.includes(secret))
  assert.ok(!JSON.stringify(lab.store.db.prepare("SELECT data FROM checkpoint").all()).includes(secret))
  // A malformed credential command still never becomes an ordinary turn.
  assert.equal(await driver.receive(send("2", "the command was /key put NAME " + secret)), undefined)
})

test("typing is renewed only when configured, and never delays the turn", async (t) => {
  const quiet = receiver(t, false)
  await quiet.driver.receive(quiet.send("1", "2+2"))
  assert.equal(quiet.calls.filter((c) => c.path.endsWith("/typing")).length, 0)
  const loud = receiver(t, true)
  const run = await loud.driver.receive(loud.send("1", "2+2"))
  assert.equal(run?.state, "done")
  assert.deepEqual(
    loud.calls.filter((c) => c.path.endsWith("/typing")).map((c) => [c.method, c.path]),
    [["POST", "/api/v10/channels/20/typing"]],
  )
})

test("attachments up to Discord's ceiling are accepted with a fetch budget that scales with size", () => {
  assert.equal(attachmentLimit, 500 * 1024 * 1024)
  assert.equal(attachmentBudget(0), 6000)
  assert.ok(attachmentBudget(200 * 1024 * 1024) > 50_000)
  assert.equal(attachmentBudget(10 * attachmentLimit), 600_000)
})
