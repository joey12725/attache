import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { connect } from "../src/connected.ts"
import { exampleSite } from "../src/fixture/site.ts"
import { parseSite } from "../src/ops/site.ts"
import { Gate } from "../src/ops/gate.ts"
import { requiredEvidence, routes } from "../src/ops/bindings.ts"
import { Store } from "../src/core/store.ts"
import { ManualClock, hour, iso, key, minute, sha, token } from "../src/core/util.ts"
import type { Fetcher } from "../src/adapters/http.ts"
import type { DiscordMessage } from "../src/surfaces/discord.ts"

// Exercise the production wiring over disposable protocol endpoints. No socket
// connects to Discord and no test traffic leaves the injected fetcher.
async function conversation(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "attache-dm-")),
    clock = new ManualClock()
  const base = exampleSite()
  base.settings.bindings.beeper = "https://chats.invalid"
  const site = parseSite({
    ...base,
    secrets: { files: { ...base.secrets.files, beeper: "/unbound/beeper" } },
    beeper: { one: ["chat-1"] },
    recipients: [
      {
        label: "Riley Lake",
        person: "one",
        account: "network",
        chat: "chat-1",
        peer: "recipient",
        self: "owner",
      },
    ],
  })
  const permit = {
    site: key(site),
    until: clock.now() + hour,
    epochs: Object.fromEntries(routes.map((r) => [r, 1])),
    evidence: Object.fromEntries(requiredEvidence.map((n) => [n, sha("simulation-" + n)])),
  }
  const api = {
    status: "PENDING",
    lost: false,
    missing: false,
    dispatched: [] as string[],
    posts: [] as DiscordMessage[],
    issues: [] as Record<string, unknown>[],
    comments: [] as Record<string, unknown>[],
    unexpected: [] as string[],
    lookups: 0,
    login: undefined as ((ref: string) => Promise<void>) | undefined,
  }
  const dm = "/channels/111/messages",
    chat = "/v1/chats/chat-1",
    items = "/api/v1/workspaces/lab/projects/p/work-items/"
  const fetcher: Fetcher = async (url, options) => {
    const { hostname, path } = { hostname: url.hostname, path: url.pathname }
    const body = () => JSON.parse(String(options.body))
    if (hostname === "discord.invalid") {
      if (path === dm && options.method === "POST") {
        const r = body()
        assert.deepEqual(r.allowed_mentions, { parse: [], replied_user: false })
        assert.equal(r.enforce_nonce, true)
        assert.ok(!api.posts.find((p) => p.nonce === r.nonce))
        const row: DiscordMessage = {
          id: String(800 + api.posts.length),
          channel_id: "111",
          nonce: r.nonce,
          author: { id: "112", bot: true },
          timestamp: iso(clock.now()),
          content: r.content,
          attachments: [],
        }
        api.posts.push(row)
        if (api.lost) {
          api.lost = false
          throw Error("lost acknowledgment")
        }
        return Response.json(row)
      }
      if (path === dm) return Response.json(api.posts)
      const previous = api.posts.find((p) => path === dm + "/" + p.id)
      if (previous) return api.missing ? new Response(null, { status: 404 }) : Response.json(previous)
    }
    if (hostname === "chats.invalid") {
      if (path === chat)
        return Response.json({
          id: "chat-1",
          type: "single",
          accountID: "network",
          participants: {
            total: 2,
            hasMore: false,
            items: [{ id: "owner", isSelf: true }, { id: "recipient" }],
          },
        })
      if (path === chat + "/messages" && options.method === "POST") {
        api.dispatched.push(body().text)
        return Response.json({ chatID: "chat-1", pendingMessageID: "pending" })
      }
      if (path === chat + "/messages/pending") {
        api.lookups++
        return Response.json({
          id: "external",
          chatID: "chat-1",
          accountID: "network",
          senderID: "owner",
          isSender: true,
          timestamp: iso(clock.now()),
          text: api.dispatched[0],
          type: "TEXT",
          sendStatus: { status: api.status },
        })
      }
    }
    if (hostname === "plane.invalid") {
      if (path === "/api/v1/users/me/") return Response.json({ id: "agent" })
      if (path === items && options.method === "GET")
        return Response.json(api.issues.filter((x) => x.external_id === url.searchParams.get("external_id")))
      if (path === items && options.method === "POST") {
        const row = { id: "one", sequence_id: 1, project: "p", ...body() }
        api.issues.push(row)
        return Response.json(row)
      }
      if (path === items + "one/" && options.method === "PATCH")
        return Response.json(Object.assign(api.issues[0], body()))
      if (path === items + "one/comments/") {
        if (options.method === "POST") api.comments.push(body())
        return Response.json(api.comments)
      }
    }
    api.unexpected.push(hostname + path)
    throw Error("No network fallback")
  }
  const resolve = async (ref: string) => {
    await api.login?.(ref)
    return token()
  }
  async function boot(first: boolean) {
    const store = new Store(join(root, "state.sqlite"), clock)
    const gate = new Gate(store, site)
    if (first)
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
    const live = await connect({ site, store, gate, fetcher, root, resolve })
    return { store, gate, live, runtime: live.app.runtime, gateway: live.gateway }
  }
  let service = await boot(true)
  async function shut() {
    service.live.stop()
    await service.runtime.drain()
    service.gate.release()
    service.store.close()
  }
  t.after(async () => {
    try {
      await shut()
      assert.deepEqual(api.unexpected, [])
    } finally {
      rmSync(root, { force: true, recursive: true })
    }
  })
  const restart = async () => {
    await shut()
    service = await boot(false)
    return service.runtime.tick(true)
  }
  const event = (id: string, content: string, reply?: string): DiscordMessage => ({
    id,
    content,
    author: { id: "123" },
    channel_id: "111",
    timestamp: iso(clock.now()),
    message_reference: reply ? { channel_id: "111", message_id: reply } : undefined,
  })
  const ingest = (m: DiscordMessage) => service.gateway.ingest(m)
  const advance = (delay: number) => {
    clock.advance(delay)
    service.gate.acquire(permit)
  }
  return { api, advance, event, ingest, clock, restart, current: () => service }
}
test("a Discord draft and its explicit reply survive a private message receipt delay, a lost final acknowledgment and two restarts", async (t) => {
  const { api, event, ingest, advance, current, restart } = await conversation(t)
  const draft = event("101", "Draft a text to Riley Lake: I can bring the folding table.")
  await ingest({ ...draft, author: { id: "999" } })
  await ingest({ ...draft, webhook_id: "124" })
  assert.equal(api.posts.length, 0)
  await ingest(draft)
  assert.equal(api.posts[0].content, "I can bring the folding table.")
  assert.equal(api.dispatched.length, 0)
  const owner = event("102", "Send it.", api.posts[0].id)
  const request = await ingest(owner)
  assert.equal(request?.state, "waiting")
  assert.deepEqual(api.dispatched, [api.posts[0].content])
  await current().runtime.plane.flush(request!.id)
  assert.equal(api.issues.length, 1)
  assert.equal(api.issues[0].state, "c")
  assert.doesNotMatch(JSON.stringify(api.issues), /folding table|Riley Lake|chat-1/)
  await ingest(event("103", "7 + 5"))
  api.status = "SUCCESS"
  api.lost = true
  advance(5_000)
  await restart()
  assert.equal(current().runtime.inbox.get(request!.id)?.state, "delivering")
  assert.equal(api.issues[0].state, "c")
  await restart()
  const done = current().runtime.inbox.get(request!.id)
  assert.equal(done?.state, "done")
  assert.ok(done?.proof)
  assert.deepEqual(done?.outcome?.evidence, ["external"])
  assert.equal(api.issues[0].state, "e")
  assert.equal(api.comments.length, 1)
  assert.doesNotMatch(JSON.stringify([...api.issues, ...api.comments]), /folding table|Riley Lake|chat-1/)
  await ingest(owner)
  advance(minute)
  await current().runtime.tick()
  assert.equal(api.dispatched.length, 1)
  assert.equal(api.lookups, 2)
  assert.equal(api.posts.filter((x) => x.content.includes("Sent to Riley Lake")).length, 1)
  assert.equal(
    api.posts.every((x) => x.channel_id === "111"),
    true,
  )
  assert.equal(api.issues.length, 1)
  assert.equal(current().store.rows("effect", { status: "verified" }).length, 1)
})
test("an edited or missing visible Discord draft cannot be sent using a pronoun", async (t) => {
  for (const reason of ["edited", "missing"]) {
    const { api, event, ingest } = await conversation(t)
    await ingest(event("123", "Draft a text to Riley Lake: I am coming."))
    const row = api.posts[0]
    if (reason === "edited") row.content = "I am not coming."
    else api.missing = true
    await ingest(event("124", "send it", row.id))
    assert.equal(api.dispatched.length, 0)
    assert.ok(api.posts.at(-1)?.content.includes("Nothing sent."))
  }
})
test("a corrected answer cannot slip through Discord while login is pending", async (t) => {
  const { api, clock, event, ingest, current } = await conversation(t)
  const waiting = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>()
  api.login = async (ref) => {
    if (ref === "discord") {
      api.login = undefined
      waiting.resolve()
      await resume.promise
    }
  }
  const input = event("51", "4 + 6")
  const first = ingest(input)
  await waiting.promise
  try {
    const final = await ingest({ ...input, content: "4 + 8", edited_timestamp: iso(clock.now() + 1000) })
    assert.equal(final?.state, "done")
  } finally {
    resume.resolve()
  }
  await first
  assert.equal(api.posts.length, 1)
  assert.match(api.posts[0].content, /12/)
  assert.equal(current().store.rows("outbox", { status: "stale" }).length, 1)
  assert.equal(current().store.rows("discord-sending").length, 1)
})
test("a lapsed route before dispatch leaves no ambiguous send and a verified writer can recover the same delivery", async (t) => {
  const { api, clock, advance, event, ingest, current } = await conversation(t)
  api.login = async (ref) => {
    if (ref === "discord") {
      api.login = undefined
      clock.advance(16_000)
    }
  }
  const held = await ingest(event("61", "8 + 5"))
  assert.equal(held?.state, "delivering")
  assert.equal(current().store.rows("discord-sending").length, 0)
  assert.equal(api.posts.length, 0)
  advance(16_000)
  await current().runtime.tick()
  assert.equal(current().runtime.inbox.get(held!.id)?.state, "done")
  assert.equal(api.posts.length, 1)
})
