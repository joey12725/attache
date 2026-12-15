import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ManualClock, minute, hour, iso, key } from "../src/core/util.ts"
import type { Input } from "../src/core/types.ts"
import type { Context } from "../src/core/runtime.ts"
import { mirrorAllowed } from "../src/core/private-read.ts"
import { fixture } from "../src/fixture/app.ts"
import { Composio } from "../src/adapters/communication.ts"
import { mailSensitive, type MailHeader, type MailReader } from "../src/adapters/mail.ts"
import { Http, type Fetcher } from "../src/adapters/http.ts"
import { knowledge, Manuals } from "../src/tools/knowledge.ts"
import { Registry } from "../src/tools/registry.ts"

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "attache-mail-")),
    clock = new ManualClock()
  const lab = fixture(dir, { clock, persist: false })
  t.after(() => {
    lab.close()
    rmSync(dir, { force: true, recursive: true })
  })
  const send = (text: string, extra: Partial<Input> = {}) => lab.app.receive(lab.world.turn(text, extra))
  const ask = async (text: string, extra: Partial<Input> = {}) =>
    (await send(text, extra)).outcome?.text ?? ""
  return { ...lab, clock, send, ask, box: lab.install.wiring.sampleMail! }
}
const signal = new AbortController().signal
function composio(clock: ManualClock, fetcher: Fetcher) {
  const zone = "America/Menominee"
  return new Composio(
    new Http("https://fixture.invalid/api/v3.1", undefined, fetcher),
    {
      identity: "owner",
      version: "fixed",
      mail: { one: "first", other: "second" },
      messageBody: true,
      calendars: [
        { name: "one", account: "a", calendar: "primary", role: "owner", zone },
        { name: "two", account: "b", calendar: "primary", role: "owner", zone },
        { name: "app", account: "c", calendar: "assistant", role: "assistant", zone },
      ],
    },
    clock,
  )
}
const response = (data: unknown) => Response.json({ successful: true, data })
const part = (content: string, mimeType = "text/plain", filename = "") => ({
  mimeType,
  filename,
  body: { data: Buffer.from(content).toString("base64url") },
})
const message = (clock: ManualClock, id: string) => ({
  messageId: id,
  threadId: "thread",
  sender: "North Hall",
  subject: "Directions",
  messageTimestamp: iso(clock.now() - minute),
  labelIds: ["UNREAD", "INBOX"],
})

test("a private email list checks evidence before all mailboxes and a numbered follow-up gets only that message", async (t) => {
  const { clock, ask, send, box, memory, store, provider, app } = setup(t)
  const read = memory.find.bind(memory),
    events: string[] = []
  memory.find = async (q) => {
    assert.deepEqual(q.channels, ["email.message", "imap.message"])
    assert.equal(q.asOf, clock.now())
    events.push("archive")
    return read(q)
  }
  const search = box.mail,
    get = box.message
  box.mail = async (a, q, s) => {
    events.push("list " + a)
    return search(a, q, s)
  }
  box.message = async (r, s) => {
    events.push("get " + r.account + " " + r.id)
    return get(r, s)
  }
  const first = await send("Search my email for book festival.")
  assert.match(
    first.outcome!.text,
    /2 matches across personal, work.*\n1\. Book festival doors.*\n2\. Book festival table/,
  )
  assert.doesNotMatch(first.outcome!.text, /anthology|garden entrance/)
  assert.equal(first.outcome!.evidence!.length, 2)
  assert.ok(first.outcome!.private && first.payload?.privateReading)
  assert.equal(mirrorAllowed(first), false)
  assert.deepEqual(events, ["archive", "list personal", "list work"])
  const second = await send("Read the second one.")
  assert.match(second.outcome!.text, /courtyard.*winter anthology/)
  assert.equal(events.at(-1), "get work booth")
  assert.equal(second.outcome!.evidence![0], first.outcome!.evidence![1])
  assert.equal(store.rows("memory-pending").length, 0)
  assert.equal(store.rows("grant").length, 0)
  assert.equal(provider.calls, 0)
  clock.advance(5 * minute + 1)
  await app.tick()
  assert.equal(app.inbox.get(first.id)?.outcome, undefined)
  assert.equal(app.inbox.get(second.id)?.outcome, undefined)
  assert.doesNotMatch(JSON.stringify(store.rows("metric")), /festival|anthology/)
  assert.match(await ask("Read the second email."), /current email list/)
  assert.equal(events.length, 4)
})
test("a reply to the list is bound to the receipt, audience, room, device, and source even after other turns", async (t) => {
  const { send, ask, box, store } = setup(t)
  let calls = 0
  const read = box.message
  box.message = async (r, s) => {
    calls++
    return read(r, s)
  }
  const first = await send("Check my inbox", { device: "my-tablet" })
  const reply = { venue: first.origin.venue, thread: first.origin.thread, message: first.origin.message }
  assert.match(first.outcome!.text, /3 matches/)
  await ask("What is 3 + 2?", { device: "my-tablet" })
  assert.match(await ask("Read the second email.", { device: "my-tablet" }), /current email list/)
  assert.match(await ask("Read the second email.", { reply, device: "other" }), /current email list/)
  assert.equal(calls, 0)
  assert.match(await ask("Read the second email.", { reply, device: "my-tablet" }), /anthology/)
  assert.equal(calls, 1)
  assert.equal(store.rows("effect").length, 0)
  await ask("Search my email for print order", {
    message: first.origin.message,
    revision: 2,
    device: "my-tablet",
  })
  assert.doesNotMatch(
    await ask("Read the second email.", { reply: { ...reply, revision: 1 }, device: "my-tablet" }),
    /anthology/,
  )
  assert.equal(calls, 1)
})
test("mailbox scope, sender search, inbox filters and missing live coverage stay distinct", async (t) => {
  const { ask, send, box, provider } = setup(t)
  assert.match(
    await ask("What was the latest email from Courtyard Press?"),
    /Showing 1 of 2 matches.*\n1\. Book festival table/,
  )
  assert.match(await ask("What did it say?"), /anthology/)
  assert.match(
    await ask("Read my latest email from Courtyard Press in my personal mailbox"),
    /Your print order[\s\S]*order slip/,
  )
  assert.match(await ask("Check my unread emails"), /1 match .*seven days.*\n1\. Book festival doors.*Unread/)
  assert.match(await ask("Search my email for bicycle helmets"), /No current matches/)
  assert.match(await ask("Find emails about festivals in my other account"), /verified mailbox/)
  const search = box.mail
  box.mail = async (a, q, s) => {
    if (a === "personal") throw Error("incomplete")
    return search(a, q, s)
  }
  const partial = await ask("Find emails about book festival")
  assert.match(
    partial,
    /1 match in the mailboxes I could check.*\n1\. Book festival table.*\n.*checking personal/,
  )
  assert.doesNotMatch(partial, /No current/)
  const latest = await send("What is the latest email from Courtyard Press?")
  assert.equal(latest.state, "failed")
  assert.doesNotMatch(latest.outcome!.text, /table|order slip|No current/)
  assert.match(await ask("Search my inbox for helmets"), /couldn’t finish checking personal/)
  assert.equal(provider.calls, 0)
})
test("an incomplete search, partial recent page and mail arriving between pages cannot appear as a complete history", async (t) => {
  const { ask, box, clock } = setup(t)
  const make = (i: number): MailHeader => ({
    account: "work",
    binding: "bound",
    id: "m" + i,
    thread: "tr",
    subject: "Map " + i,
    at: clock.now() - (i + 2) * minute,
  })
  const list = Array.from({ length: 12 }, (_, i) => make(i))
  box.mail = async (a) => (a === "work" ? list : [])
  assert.match(await ask("Search my mail for map"), /Showing 1–5 of 12.*\n1\. Map 0/)
  assert.match(await ask("Show more"), /Showing 6–10 of 12.*\n1\. Map 5/)
  list.unshift(make(-1))
  assert.match(await ask("Next page"), /list changed/)
  list.splice(0, 1)
  await ask("Find my emails about maps")
  await ask("Show the next five")
  assert.match(await ask("More"), /Showing 11–12 of 12/)
  assert.match(await ask("Older emails"), /end of the verified list/)
})
test("private email contents cannot enter a shared speaker, unconsented call, provider, alert, grant or unrelated worker", async (t) => {
  const { ask, send, world, box, provider, store } = setup(t)
  let reads = 0
  const search = box.mail
  box.mail = async (a, q, s) => {
    reads++
    return search(a, q, s)
  }
  await ask("Check my inbox", { source: "speaker", audience: "shared", venue: "fixture", consent: true })
  await ask("Check my inbox", { source: "speaker", audience: "owner", venue: "fixture", consent: false })
  await ask("Search my email for password reset")
  await ask("Search my email for sign-in links")
  await ask("Search my email for verification codes")
  assert.equal(reads, 0)
  const r = await send("Check my inbox", {
    source: "speaker",
    audience: "owner",
    venue: "fixture",
    consent: true,
  })
  assert.equal(reads, 2)
  const messages = world.transport.messages(r.id)
  assert.ok(messages.some((m) => m.origin.surface === "discord" && /festival/.test(m.text)))
  assert.ok(messages.every((m) => m.origin.surface !== "speaker" || !m.text.includes("festival")))
  for (const table of ["grant", "effect", "memory-pending", "plane-sync"])
    assert.equal(store.rows(table).length, 0, table)
  assert.equal(provider.calls, 0)
})

test("Composio requests only headers across pages. A selected MIME excerpt is bound to the exact account and thread", async () => {
  const clock = new ManualClock(),
    calls: string[] = []
  const a = message(clock, "alpha"),
    b = { ...message(clock, "bravo"), messageTimestamp: iso(clock.now() - hour) }
  let parts = [
    part("Private attachment", "text/plain", "note.txt"),
    part("Gallery directions. https://example.invalid/a @everyone"),
    part("Alternate", "text/html"),
  ]
  let id = "alpha",
    threadId = "thread",
    labelIds = ["INBOX", "UNREAD"]
  const client = composio(clock, async (url, req) => {
    const body = JSON.parse(String(req.body))
    assert.equal(req.method, "POST")
    assert.equal(body.connected_account_id, "first")
    calls.push(url.pathname)
    if (url.pathname.endsWith("/proxy")) {
      assert.equal(body.method, "GET")
      assert.equal(body.body, undefined)
      assert.equal(body.endpoint, "https://gmail.googleapis.com/gmail/v1/users/me/messages/alpha")
      assert.deepEqual(
        body.parameters.map((p: { name: string }) => p.name),
        ["format", "fields"],
      )
      return Response.json({
        status: 200,
        data: {
          id,
          threadId,
          labelIds,
          internalDate: String(clock.now() - minute),
          payload: {
            mimeType: "multipart/mixed",
            parts,
            headers: [{ name: "Subject", value: "Directions" }],
          },
        },
      })
    }
    assert.ok(url.pathname.endsWith("/GMAIL_FETCH_EMAILS"))
    assert.equal(body.arguments.include_payload, false)
    assert.equal(body.arguments.verbose, false)
    assert.equal(body.arguments.include_spam_trash, false)
    assert.equal(body.arguments.max_results, 100)
    return response({
      response_data: body.arguments.page_token
        ? { messages: [{ ...a, snippet: "omitted", body: "entire message" }] }
        : { messages: [b], nextPageToken: "page2" },
    })
  })
  const reader: MailReader = client
  const results = await reader.mail("one", "map", signal)
  assert.deepEqual(
    results.map((x) => x.id),
    ["alpha", "bravo"],
  )
  assert.equal(results[0].unread, true)
  assert.equal(results[0].state, "received")
  assert.doesNotMatch(JSON.stringify(results), /entire message|omitted/)
  assert.equal(calls.length, 2)
  const row = results[0]
  await assert.rejects(reader.message({ ...row, account: "other" }, signal))
  await assert.rejects(reader.message({ ...row, id: "../second" }, signal))
  await assert.rejects(reader.message({ ...row, binding: key("changed") }, signal))
  assert.equal(calls.length, 2)
  assert.equal(await reader.message(row, signal), "Gallery directions. [link omitted] [mention]")
  assert.equal(calls.length, 3)
  parts = [
    part(
      "<p>Road <b>closed</b>.</p><script>discard()</script><img src='https://example.invalid'>",
      "text/html",
    ),
  ]
  assert.match((await reader.message(row, signal))!, /^Road closed/)
  parts = [part("Verification code for the account")]
  assert.equal(await reader.message(row, signal), undefined)
  id = "bravo"
  await assert.rejects(reader.message(row, signal))
  id = "alpha"
  threadId = "another"
  await assert.rejects(reader.message(row, signal))
  threadId = "thread"
  labelIds = ["TRASH"]
  await assert.rejects(reader.message(row, signal))
  client.accounts.messageBody = false
  await assert.rejects(reader.message(row, signal))
})
test("malformed pagination, conflicting messages, unsafe content and future timestamps fail closed", async () => {
  const clock = new ManualClock()
  let page: unknown
  const r = message(clock, "alpha")
  const client = composio(clock, async () => response(page))
  for (page of [
    {},
    { messages: [r], nextPageToken: 1 },
    { messages: [r], next_page_token: "repeated" },
    { messages: [r, r] },
    { messages: [{ ...r, internalDate: clock.now() + 1 }] },
    { messages: [{ ...r, messageTimestamp: "unknown" }] },
  ]) {
    await assert.rejects(client.mail("one", "query", signal))
  }
  page = {
    messages: [
      { ...r, subject: "Verification code", sender: "Private sender" },
      { ...r, messageId: "b", labelIds: ["TRASH"] },
    ],
  }
  const safe = await client.mail("one", "query", signal)
  assert.equal(safe.length, 1)
  assert.equal(safe[0].restricted, true)
  assert.doesNotMatch(JSON.stringify(safe), /Private sender|Verification/)
  for (const term of [
    "one-time passcode",
    "magic link",
    "recovery key",
    "private key",
    "authorization token",
  ]) {
    assert.ok(mailSensitive(term))
    await assert.rejects(client.mail("one", term, signal))
  }
})
test("the registered mail tool counts every page, projects limited headers and rejects a changed snapshot on continuation", async (t) => {
  const { clock, app, world, store } = setup(t)
  const rows = Array.from({ length: 36 }, (_, i) => ({
    ...message(clock, "m" + i),
    subject: "Title " + i,
    messageTimestamp: iso(clock.now() - (i + 1) * minute),
    snippet: "raw preview",
  }))
  const client = composio(clock, async (_, req) => {
    const { arguments: args } = JSON.parse(String(req.body))
    return response(
      args.page_token
        ? { messages: rows.slice(18) }
        : { messages: rows.slice(0, 18), nextPageToken: "second" },
    )
  })
  const registry = new Registry(store)
  knowledge(registry, new Manuals(), { mail: client })
  const job = app.inbox.get(app.accept(world.turn("Check my email for the time")).request)!
  const ctx: Context = {
    runtime: app,
    run: job,
    fence: app.inbox.claim(job, hour)!,
    signal,
    turn: app.inbox.source(job)!,
  }
  const dispatch = (more: object = {}) =>
    registry.dispatch("mail", { account: "one", query: "map", ...more }, ctx, {
      allowed: new Set(["mail"]),
      model: "astra",
      audience: "owner",
      surface: "discord",
    })
  const first = await dispatch(),
    page = JSON.parse(first.observation)
  assert.equal(first.state, "success")
  assert.equal(page.total, 36)
  assert.equal(page.next, 20)
  assert.equal(page.rows.length, 20)
  assert.doesNotMatch(first.observation, /raw preview|messageId|labelIds|connected_account_id/)
  assert.equal(app.inbox.get(job.id)?.payload?.privateReading, true)
  assert.equal((await dispatch({ offset: page.next })).state, "conflict")
  const next = { offset: page.next, snapshot: page.snapshot }
  const second = JSON.parse((await dispatch(next)).observation)
  assert.equal(second.rows.length, 16)
  assert.equal(second.next, undefined)
  assert.equal(new Set([...second.rows, ...page.rows].map((r) => r.ref)).size, 36)
  rows[0].subject = "Changed"
  assert.equal((await dispatch(next)).state, "conflict")
})

test("periods use the owner’s local midnight. Exact sender addresses do not trust the display name", async (t) => {
  const { clock, ask, box, install } = setup(t)
  assert.match(await ask("Check my inbox today"), /2 matches in inbox mail today/)
  assert.match(await ask("Check my unread email yesterday"), /No current matches/)
  const queries: string[] = []
  const normal = message(clock, "letter")
  const sunday = "2026-03-08T18:00:00Z"
  clock.value = Date.parse(sunday)
  const localMidnight = Date.parse("2026-03-08T06:00:00Z")
  const letters = [
    { ...normal, sender: "Staff <host@example.invalid>", internalDate: localMidnight },
    {
      ...normal,
      sender: "host@example.invalid <other@example.invalid>",
      internalDate: clock.now() - minute,
      subject: "Look alike",
      messageId: "second",
    },
    {
      ...normal,
      sender: "Staff <host@example.invalid>",
      internalDate: localMidnight - 1,
      subject: "Yesterday",
      messageId: "before",
    },
  ]
  const client = composio(clock, async (_, req) => {
    queries.push(JSON.parse(String(req.body)).arguments.query)
    return response({ messages: letters })
  })
  install.wiring.sampleMail = client
  const found = await ask("Find emails from host@example.invalid today in my one account")
  assert.match(found, /1 match today in one.*\n1\. Directions/)
  assert.doesNotMatch(found, /Yesterday|Look alike/)
  assert.deepEqual(queries, [
    'from:"host@example.invalid" -in:drafts after:' +
      String(localMidnight / 1000 - 1) +
      " before:" +
      String(localMidnight / 1000 + 23 * 3600),
  ])
  install.wiring.sampleMail = box
})
test("a recent archive hint cannot substitute for the current message or reveal content when a source is empty", async (t) => {
  const { ask, clock, memory } = setup(t)
  await memory.write(
    {
      id: "old",
      channel: "email.message",
      observed: clock.now() - minute,
      known: clock.now(),
      actor: "person",
      thread: "mail",
      version: 1,
      visibility: "private",
      confidence: 1,
      kind: "note",
      content: "Parcel collection at the back door",
    },
    "old",
  )
  const answer = await ask("Find my emails about parcel")
  assert.match(answer, /No current matches.*archive had a possible match/)
  assert.doesNotMatch(answer, /back door/)
})
