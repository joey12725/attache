import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Http } from "../src/adapters/http.ts"
import { DirectTexts, recipient, writingSample } from "../src/adapters/messages.ts"
import { fixture } from "../src/fixture/app.ts"
import { day, ManualClock, minute } from "../src/core/util.ts"

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "attache-outgoing-"))
  const clock = new ManualClock()
  const f = fixture(root, { clock, persist: false })
  t.after(() => {
    f.close()
    rmSync(root, { recursive: true, force: true })
  })
  const people = [
    recipient.parse({
      person: "one",
      peer: "r",
      self: "me",
      account: "network",
      chat: "chat-1",
      label: "Riley Lake",
      aliases: ["Riley", "RL"],
    }),
    recipient.parse({
      person: "two",
      peer: "another",
      self: "me",
      account: "network",
      chat: "chat-2",
      label: "Riley Marsh",
      aliases: ["Riley"],
    }),
  ]
  const network = {
    posts: [] as string[],
    reads: 0,
    status: "SUCCESS",
    peer: "r",
    account: "network",
    lost: false,
    wrongBody: false,
    changeAt: 0,
  }
  const api = new Http("https://fixture.invalid", undefined, async (url, opts) => {
    assert.equal(url.origin, "https://fixture.invalid")
    const item = {
      id: "chat-1",
      accountID: network.account,
      type: "single",
      participants: { hasMore: false, total: 2, items: [{ id: "me", isSelf: true }, { id: network.peer }] },
    }
    if (url.pathname === "/v1/chats/chat-1" && opts.method === "GET") {
      if (++network.reads === network.changeAt) item.participants.items.push({ id: "someone else" })
      return Response.json(item)
    }
    if (url.pathname === "/v1/chats/chat-1/messages" && opts.method === "POST") {
      network.posts.push(JSON.parse(String(opts.body)).text)
      if (network.lost) throw new Error("disconnected")
      return Response.json({ chatID: "chat-1", pendingMessageID: "in-flight" })
    }
    assert.equal(url.pathname, "/v1/chats/chat-1/messages/in-flight")
    return Response.json({
      chatID: "chat-1",
      id: "remote-1",
      accountID: "network",
      type: "TEXT",
      senderID: "me",
      isSender: true,
      timestamp: new Date(clock.now()).toISOString(),
      text: network.wrongBody ? "different" : network.posts[0],
      sendStatus: { status: network.status },
    })
  })
  f.install.outgoing.binding = { people, port: new DirectTexts(api, f.store, people) }
  const send = (text: string) => f.app.receive(f.world.turn(text))
  return { ...f, clock, people, network, send, api }
}

test("an exact draft stays private. Explicit send resolves its specific antecedent, confirms address twice and reads the submitted ID", async (t) => {
  const { network, send, app, world, provider } = setup(t)
  const text = "Turn off the bedroom lights."
  const draft = await send("Draft a text to Riley Lake: " + text)
  assert.equal(draft.outcome!.text, text)
  assert.equal(network.posts.length, 0)
  const intent = world.turn("send it")
  const result = await app.receive(intent)
  assert.equal(result.state, "done")
  assert.deepEqual(result.outcome!.evidence, ["remote-1"])
  assert.equal(network.reads, 2)
  await app.receive(intent)
  assert.equal((await send("send it")).state, "failed")
  assert.deepEqual(network.posts, [text])
  assert.equal(world.home.writes, 0)
  assert.equal(provider.calls, 0)
})
test("shared venues, similar names, holds, stale instructions, changed recipients and expired drafts cannot send", async (t) => {
  const { network, send, clock, app, world, people } = setup(t)
  const request = "Text Riley Lake: Here at the station."
  assert.equal((await send("Message Riley: Hello")).state, "failed")
  assert.equal((await app.receive(world.turn(request, { audience: "shared" }))).state, "failed")
  assert.equal((await app.receive(world.turn(request, { at: clock.now() - 31 * minute }))).state, "failed")
  people[0].held = true
  assert.equal((await send(request)).state, "failed")
  people[0].held = false
  await send("Draft a text for Riley Lake: Hello.")
  clock.advance(11 * minute)
  assert.equal((await send("Send that.")).state, "failed")
  await send("Draft a text to RL: Back in town.")
  await send("6 * 6")
  assert.equal((await send("Send it.")).state, "failed")
  assert.equal(network.reads, 0)
  network.changeAt = 2
  assert.equal((await send(request)).state, "failed")
  network.peer = "someone-else"
  assert.equal((await send(request)).state, "failed")
  assert.deepEqual(network.posts, [])
})
test("a pending send wakes for readback only. Plane never gets the private body and no intervening turn authorizes a retry", async (t) => {
  const { network, send, clock, app, world } = setup(t)
  network.status = "PENDING"
  const pending = await send("Text RL: I baked a cake.")
  assert.equal(pending.state, "waiting")
  assert.equal(pending.proof, undefined)
  await send("2 + 3")
  clock.advance(minute)
  await app.tick()
  assert.equal(app.inbox.get(pending.id)?.state, "waiting")
  assert.doesNotMatch(JSON.stringify(world.board.items()), /baked a cake/)
  network.status = "SUCCESS"
  clock.advance(minute)
  await app.tick()
  assert.equal(app.inbox.get(pending.id)?.state, "done")
  assert.equal(world.board.items().length, 1)
  assert.equal(network.posts.length, 1)
  assert.equal(world.transport.messages(pending.id).filter((x) => x.kind === "answer").length, 1)
})
test("no repeat after an ambiguous Beeper write or mismatched receipt, including after stop and replay", async (t) => {
  const { network, clock, world, app, store } = setup(t)
  for (const lost of [true, false]) {
    network.lost = lost
    network.wrongBody = !lost
    const event = world.turn("Text Riley Lake: I’ll pick up the groceries.")
    const pending = await app.receive(event)
    assert.equal(pending.state, "waiting")
    const count = network.posts.length
    clock.advance(2 * minute)
    await app.tick(true)
    assert.equal(app.inbox.get(pending.id)?.state, "waiting")
    assert.match(app.stop(pending.id), /earlier submission/)
    await app.receive(event)
    assert.equal(network.posts.length, count)
    assert.equal(store.rows("effect", { status: "ambiguous", group: pending.id }).length, 1)
  }
})
test("a post-send edit never sends a second message or claims the first changed", async (t) => {
  const { app, world, network } = setup(t)
  const event = world.turn('Text Riley Lake "On my way"')
  const verified = await app.receive(event)
  assert.equal(verified.state, "done")
  const changed = await app.receive({ ...event, revision: 2, text: "Text Riley Lake: Running late!" })
  assert.equal(changed.state, "failed")
  assert.deepEqual(network.posts, ["On my way"])
})
test("a later network receipt after stop settles the effect without reopening the request", async (t) => {
  const { network, clock, app, store, send, install } = setup(t)
  network.status = "PENDING"
  const r = await send("Message Riley Lake: Dinner at home?")
  assert.match(app.stop(r.id), /submission/)
  clock.advance(minute)
  network.status = "SUCCESS"
  await install.poll()
  assert.equal(app.inbox.get(r.id)?.state, "cancelled")
  assert.equal(store.rows("effect", { group: r.id, status: "verified" }).length, 1)
  assert.equal(network.posts.length, 1)
})
test("an uncertain answer is inspected without replay and produces one private failure notice", async (t) => {
  const { world, app, clock } = setup(t)
  const inspect = world.transport.inspect.bind(world.transport)
  let unavailable = true
  world.transport.inspect = async (m) => (unavailable && m.kind === "answer" ? "unknown" : inspect(m))
  const r = await app.receive(world.turn("19 + 6", { venue: "other", audience: "shared" }))
  assert.equal(r.state, "delivering")
  for (let i = 0; i < 5; i++) {
    clock.advance(minute)
    await app.tick()
  }
  const all = world.transport.messages(r.id)
  assert.deepEqual(
    all.map((m) => m.kind),
    ["answer", "notice"],
  )
  assert.equal(all[1].origin.venue, "owner-dm")
  assert.match(all[1].text, /couldn’t verify my reply/)
  unavailable = false
  clock.advance(minute)
  await app.tick(true)
  assert.ok(app.inbox.get(r.id)?.proof)
  assert.equal(world.transport.messages(r.id).length, 2)
})

test("MSG2 a verified chat yields only aggregate register from attributable recent sends", async (t) => {
  const { people, clock } = setup(t),
    p = people[0],
    now = clock.now()
  const accepted = [
    "hey are we still going",
    "hey i'm right outside",
    "i'll check on the garden",
    "i've got an extra lamp",
  ]
  const base = accepted.map((text, i) => ({
    id: "example" + i,
    text,
    chatID: p.chat,
    accountID: p.account,
    type: "TEXT",
    senderID: p.self,
    isSender: true,
    timestamp: new Date(now - i * minute).toISOString(),
    sendStatus: { status: "SUCCESS" },
  }))
  const exclusions = [
    { isSender: false },
    { isHidden: true },
    { senderID: "other" },
    { isDeleted: true },
    { accountID: "other" },
    { chatID: "other" },
    { sendStatus: { status: "PENDING" } },
    { timestamp: new Date(now + minute).toISOString() },
    { timestamp: new Date(now - 95 * 86400000).toISOString() },
    { type: "MEDIA" },
  ].map((item, i) => ({
    ...base[0],
    id: "other" + i,
    text: "These words belong to another person.",
    ...item,
  }))
  let peer = p.peer
  const api = new Http("https://fixture.invalid", undefined, async (url, opts) => {
    assert.equal(opts.method, "GET")
    return Response.json(
      url.pathname.endsWith("/messages")
        ? { items: [...base, ...exclusions], hasMore: true }
        : {
            id: p.chat,
            accountID: p.account,
            type: "single",
            participants: { total: 2, hasMore: false, items: [{ id: peer }, { id: p.self, isSelf: true }] },
          },
    )
  })
  const signal = AbortSignal.timeout(3000)
  const style = await writingSample(api, p, now, signal)
  assert.equal(style?.samples, 4)
  assert.equal(style?.capitalization, "lowercase")
  assert.deepEqual(style?.openings, ["hey"])
  assert.doesNotMatch(JSON.stringify(style), /garden|outside|another person|example|lamp/)
  peer = "unverified"
  await assert.rejects(writingSample(api, p, now, signal))
})
test("MSG2 private composition, short revision and a single authorized send use only the approved wording", async (t) => {
  const { people, network, install, provider, send, store, app, world } = setup(t)
  people[0].register = "familiar"
  install.outgoing.binding!.sample = async (p) => {
    assert.equal(p.person, people[0].person)
    return {
      samples: 9,
      typicalWords: 6,
      capitalization: "lowercase",
      endStops: "usually omit",
      emoji: "rare",
      contractions: "frequent",
      openings: ["hey"],
    }
  }
  await send("Remember that the spare battery is upstairs.")
  const received: string[] = []
  provider.respond = (req) => {
    assert.equal(req.route.reason, "interpersonal")
    assert.equal(req.route.sensitive, true)
    assert.deepEqual(req.tools, [])
    assert.equal(req.messages.length, 2)
    received.push(JSON.stringify(req.messages))
    return [
      {
        type: "text",
        value:
          received.length === 1
            ? "hey, could you bring your ladder when you come over?"
            : "hey, could you bring the ladder?",
      },
      { type: "stop" },
    ]
  }
  const first = await send("Write a quick text to Riley Lake asking if they can bring their ladder")
  assert.equal(first.outcome!.text, "hey, could you bring your ladder when you come over?")
  assert.match(received[0], /lowercase/)
  assert.match(received[0], /familiar/)
  assert.doesNotMatch(received[0], /Riley Lake|spare battery|chat-1|credential|private role/)
  const last = await send("Make it shorter.")
  assert.equal(last.outcome!.text, "hey, could you bring the ladder?")
  assert.match(received[1], /when you come over/)
  assert.deepEqual(network.posts, [])
  const draft = store.get<{ remote: string }>("outgoing-draft", last.session)!
  const confirmed = world.turn("Send it.", {
    reply: { message: draft.remote, venue: last.origin.venue, thread: last.origin.thread },
  })
  assert.equal((await app.receive(confirmed)).state, "done")
  assert.deepEqual(network.posts, [last.outcome!.text])
  await app.receive(confirmed)
  assert.equal(network.posts.length, 1)
})
test("a recipient change, unresolved identity, invented logistics or different rendered text cannot be sent by pronoun", async (t) => {
  const { network, send, people, provider } = setup(t)
  await send("Draft a text to Riley Lake: Here at the station.")
  people[0].person = "different"
  assert.equal((await send("send it")).state, "failed")
  await send("Draft a text to Riley Lake: https://example.org/a?utm_source=web")
  assert.equal((await send("send it")).state, "failed")
  provider.respond = () => [{ type: "text", value: "See you at 8 pm on Wednesday." }, { type: "stop" }]
  const result = await send("Draft a message to Riley Lake asking if the meeting is still on")
  assert.equal(result.state, "failed")
  assert.equal(provider.calls, 2)
  assert.equal((await send("send it")).state, "failed")
  provider.respond = () => [{ type: "text", value: "Does the meeting still work?" }, { type: "stop" }]
  const ambiguous = await send("Write a message to Riley asking if the meeting is still on")
  assert.equal(ambiguous.outcome!.text, "Does the meeting still work?")
  assert.equal((await send("send it")).state, "failed")
  assert.equal(network.posts.length, 0)
})

test("withdrawal, expired grant, stale participants and changes in alias ownership during authentication block the outgoing request", async (t) => {
  for (const reason of ["hold", "grant", "stale", "alias", "stop"]) {
    const { api, people, send, network, store, clock, app } = setup(t)
    let hit = false
    api.auth = async () => {
      if (network.reads === 2 && !hit) {
        hit = true
        if (reason === "hold") people[0].held = true
        if (reason === "grant") store.remove("grant", store.rows("grant")[0].id)
        if (reason === "stale") clock.advance(minute)
        if (reason === "alias") people[1].aliases.push("RL")
        if (reason === "stop") app.stop(store.rows("run")[0].id)
      }
      return {}
    }
    const result = await send("Text RL: See you soon.")
    assert.equal(hit, true, reason)
    assert.equal(result.state, reason === "stop" ? "cancelled" : "failed", reason)
    assert.equal(store.rows("chat-submission").length, 0, reason)
    assert.equal(store.rows("effect", { status: "verified" }).length, 0, reason)
    assert.deepEqual(network.posts, [], reason)
  }
})
test("a late receipt for ‘send it’ survives a new topic and a newer draft, without repeating a prior send or retiring the new draft", async (t) => {
  const { send, clock, network, store, world, app } = setup(t)
  const original = await send("Draft a text to RL: See you soon.")
  const saved = store.get<{ remote: string }>("outgoing-draft", original.session)!
  const reply = { message: saved.remote, venue: original.origin.venue, thread: original.origin.thread }
  network.status = "PENDING"
  const waiting = await send("Send it.")
  assert.equal(waiting.state, "waiting")
  assert.equal((await app.receive(world.turn("Send it.", { reply }))).state, "failed")
  await send("2 + 2")
  const second = await send("Draft a text to RL: I’m bringing dessert.")
  assert.equal(second.state, "done")
  network.status = "SUCCESS"
  clock.advance(2 * minute)
  await app.tick(true)
  assert.equal(app.inbox.get(waiting.id)?.state, "done")
  assert.deepEqual(app.inbox.get(waiting.id)?.outcome?.evidence, ["remote-1"])
  assert.deepEqual(network.posts, ["See you soon."])
  assert.equal(store.get<{ id: string }>("outgoing-draft", original.session)?.id, second.id)
  assert.equal(world.transport.messages(waiting.id).filter((m) => m.kind === "answer").length, 1)
})
test("two concurrent replies to one exact draft reserve just one submission during slow preparation", async (t) => {
  const { send, store, world, app, network, api } = setup(t)
  const original = await send("Draft a text to RL: The 9 am train works.")
  const saved = store.get<{ remote: string }>("outgoing-draft", original.session)!
  const reply = { message: saved.remote, venue: original.origin.venue, thread: original.origin.thread }
  const started = Promise.withResolvers<void>(),
    proceed = Promise.withResolvers<void>()
  let first = true
  api.auth = async () => {
    if (first) {
      first = false
      started.resolve()
      await proceed.promise
    }
    return {}
  }
  const initial = app.receive(world.turn("send it", { reply }))
  await started.promise
  try {
    assert.equal((await app.receive(world.turn("send it", { reply }))).state, "failed")
  } finally {
    proceed.resolve()
  }
  assert.equal((await initial).state, "done")
  assert.deepEqual(network.posts, ["The 9 am train works."])
})

test("only a confirmed message to the resolved person counts as acting on a reach-out", async (t) => {
  for (const delayed of [true, false]) {
    const { network, clock, store, send, install, app } = setup(t)
    const acted = (person: string) =>
      store.rows<{ acted?: number }>("contact-pick", { group: person })[0].data.acted
    for (const person of ["one", "two"]) install.contacts.shown({ id: person, circle: "local" }, "edition")
    clock.advance(minute)
    await send("Draft a text to Riley Lake: Shall we get coffee?")
    assert.equal(acted("one"), undefined)
    network.status = delayed ? "PENDING" : "SUCCESS"
    const intent = await send("Send it.")
    if (delayed) {
      assert.equal(acted("one"), undefined)
      app.stop(intent.id)
      clock.advance(minute)
      network.status = "SUCCESS"
      await install.poll()
      assert.equal(app.inbox.get(intent.id)?.state, "cancelled")
    }
    assert.equal(acted("one"), clock.now())
    assert.equal(acted("two"), undefined)
    assert.equal(network.posts.length, 1)
  }
})

test("retiring a verified send clears both operational copies and preserves the fence across replay and an edit", async (t) => {
  const { clock, app, network, world, store } = setup(t)
  const original = world.turn("Text RL: Bring the marigold notebook.")
  const completed = await app.receive(original)
  assert.equal(completed.state, "done")
  const detail = () =>
    JSON.stringify(
      [
        "run",
        "effect",
        "errand",
        "grant",
        "decision",
        "history",
        "inbox",
        "outbox",
        "plane-sync",
        "result-event",
        "chat-submission",
      ].flatMap((b) => store.rows(b)),
    )
  assert.match(detail(), /marigold notebook/)
  assert.equal(store.rows("errand", { group: completed.id }).length, 1)
  clock.advance(14 * day)
  app.retention.sweep()
  assert.doesNotMatch(detail(), /marigold notebook/)
  assert.equal(store.rows("errand", { group: completed.id }).length, 0)
  assert.equal(store.rows("chat-submission").length, 0)
  const effects = store.rows<{ scope: { args: object }; retired: string }>("effect", {
    status: "verified",
    group: completed.id,
  })
  assert.equal(effects.length, 1)
  assert.deepEqual(effects[0].data.scope.args, {})
  assert.ok(effects[0].data.retired)
  assert.equal((await app.receive(original)).proof, completed.proof)
  const edit = await app.receive({
    ...original,
    text: "Text RL: Bring the blue notebook.",
    revision: 2,
    at: clock.now(),
  })
  assert.equal(edit.state, "failed")
  assert.deepEqual(network.posts, ["Bring the marigold notebook."])
})
test("a cancelled request keeps the reconciliation data it needs after two weeks, then drops it after recovery", async (t) => {
  const { clock, app, network, send, store, install } = setup(t)
  network.status = "PENDING"
  const pending = await send("Text RL: The trail starts behind the oak.")
  app.stop(pending.id)
  await app.plane.flush(pending.id)
  clock.advance(16 * day)
  store.maintain()
  app.retention.sweep()
  const effect = store.rows("effect", { group: pending.id, status: "ambiguous" })[0]
  assert.ok(effect && store.get("chat-submission", effect.id))
  assert.match(JSON.stringify(effect.data), /behind the oak/)
  network.status = "SUCCESS"
  await install.outgoing.reconcile(app)
  clock.advance(2 * minute)
  app.retention.sweep()
  assert.equal(app.inbox.get(pending.id)?.state, "cancelled")
  assert.equal(app.inbox.get(pending.id)?.text, "")
  assert.equal(store.get("chat-submission", effect.id), undefined)
  assert.equal(store.rows("effect", { group: pending.id, status: "verified" }).length, 1)
  assert.doesNotMatch(JSON.stringify(store.get("effect", effect.id)), /behind the oak/)
  assert.equal(network.posts.length, 1)
})

test("a delayed pronoun cannot send a draft that was absent, superseded or delivered after the owner spoke", async (t) => {
  for (const reason of ["absent", "superseded", "backdated", "other device", "other room"]) {
    const { app, world, network, send, clock } = setup(t)
    if (reason !== "absent") await send("Draft a text to RL: The first version.")
    const request = app.accept(
      world.turn("Send it.", {
        at: reason === "backdated" ? clock.now() - 1000 : clock.now(),
        device: reason === "other device" ? "second" : undefined,
        room: reason === "other room" ? "other" : undefined,
      }),
    )
    if (["absent", "superseded"].includes(reason)) await send("Draft a text to RL: New wording.")
    await app.process(request.request)
    assert.equal(app.inbox.get(request.request)?.state, "failed", reason)
    assert.deepEqual(network.posts, [], reason)
    assert.equal(network.reads, 0, reason)
  }
})

test("a direct send cannot inherit a renamed chat or a newly resolved alias before starting", async (t) => {
  for (const alias of ["RL", "Riley"]) {
    const { app, world, network, people } = setup(t)
    const request = app.accept(world.turn("Text " + alias + ": The train is here."))
    if (alias === "RL") people[0].person = "reassigned"
    else people[1].aliases = []
    await app.process(request.request)
    assert.equal(app.inbox.get(request.request)?.state, "failed")
    assert.equal(network.reads, 0)
    assert.deepEqual(network.posts, [])
  }
})

test("a confirmed draft survives a later quick question without changing the destination or the wording", async (t) => {
  const { app, world, network, send, clock, store } = setup(t)
  await send("Draft a text to RL: The package arrived.")
  const request = app.accept(world.turn("Send it."))
  assert.equal((await send("9 * 9")).outcome?.text, "81")
  await app.process(request.request)
  assert.equal(app.inbox.get(request.request)?.state, "done")
  assert.deepEqual(network.posts, ["The package arrived."])
  assert.doesNotMatch(JSON.stringify(store.rows("message-binding")), /arrived|Riley|chat-1/)
  clock.advance(11 * minute)
  store.maintain()
  assert.equal(store.rows("message-binding").length, 0)
})

test("final login cannot outlive the draft or send after the verified message was removed or changed", async (t) => {
  for (const change of ["timeout", "remove", "change", "withdraw draft"]) {
    const { network, store, world, api, clock, send } = setup(t)
    const draft = await send("Draft a text to RL: Bring the spare chairs.")
    const [letter] = world.transport.messages(draft.id)
    clock.advance(10 * minute - 500)
    let hit = false
    api.auth = async () => {
      if (network.reads === 2 && !hit) {
        hit = true
        if (change === "timeout") clock.advance(501)
        if (change === "remove") world.db.remove("delivered", letter.id)
        if (change === "change") {
          const stored = world.db.get<{ delivery: { textDigest: string } }>("delivered", letter.id)!
          stored.delivery.textDigest = "changed"
          world.db.put("delivered", letter.id, stored)
        }
        if (change === "withdraw draft") store.remove("outgoing-draft", draft.session)
      }
      return {}
    }
    assert.equal((await send("Send it.")).state, "failed", change)
    assert.ok(hit, change)
    assert.deepEqual(network.posts, [], change)
    assert.equal(store.rows("chat-submission").length, 0, change)
    assert.equal(store.rows("effect", { status: "verified" }).length, 0, change)
  }
})
