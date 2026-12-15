import test from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import { ManualClock, minute, token } from "../src/core/util.ts"
import { Store } from "../src/core/store.ts"
import { observer, checkObserverCredentials, alertRoute } from "../src/ops/observer.ts"
import { Sentinel } from "../src/ops/sentinel.ts"
import { bind, capture, importBindings } from "../src/ops/bindings.ts"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"

async function listen(server: Server) {
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  return "http://127.0.0.1:" + (server.address() as AddressInfo).port
}
test("isolated observer rejects personal fields, spoofed signal type, stale replay and status access", async (t) => {
  const clock = new ManualClock(),
    db = new Store(":memory:", clock),
    sentinel = new Sentinel(db)
  const values = new Map<string, string>()
  const secrets = async (k: string) => {
    if (!values.has(k)) values.set(k, token())
    return values.get(k)!
  }
  await checkObserverCredentials(secrets)
  const duplicate = token()
  await assert.rejects(checkObserverCredentials(async () => duplicate))
  const server = observer(sentinel, secrets)
  const root = await listen(server)
  t.after(() => {
    server.close()
    db.close()
  })
  const request = async (k: string, body?: object) =>
    fetch(root + (body ? "/heartbeat" : "/status"), {
      method: body ? "POST" : "GET",
      body: body && JSON.stringify(body),
      headers: { authorization: "Bearer " + (await secrets(k)) },
    })
  const b = { kind: "host", at: clock.now(), ok: true }
  assert.equal((await request("alarm", b)).status, 403)
  assert.equal((await request("host", { ...b, notes: "disallowed" })).status, 400)
  assert.deepEqual(await (await request("host", b)).json(), { accepted: true })
  assert.deepEqual(await (await request("host", b)).json(), { accepted: false })
  assert.equal((await request("host")).status, 403)
  clock.advance(4 * minute)
  assert.equal((await request("host", b)).status, 403)
  const report = (await (await request("status")).json()) as { faults: string[] }
  assert.ok(report.faults.includes("host") && report.faults.includes("alarm"))
  assert.equal(db.rows("liveness").length, 1)
})
test("urgent receipt must refer to the exact incident and confirm delivery", async (t) => {
  const clock = new ManualClock(),
    db = new Store(":memory:", clock),
    sentinel = new Sentinel(db)
  const received: string[] = []
  const remote = createServer((req, res) => {
    received.push(String(req.headers["idempotency-key"]))
    res.end(JSON.stringify({ id: received.length < 2 ? "other" : received[0], delivered: true }))
  })
  const root = await listen(remote)
  t.after(() => {
    remote.close()
    db.close()
  })
  const pager = alertRoute(root, async () => token())
  clock.advance(31 * minute)
  for (let i = 0; i < 3; i++) await sentinel.deliver(undefined, pager)
  assert.equal(received.length, 2)
  assert.equal(received[0], received[1])
})
test("the captured home channel cannot be guessed as a private DM, IDs are mapped by state name", () => {
  const owner = "100000000000000001",
    home = "100000000000000002"
  const snap = {
    discord: {
      owner_user_id: [owner],
      allowed_user_ids: [owner],
      free_response_channels: [home],
      home_channel_id: [home],
    },
    autoThread: true,
    assistant: "agent",
    workspace: "team",
    project: "proj",
    identifier: "X",
    notFound: 404,
    states: ["Done", "In Progress", "Backlog", "Failed", "Cancelled", "Needs owner", "Waiting"].map(
      (name, i) => ({ name, id: String(i) }),
    ),
  }
  const more = {
    principal: "human",
    web: "https://fixture.invalid",
    dm: "100000000000000003",
    guild: "100000000000000004",
    bot: "100000000000000005",
    mention: [],
    private: [],
  }
  const channel = { id: home, guild: more.guild, kind: 0 }
  const observation = { bot: more.bot, applicationMatchesBot: true, channels: [channel] }
  const imported = importBindings(snap, observation)
  assert.equal(imported.discord.guild, more.guild)
  assert.equal(imported.discord.bot, more.bot)
  assert.equal("dm" in imported.discord, false)
  assert.equal("private" in imported.discord, false)
  assert.equal(importBindings(snap).discord.bot, undefined)
  for (const fields of [
    { bot: owner },
    { applicationMatchesBot: false },
    { channels: [] },
    { extra: true },
    { channels: [{ ...channel, id: more.dm }] },
    { channels: [{ ...channel, kind: 1 }] },
    { channels: [{ ...channel, recipients: [] }] },
    { channels: [channel, channel] },
  ]) {
    assert.throws(() => importBindings(snap, { ...observation, ...fields }))
  }
  const second = { ...snap, discord: { ...snap.discord, free_response_channels: [home, more.dm] } }
  assert.throws(() =>
    importBindings(second, {
      ...observation,
      channels: [channel, { ...channel, id: more.dm, guild: "200000000000000012" }],
    }),
  )
  assert.throws(() => importBindings(second, { ...observation, channels: [channel, channel] }))
  assert.equal(bind(snap, more).plane.states.done, "0")
  assert.throws(() => bind(snap, { ...more, dm: home }))
  assert.throws(() => bind(snap, { ...more, principal: "agent" }))
  assert.equal(capture.safeParse({ ...snap, extra: true }).success, false)
})
