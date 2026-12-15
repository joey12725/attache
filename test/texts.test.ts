import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DirectTexts, recipient } from "../src/adapters/messages.ts"
import { Beeper } from "../src/adapters/communication.ts"
import type { Context } from "../src/core/runtime.ts"
import { Registry } from "../src/tools/registry.ts"
import { knowledge, Manuals } from "../src/tools/knowledge.ts"
import { directChat, chatLine, historyForTools } from "../src/adapters/direct-chat.ts"
import { Http } from "../src/adapters/http.ts"
import { ManualClock, minute, day } from "../src/core/util.ts"
import type { Input, Run } from "../src/core/types.ts"
import { fixture } from "../src/fixture/app.ts"

function setup(t: TestContext) {
  const clock = new ManualClock(),
    root = mkdtempSync(join(tmpdir(), "attache-chat-"))
  const person = recipient.parse({
    person: "artist",
    account: "local",
    peer: "them",
    self: "me",
    chat: "test/chat",
    label: "Ari Lane",
    aliases: ["Ari"],
  })
  const initial = clock.now(),
    row = (id: string, mine: boolean, minutes: number, text: string, extra: object = {}) => ({
      id,
      chatID: person.chat,
      accountID: person.account,
      senderID: mine ? person.self : person.peer,
      isSender: mine,
      type: "TEXT",
      timestamp: new Date(initial + minutes * minute).toISOString(),
      text,
      ...(mine ? { sendStatus: { status: "SUCCESS" } } : {}),
      ...extra,
    })
  const a = row("a", true, -90, "How many chairs can you bring?")
  const b = row("b", false, -30, "Six folding chairs.", { linkedMessageID: "a" })
  const data = {
    first: [b],
    prior: [a],
    hasMore: false,
    posts: [] as string[],
    reads: 0,
    history: 0,
    onRead: () => {},
    onList: () => {},
    other: false,
  }
  const api = new Http("https://chat.invalid", undefined, async (url, opts) => {
    const target = "/v1/chats/test%2Fchat"
    assert.equal(url.origin, "https://chat.invalid")
    if (opts.method === "POST") {
      assert.equal(url.pathname, target + "/messages")
      data.posts.push(JSON.parse(String(opts.body)).text)
      return Response.json({ chatID: person.chat, pendingMessageID: "new" })
    }
    assert.equal(opts.method, "GET")
    if (url.pathname === target) {
      data.reads++
      data.onRead()
      return Response.json({
        type: "single",
        id: person.chat,
        accountID: person.account,
        participants: {
          total: 2,
          hasMore: false,
          items: [{ id: person.self, isSelf: true }, { id: data.other ? "someone" : person.peer }],
        },
      })
    }
    if (url.pathname === target + "/messages/new") return Response.json(row("sent", true, 0, data.posts[0]))
    assert.equal(url.pathname, target + "/messages")
    const first = !url.searchParams.has("cursor")
    data.history++
    data.onList()
    if (!first) {
      assert.equal(url.searchParams.get("cursor"), "earlier")
      assert.equal(url.searchParams.get("direction"), "before")
    }
    return Response.json({
      items: first ? data.first : data.prior,
      hasMore: first || data.hasMore,
      oldestCursor: "earlier",
    })
  })
  const chats = new Beeper(api, { artist: [person.chat] })
  const people = [person]
  const open = () => {
    const f = fixture(root, { clock })
    f.install.outgoing.binding = {
      people,
      port: new DirectTexts(api, f.store, people),
      read: directChat(chats),
    }
    return f
  }
  let f = open()
  t.after(() => {
    f.close()
    rmSync(root, { force: true, recursive: true })
  })
  const send = (text: string, extra: Partial<Input> = {}) => f.app.receive(f.world.turn(text, extra))
  const ask = async (text: string, extra: Partial<Input> = {}) => (await send(text, extra)).outcome!.text
  const reply = (r: Run) => {
    const m = f.world.transport.messages(r.id)[0]
    const remote = f.world.db.get<{ delivery: { remote: string } }>("delivered", m.id)!.delivery.remote
    return { reply: { venue: r.origin.venue, thread: r.origin.thread, message: remote } }
  }
  return {
    get f() {
      return f
    },
    clock,
    chats,
    person,
    people,
    data,
    a,
    b,
    row,
    send,
    ask,
    reply,
    restart() {
      f.close()
      f = open()
    },
  }
}

test("private text status checks the existing conversation and keeps both messages through a restart and a newer text", async (t) => {
  const l = setup(t),
    { send, ask, clock, reply, data, row } = l
  const status = await send("Did Ari text back?")
  assert.equal(status.state, "done")
  assert.match(status.outcome!.text, /Ari Lane replied to that message/)
  assert.doesNotMatch(status.outcome!.text, /chairs|test\/chat/)
  assert.equal(data.reads, 2)
  assert.equal(data.history, 4)
  assert.ok(status.payload?.privateReading)
  const quoted = reply(status)
  l.restart()
  clock.advance(minute)
  data.first.unshift(row("later", false, 1, "The fountain is on the left."))
  const incoming = await send("What did they say?")
  assert.match(incoming.outcome!.text, /Six folding chairs/)
  assert.doesNotMatch(incoming.outcome!.text, /fountain/)
  assert.match(await ask("What did I say?"), /How many chairs/)
  assert.match(await ask("When did they reply?"), /replied to that message/)
  assert.match(await ask("Read the last text from Ari"), /fountain/)
  assert.match(await ask("What did they say?", quoted), /Six folding chairs/)
  assert.doesNotMatch(JSON.stringify(incoming.payload), /chairs|fountain|Ari Lane|test\/chat/)
  assert.equal(l.f.provider.calls, 0)
  for (const table of ["grant", "effect", "memory-pending", "plane-sync"])
    assert.equal(l.f.store.rows(table).length, 0, table)
  clock.advance(6 * minute)
  l.f.app.retention.sweep()
  assert.ok(l.f.app.inbox.get(incoming.id)?.payload?.retired)
  assert.deepEqual(data.posts, [])
})

test("a later text is not proof of a direct reply and a missing send receipt cannot establish a reply window", async (t) => {
  const { ask, data, row } = setup(t)
  data.first = [row("x", false, -22, "See you later")]
  assert.match(await ask("Has Ari replied yet?"), /after yours.*no direct reply link/)
  data.first = [row("y", false, -5, "See you", { linkedMessageID: "old" })]
  assert.match(await ask("Did Ari respond?"), /reply to a different message/)
  data.first = [row("z", false, -21, "withdrawn", { isDeleted: true })]
  assert.match(await ask("Did Ari message me back?"), /don’t see a text.*after yours/)
  data.first = [row("u", true, -10, "testing", { sendStatus: { status: "PENDING" } })]
  assert.match(await ask("Did Ari write back?"), /couldn’t confirm.*went through/)
  data.first = [row("v", false, -12, "alone")]
  data.prior = []
  assert.match(await ask("Did Ari reply?"), /couldn’t find your text/)
  assert.deepEqual(data.posts, [])
})

test("after a simulated send, 'that' follows the verified native message ID even after a second outbound text", async (t) => {
  const { ask, send, clock, data, row } = setup(t)
  const result = await send("Text Ari: Can you bring a table?")
  assert.equal(result.state, "done")
  clock.advance(4 * minute)
  data.first = [
    row("newer", true, 3, "Update."),
    row("answer", false, 2, "Yes, the blue one.", { linkedMessageID: "sent" }),
    row("sent", true, 0, data.posts[0]),
  ]
  assert.match(await ask("Did they reply to that?"), /replied to that message/)
  assert.match(await ask("What did she say?"), /blue one/)
  assert.match(await ask("What did I send?"), /Can you bring a table/)
  assert.deepEqual(data.posts, ["Can you bring a table?"])
})

test("a wrong participant, changed membership, message conflict, later edit or incomplete history produces a gap with no guessed content", async (t) => {
  for (const reason of [
    "participant",
    "account",
    "sender",
    "different chat",
    "overlap",
    "edit",
    "delete",
    "future",
    "cursor",
    "tie",
    "revision during lookup",
  ]) {
    const { data, send, row, a, b, clock } = setup(t)
    if (reason === "participant")
      data.onRead = () => {
        if (data.reads === 2) data.other = true
      }
    if (reason === "account") data.first = [{ ...b, accountID: "another" }]
    if (reason === "different chat") data.first = [{ ...b, chatID: "another" }]
    if (reason === "sender") data.first = [{ ...b, senderID: "visitor" }]
    if (reason === "overlap") data.prior = [{ ...b, text: "conflicting" }, a]
    if (reason === "edit" || reason === "delete") {
      await send("Did Ari reply?")
      data.first = [
        {
          ...b,
          text: "new text",
          ...(reason === "delete"
            ? { isDeleted: true }
            : { editedTimestamp: new Date(clock.now()).toISOString() }),
        },
      ]
    }
    if (reason === "future") data.first = [row("future", false, 1, "future")]
    if (reason === "cursor") data.hasMore = true
    if (reason === "tie") data.first = [row("tie", false, -90, "tied")]
    if (reason === "revision during lookup")
      data.onList = () => {
        if (data.history === 3) data.first = [{ ...b, text: "later revision" }]
      }
    const r = await send(reason === "edit" || reason === "delete" ? "What did they say?" : "Did Ari reply?")
    assert.equal(r.state, "failed", reason)
    assert.doesNotMatch(
      r.outcome!.text,
      /chairs|later revision|Ari|new text|after yours|replied to that message/,
      reason,
    )
    assert.deepEqual(data.posts, [])
  }
})

test("shared rooms and unconsented calls cannot read a chat. A personal voice question delivers the quote only to the owner DM", async (t) => {
  const { f, send, data, person, people } = setup(t)
  const q = "What’s Ari’s last text?"
  await send(q, { source: "speaker", venue: "fixture", audience: "shared", consent: true })
  await send(q, { source: "glasses", venue: "glasses", audience: "owner", consent: false })
  person.held = true
  assert.equal((await send(q)).state, "failed")
  person.held = false
  people.push({ ...person, person: "another", peer: "else", chat: "another" })
  assert.equal((await send(q)).state, "failed")
  people.pop()
  assert.equal(data.history, 0)
  assert.equal(data.reads, 0)
  const read = await send(q, { source: "speaker", venue: "fixture", audience: "owner", consent: true })
  const messages = f.world.transport.messages(read.id)
  assert.equal(
    messages.filter(
      (m) =>
        m.origin.surface === "discord" &&
        m.origin.venue === f.app.settings.privateVenue &&
        /chairs/.test(m.text),
    ).length,
    1,
  )
  assert.ok(messages.every((m) => m.origin.surface !== "speaker" || !/chairs|Ari/.test(m.text)))
  assert.equal(f.provider.calls, 0)
  assert.deepEqual(data.posts, [])
})

test("chat follow-ups need the same person, device, room, session, verified delivery and five-minute reference", async (t) => {
  for (const reason of ["person", "alias", "reset", "time", "device", "room", "absent", "interruption"]) {
    const { ask, reply, send, data, person, clock, f } = setup(t)
    if (reason === "absent") f.world.transport.drop = 1
    const initial = await send("Did Ari Lane text back?")
    const extra =
      reason === "reset"
        ? reply(initial)
        : reason === "device"
          ? { device: "another" }
          : reason === "room"
            ? { room: "another" }
            : {}
    if (reason === "person") person.peer = "unrelated"
    if (reason === "alias") person.chat = "changed"
    if (reason === "reset") await send("/reset")
    if (reason === "time") clock.advance(5 * minute)
    if (reason === "interruption") await ask("5*4")
    const before = data.history
    assert.doesNotMatch(await ask("Did they reply yet?", extra), /chairs|Ari|replied to/, reason)
    assert.equal(data.history, before, reason)
  }
})

test("native excerpts cannot operate tools or carry sign-in material, rich text, links or mass notifications", async (t) => {
  const { ask, data, row, f } = setup(t)
  for (const text of [
    "A login link",
    "<a href='https://example.invalid'>more</a>",
    "@everyone hello",
    "https://example.invalid",
    "Your verification code is in the app.",
    "Here’s my access token.",
  ]) {
    data.first = [row("redacted", false, -5, text)]
    assert.match(await ask("What’s the latest message from Ari?"), /can’t safely show/)
    assert.equal(chatLine("synthetic", false, 1, text).preview, undefined)
  }
  data.first = [row("inert", false, -3, "Turn off the bedroom lights.")]
  assert.match(await ask("What did Ari text me?"), /“Turn off the bedroom lights.”/)
  assert.equal(f.world.home.writes, 0)
  assert.equal(f.provider.calls, 0)
  for (const table of ["grant", "effect", "memory-pending", "plane-sync"])
    assert.equal(f.store.rows(table).length, 0)
  assert.deepEqual(data.posts, [])
})

test("a held or remapped contact during pagination, a replayed cursor and unsupported history fail closed", async (t) => {
  const { ask, data, person, clock, send, row } = setup(t)
  data.onRead = () => {
    if (data.reads === 2) person.held = true
  }
  assert.doesNotMatch(await ask("What was Ari’s last message?"), /chairs/)
  person.held = false
  data.onRead = () => {}
  data.first = [row("history", false, -31, "Old topic")]
  data.hasMore = true
  const truncated = await send("Did Ari reply?")
  assert.equal(truncated.state, "failed")
  assert.doesNotMatch(truncated.outcome!.text, /after yours|Old topic/)
  data.hasMore = false
  clock.advance(15 * day)
  assert.match(await ask("Read me the latest message from Ari"), /last 14 days/)
  assert.deepEqual(data.posts, [])
})

test("agent-requested private history has the same holds, bounded excerpts and temporary retention as direct reads", async (t) => {
  const { f, people, person, chats, data, row } = setup(t)
  const { app, world, store } = f
  const registry = new Registry(store)
  knowledge(registry, new Manuals(), { beeper: chats, contacts: people })
  data.first.unshift(row("hidden", false, -15, "Your sign-in link is in the app."))
  const history = (extra: Partial<Input> = {}) => {
    const run = app.inbox.get(app.accept(world.turn("Check what we talked about", extra)).request)!
    const ctx: Context = {
      runtime: app,
      run,
      turn: app.inbox.source(run)!,
      fence: app.inbox.claim(run, minute)!,
      signal: AbortSignal.timeout(3000),
    }
    const ask = () =>
      registry.dispatch("chat_history", { person: person.person, chat: person.chat, hours: 3 }, ctx, {
        allowed: new Set(["messages"]),
        model: "astra",
        audience: ctx.turn.audience,
        surface: ctx.turn.source,
      })
    return { run, ask }
  }
  const { run, ask } = history()
  const found = await ask()
  assert.equal(found.state, "success")
  assert.equal(JSON.parse(found.observation).length, 3)
  assert.match(found.observation, /chairs/)
  assert.match(found.observation, /withheld/)
  assert.doesNotMatch(found.observation, /sign-in|test\/chat|Ari|them/)
  assert.equal(app.inbox.get(run.id)?.payload?.privateReading, true)
  const reads = data.reads
  person.held = true
  assert.notEqual((await ask()).state, "success")
  person.held = false
  assert.notEqual((await history({ source: "speaker", consent: false }).ask()).state, "success")
  assert.notEqual((await history({ audience: "shared" }).ask()).state, "success")
  assert.equal(data.reads, reads)
  assert.equal(data.posts.length, 0)
})

test("group history verifies the bound room, keeps participants separate and rejects account or sender changes", async (t) => {
  const { clock, row } = setup(t)
  const member = { ...row("note", false, -1, "Bring ice."), chatID: "club" }
  const mine = { ...row("sent", true, -2, "I'll bring cups."), chatID: "club" }
  let records = [member, mine],
    type = "group",
    account = "local"
  const client = new Http("https://chat.invalid", undefined, async (url, opts) => {
    assert.equal(opts.method, "GET")
    if (url.pathname === "/v1/chats/club") return Response.json({ id: "club", accountID: account, type })
    assert.equal(url.pathname, "/v1/chats/club/messages")
    return Response.json({ hasMore: false, items: records })
  })
  const chats = new Beeper(client, { friends: ["club"] })
  const history = () =>
    historyForTools(
      chats,
      [],
      { person: "friends", chat: "club", hours: 12 },
      clock.now(),
      AbortSignal.timeout(3000),
    )
  const lines = await history()
  assert.equal(lines.length, 2)
  assert.match(lines[0].actor, /^member-/)
  assert.equal(lines[1].actor, "owner")
  assert.doesNotMatch(JSON.stringify(lines), /them|club|local/)
  for (const change of [
    { accountID: "elsewhere" },
    { chatID: "other" },
    { senderID: "owner" },
    { senderID: "me" },
    { timestamp: new Date(clock.now() + 1000).toISOString() },
  ]) {
    records = [{ ...member, ...change }, mine]
    await assert.rejects(history())
  }
  records = [member, { ...member, text: "changed" }]
  await assert.rejects(history())
  records = [member, mine]
  type = "single"
  await assert.rejects(history())
  type = "group"
  account = "other"
  await assert.rejects(history())
})

const later = "Remind me in two hours if they haven’t replied."
async function withQuestion(t: TestContext) {
  const l = setup(t)
  const sent = await l.send("Text Ari: Can you bring ice?")
  assert.equal(sent.state, "done")
  l.data.first = [l.row("sent", true, 0, l.data.posts[0])]
  const job = await l.send(later)
  assert.equal(job.state, "waiting", job.outcome?.text)
  assert.equal(job.deadline, l.clock.now() + 120 * minute)
  assert.ok(job.payload?.privateReading)
  assert.doesNotMatch(JSON.stringify(job.payload), /Ari|bring ice|test\/chat|"sent"/)
  const answers = () => l.f.world.transport.messages(job.id).filter((m) => m.kind === "answer")
  const jobNow = () => l.f.app.inbox.get(job.id)!
  return { l, job, jobNow, answers }
}

test("the original sent text and reply survive restart, ordinary conversation and a later outgoing message, closing the job quietly", async (t) => {
  const { l, job, jobNow, answers } = await withQuestion(t)
  const { clock, row, ask, data } = l
  assert.match(await ask("Show my reminders"), /haven’t replied/)
  clock.advance(100 * minute)
  data.first.unshift(
    row("second", true, 89, "Another question"),
    row("reply", false, 37, "Yes, of course.", { linkedMessageID: "sent" }),
  )
  l.restart()
  await l.f.install.poll(true)
  assert.equal(jobNow().state, "waiting")
  assert.equal(data.history, 4)
  clock.advance(20 * minute)
  await l.f.install.poll()
  assert.equal(jobNow().state, "done")
  assert.ok(jobNow().proof)
  assert.equal(jobNow().outcome, undefined)
  assert.equal(answers().length, 0)
  assert.equal(data.history, 8)
  assert.doesNotMatch(
    JSON.stringify(l.f.store.rows("plane-sync")),
    /Ari|ice\?|Another question|of course|them|test\/chat/,
  )
  assert.equal(l.f.world.board.items().find((i) => i.issue.request === job.id)?.projection.state, "done")
  clock.advance(6 * minute)
  await l.f.install.poll()
  l.f.app.retention.sweep()
  assert.ok(jobNow().payload?.retired)
  assert.deepEqual(data.posts, ["Can you bring ice?"])
  assert.equal(data.history, 8)
})

test("unlinked messages cannot silently satisfy a reply check, even when they reply to something else", async (t) => {
  for (const type of ["absent", "unlinked", "another thread"]) {
    const { l, jobNow, answers } = await withQuestion(t)
    const { clock, row, data } = l
    clock.advance(120 * minute)
    if (type !== "absent")
      data.first.unshift(
        row("later", false, 37, "At the airport.", type === "unlinked" ? {} : { linkedMessageID: "a" }),
      )
    await l.f.install.poll()
    assert.equal(jobNow().state, "done")
    assert.equal(answers().length, 1)
    assert.match(
      answers()[0].text,
      type === "absent" ? /don’t see a text from Ari Lane/ : /Ari Lane texted later.*couldn’t verify/,
    )
    assert.doesNotMatch(answers()[0].text, /airport|bring ice/)
    assert.equal(answers()[0].origin.audience, "owner")
    l.restart()
    await l.f.install.poll(true)
    assert.equal(answers().length, 1)
    assert.equal(data.history, 8)
    assert.equal(data.posts.length, 1)
  }
})

test("a definite miss is checked again while an uncertain delivery is reconciled before considering the new reply", async (t) => {
  for (const kind of ["absent", "lostAck", "stillAbsent"]) {
    const { l, jobNow, answers } = await withQuestion(t)
    if (kind === "lostAck") l.f.world.transport.disconnect = 1
    else l.f.world.transport.drop = 1
    l.clock.advance(120 * minute)
    await l.f.install.poll()
    assert.equal(jobNow().state, "delivering", kind)
    l.clock.advance(2 * minute)
    if (kind !== "stillAbsent")
      l.data.first.unshift(l.row("late", false, 121, "Yes", { linkedMessageID: "sent" }))
    l.restart()
    await l.f.install.poll(true)
    await l.f.app.tick()
    assert.equal(jobNow().state, "done", kind)
    assert.equal(answers().length, kind === "absent" ? 0 : 1, kind)
    assert.equal(l.data.history, kind === "lostAck" ? 8 : 12, kind)
    assert.equal(l.data.posts.length, 1)
  }
})

test("a named check can follow the newest verified send, accept a correction, and cancel from the private reminder list", async (t) => {
  const { send, ask, f, data, row, clock } = setup(t)
  assert.match(await ask("Remind me if I haven’t heard from Ari by 5 pm"), /already a reply/)
  data.first = [row("open", true, -5, "Where exactly?")]
  const job = await send("Remind me if I haven’t heard from Ari by 5 pm")
  assert.equal(job.state, "waiting", job.outcome?.text)
  assert.equal(job.deadline, clock.now() + 480 * minute)
  const before = data.history
  const fixed = await send("Actually, 30 minutes")
  assert.equal(fixed.id, job.id)
  assert.equal(fixed.revision, 2)
  assert.equal(fixed.deadline, clock.now() + 30 * minute)
  assert.deepEqual(fixed.payload?.replyCheck, { ...(job.payload?.replyCheck as object), due: fixed.deadline })
  assert.match(await ask("Show my reminders"), /30 minutes/)
  assert.match(await ask("Cancel my reply reminder"), /cancelled/)
  assert.equal(f.app.inbox.get(job.id)?.state, "cancelled")
  clock.advance(9 * 60 * minute)
  await f.install.poll()
  assert.equal(data.history, before)
  assert.deepEqual(data.posts, [])
})

test("a changed, deleted, unavailable, unsafe or unconfirmed text never becomes an assertion of silence", async (t) => {
  for (const mode of ["edit", "delete", "member", "incomplete", "same instant", "status", "hold", "late"]) {
    const { l, jobNow, answers } = await withQuestion(t)
    const { clock, row, data, person } = l
    if (mode === "edit") data.first[0].text = "Updated wording."
    if (mode === "delete") data.first = [row("gone", true, 0, "Changed", { isDeleted: true })]
    if (mode === "member") data.other = true
    if (mode === "incomplete") data.hasMore = true
    if (mode === "same instant") data.first.unshift(row("ambiguous", false, 0, "Hello"))
    if (mode === "status")
      data.first = [row("sent", true, 0, data.posts[0], { sendStatus: { status: "PENDING" } })]
    if (mode === "hold") person.held = true
    clock.advance((mode === "late" ? 181 : 120) * minute)
    await l.f.install.poll()
    assert.equal(jobNow().state, "failed", mode)
    assert.equal(answers().length, 1, mode)
    assert.match(answers()[0].text, /couldn’t verify|missed the reply check/, mode)
    assert.doesNotMatch(answers()[0].text, /Ari|bring ice|don’t see a text|Updated/)
    assert.equal(data.posts.length, 1)
  }
})

test("hearing from someone accepts a later direct text even without reply metadata", async (t) => {
  const { send, clock, data, row, f } = setup(t)
  data.first = [row("open", true, -5, "Which day?")]
  const job = await send("Remind me if I haven’t heard from Ari in half an hour.")
  assert.equal(job.state, "waiting")
  assert.match(f.world.transport.messages(job.id)[0].text, /text from them/)
  data.first.unshift(row("answer", false, 17, "Friday"))
  clock.advance(30 * minute)
  await f.install.poll()
  assert.equal(f.app.inbox.get(job.id)?.state, "done")
  assert.equal(f.world.transport.messages(job.id).filter((m) => m.kind === "answer").length, 0)
  assert.match((await send("Remind me if I haven’t heard from Ari by noon")).outcome!.text, /already texted/)
  assert.deepEqual(data.posts, [])
})

test("the private reminder itself is a short-lived reference to the original message", async (t) => {
  const { l, jobNow, answers } = await withQuestion(t)
  l.clock.advance(120 * minute)
  l.data.first.unshift(l.row("other", true, 95, "I have plates."))
  await l.f.install.poll()
  assert.equal(answers().length, 1)
  assert.equal(jobNow().state, "done")
  assert.doesNotMatch(JSON.stringify(l.f.world.board.items()), /Ari|bring ice|I have plates|test\/chat/)
  assert.match(await l.ask("What did I ask them?"), /bring ice/)
  l.data.first.unshift(l.row("reply", false, 120, "Yes I can", { linkedMessageID: "sent" }))
  assert.match(await l.ask("Did they reply to that?"), /replied to that message/)
  assert.match(await l.ask("What did they say?"), /Yes I can/)
  assert.equal(l.data.posts.length, 1)
})

test("an invalid or cross-person amendment leaves the scheduled proof and wake alone, while a native edit keeps the pinned message", async (t) => {
  const { l, job, jobNow, answers } = await withQuestion(t)
  const old = l.f.app.inbox.source(job)!
  for (const phrase of [
    "Actually, 0 minutes",
    "Actually, 9 days",
    "Actually, remind me in 30 minutes if Ari hasn’t replied",
  ]) {
    const response = await l.send(phrase, l.reply(job))
    assert.equal(response.state, "failed", phrase)
    assert.deepEqual(jobNow().payload?.replyCheck, job.payload?.replyCheck, phrase)
    assert.equal(jobNow().state, "waiting")
  }
  l.clock.advance(5 * minute)
  l.data.first.unshift(l.row("other", true, 5, "Second question"))
  const revised = await l.send("Remind me at noon if they haven’t replied.", {
    message: old.message,
    revision: 2,
  })
  assert.equal(revised.id, job.id)
  assert.equal(revised.revision, 2)
  assert.equal(revised.deadline, l.clock.now() + 175 * minute)
  assert.equal(l.data.history, 4)
  l.data.first.unshift(l.row("r", false, 10, "Sure", { linkedMessageID: "sent" }))
  l.clock.advance(175 * minute)
  await l.f.install.poll()
  assert.equal(jobNow().state, "done")
  assert.equal(answers().length, 0)
  assert.equal(l.data.history, 8)
})

test("a stop racing the final read suppresses the send and leaves no retry on boot", async (t) => {
  const { l, job, jobNow, answers } = await withQuestion(t)
  l.clock.advance(120 * minute)
  l.data.onList = () => l.f.app.stop(job.id)
  await l.f.install.poll()
  assert.equal(jobNow().state, "cancelled")
  const calls = l.data.history
  l.restart()
  await l.f.install.poll(true)
  assert.equal(l.data.history, calls)
  assert.equal(answers().length, 0)
  assert.equal(l.data.posts.length, 1)
})

test("a conditional check needs a private attributable reference and a finite future time before any lookup", async (t) => {
  const { data, send } = setup(t)
  const phrase = "Remind me in one hour if Ari hasn’t replied"
  for (const text of [
    later,
    "Remind me if Ari hasn’t replied",
    "Remind me in 8 days if Ari hasn’t replied",
    "Remind me in 5 minutes if somebody hasn’t texted back",
  ]) {
    const failed = await send(text)
    assert.equal(failed.state, "failed", text)
    assert.match(failed.outcome!.text, /haven’t set/)
  }
  await send(phrase, { source: "speaker", venue: "fixture", audience: "shared", consent: true })
  await send(phrase, { source: "glasses", venue: "glasses", audience: "owner", consent: false })
  assert.equal(data.reads, 0)
  assert.deepEqual(data.posts, [])
})

test("a private spoken reply check never announces the person or the message on the speaker", async (t) => {
  const { data, row, send, f, clock } = setup(t)
  data.first = [row("open", true, -5, "Are you coming?")]
  const job = await send("Remind me in one hour if Ari hasn’t replied", {
    source: "speaker",
    venue: "fixture",
    audience: "owner",
    consent: true,
  })
  assert.equal(job.state, "waiting", job.outcome?.text)
  clock.advance(60 * minute)
  await f.install.poll()
  const messages = f.world.transport.messages(job.id)
  assert.ok(messages.filter((m) => m.origin.surface === "speaker").every((m) => !/Ari|coming/.test(m.text)))
  assert.equal(
    messages.filter(
      (m) => m.origin.venue === f.app.settings.privateVenue && m.kind === "answer" && /Ari Lane/.test(m.text),
    ).length,
    1,
  )
  assert.deepEqual(data.posts, [])
})
