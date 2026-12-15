import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { ManualClock, minute, iso, sha, key } from "../src/core/util.ts"
import { ConfirmationChecks, confirmationBinding } from "../src/adapters/resolutions.ts"
import { projectRow, readProjection } from "../src/adapters/lenses.ts"
import { Http } from "../src/adapters/http.ts"
import type { Composio } from "../src/adapters/communication.ts"
import { fixture } from "../src/fixture/app.ts"
import { exampleSite } from "../src/fixture/site.ts"
import { Interchange } from "../src/ops/interchange.ts"
import { parseSite } from "../src/ops/site.ts"
import type { Commitment } from "../src/work/intake.ts"
import type { Client } from "../src/surfaces/jobs.ts"
import { lensRow } from "./helpers/lenses.ts"

const chats = [
  { channel: "chat.sms", thread: "beeper:local", plugin: "beeper" },
  { channel: "email.imap", thread: "letters", plugin: "imap" },
]
const config = { ownerHandle: "artist", people: [{ person: "supplier", handle: "merchant", threads: chats }] }
const client: Client = { id: "resolver", role: "source", project: "resolution.check", environment: "test" }

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "attache-proof-")),
    clock = new ManualClock(),
    now = clock.now()
  const c: Commitment = {
    source: "sms",
    ref: "private-source",
    actor: "fixture:owner",
    principal: "fixture:owner",
    version: 1,
    known: now - 4 * minute,
    observed: now - 5 * minute,
    accepted: true,
    confidence: 1,
    counterparty: "supplier",
    topic: "print",
    occasion: "studio",
    action: "Get the print size",
    waitingOn: "supplier",
    acceptance: "I’ll ask about paper width.",
    due: now + minute,
    remind: true,
  }
  const native = {
    id: 92,
    version: 1,
    channel: "chat.sms",
    thread_external_id: "beeper:local",
    person_handle: "merchant",
    happened_at: iso(now - minute),
    ingested_at: iso(now - minute + 1),
    content: "I checked. It’s eleven inches.",
    ignored: null,
    deleted: null,
    conversation: "dm",
    precision: "exact",
    direction: "incoming",
  }
  const answer = {
    id: native.id,
    version: 1,
    digest: sha(native.content),
    kind: "answered",
    explicit: true,
    quoted: false,
  }
  const data = {
    rows: [] as object[],
    onRead: () => {},
    reads: 0,
    truncated: false,
    catalog: chats.map((x) => ({ name: x.channel, plugin: x.plugin, record_kind: "life_event" })),
  }
  const api = new Http("https://source.invalid", undefined, async (url, ops) => {
    if (url.pathname === "/v1/channels") return Response.json(data.catalog)
    assert.equal(url.pathname, "/v1/sql")
    const { statement, row_cap } = JSON.parse(String(ops.body))
    assert.equal(row_cap, 201)
    assert.match(statement, /FROM api.messages WHERE/)
    assert.match(statement, /thread_external_id='beeper:local'/)
    assert.match(statement, /thread_external_id='letters'/)
    assert.doesNotMatch(statement, /private-source|studio|supplier|paper width|payload/)
    data.reads++
    data.onRead()
    return Response.json({ rows: data.rows, truncated: data.truncated })
  })
  function open() {
    const f = fixture(root, { clock }),
      hub = new Interchange(f.store, {} as Composio, {}, f.app.settings.profile.timeZone)
    hub.confirmations = new ConfirmationChecks(f.store, api, config, client.id)
    f.install.intake.check = hub.resolve
    const post = hub.bind(f.install)
    return { ...f, hub, post }
  }
  let f = open()
  t.after(() => {
    f.close()
    rmSync(root, { recursive: true, force: true })
  })
  function restart() {
    f.close()
    f = open()
  }
  const add = (p: Partial<Commitment> = {}) => f.install.intake.add({ ...c, ...p })
  const pending = async (fields: object = {}, who = client) =>
    (await f.post("/v1/resolutions/pending", { version: 1, ...fields }, who)) as ReturnType<
      ConfirmationChecks["pending"]
    >
  const submit = (proof: object, who = client) => f.post("/v1/resolutions/checked", proof, who)
  const report = async (rows: object[] = []) => {
    const [item] = (await pending()).items
    const through = clock.now()
    return {
      version: 1,
      request: item.request,
      revision: item.revision,
      through,
      rows,
      coverage: item.feeds.map((feed) => ({ feed, from: item.from, through, complete: true })),
    }
  }
  return {
    get f() {
      return f
    },
    restart,
    c,
    clock,
    data,
    native,
    answer,
    add,
    pending,
    submit,
    report,
  }
}

test("only the named resolver sees configured open subjects and the read never exports action, acceptance, transcript, account or thread", async (t) => {
  const l = setup(t)
  const { add, pending, submit, data, c, report } = l
  const a = add()
  const b = add({ ref: "second", occasion: "travel" })
  add({ ref: "excluded", counterparty: "passerby", waitingOn: "fixture:owner" })
  add({ ref: "declined", accepted: false })
  for (const alt of [
    { id: "different" },
    { role: "owner" as const },
    { project: "resolution" },
    { project: "sms" },
  ]) {
    await assert.rejects(pending({}, { ...client, ...alt }))
    await assert.rejects(submit({}, { ...client, ...alt }))
  }
  const page1 = await pending({ limit: 1 })
  assert.equal(page1.items.length, 1)
  assert.equal(page1.items[0].request, a)
  assert.equal(page1.items[0].waitingOn, "contact")
  assert.equal(page1.items[0].feeds.length, 2)
  assert.ok(page1.after)
  const page2 = await pending({ limit: 1, after: page1.after })
  assert.equal(page2.items[0].request, b)
  assert.equal((await pending()).items.length, 2)
  assert.doesNotMatch(
    JSON.stringify(await pending()),
    /private-source|paper width|print size|passerby|beeper|letters|owner|merchant|chat\.sms/,
  )
  assert.equal(l.f.world.board.creates, 0)
  assert.equal(data.reads, 0)
  const stale = await report()
  add({ version: 2, accepted: false })
  assert.equal((await pending()).items.length, 1)
  await assert.rejects(submit(stale))
  await assert.rejects(
    l.f.post(
      "/v1/resolutions",
      {
        counterparty: c.counterparty,
        topic: c.topic,
        occasion: c.occasion,
        through: l.clock.now(),
        complete: true,
        rows: [],
      },
      { ...client, project: "resolution" },
    ),
  )
  assert.equal(data.reads, 0)
})

test("one complete check persists through restart and a second check closes the original item with independently read evidence", async (t) => {
  const l = setup(t)
  const { add, pending, report, submit, clock, data, native, answer } = l
  const id = add()!
  await l.f.install.intake.poll()
  assert.equal(l.f.world.board.creates, 0)
  const before = await report()
  await submit(before)
  l.restart()
  await submit(before)
  assert.equal(data.reads, 1)
  await l.f.install.intake.poll()
  assert.equal(l.f.world.board.creates, 1)
  assert.equal(l.f.app.inbox.get(id)?.state, "waiting")
  clock.advance(minute)
  data.rows = [native]
  await l.f.install.intake.poll()
  assert.equal(l.f.world.transport.sends, 0)
  assert.equal(l.f.app.inbox.get(id)?.state, "waiting")
  const settled = await report([answer])
  await submit(settled)
  await assert.rejects(submit({ ...settled, rows: [{ ...answer, kind: "unrelated" }] }))
  l.restart()
  await l.f.install.intake.poll()
  const reads = data.reads
  await submit(settled)
  assert.equal(data.reads, reads)
  assert.equal(l.f.app.inbox.get(id)?.state, "done")
  assert.equal(l.f.world.board.items().length, 1)
  assert.equal(l.f.world.board.items()[0].projection.state, "done")
  assert.equal(l.f.world.transport.sends, 0)
  assert.equal((await pending()).items.length, 0)
  for (const bucket of ["confirmation", "confirmation-receipt", "intake", "plane-sync"])
    assert.doesNotMatch(JSON.stringify(l.f.store.rows(bucket)), /eleven inches|merchant|beeper:local|letters/)
  clock.advance(6 * minute)
  l.f.store.maintain()
  assert.equal(l.f.store.rows("confirmation").length, 0)
  assert.equal(l.f.store.rows("confirmation-receipt").length, 0)
  await assert.rejects(submit(settled))
})

test("a missing account, wrong identity, incomplete scan or a loose interpretation cannot close an accepted promise", async (t) => {
  const { add, report, submit, answer, native, data, f } = setup(t)
  add()
  const proof = await report([answer])
  data.rows = [native]
  for (const record of [
    { ...proof, coverage: proof.coverage.slice(1) },
    { ...proof, coverage: [proof.coverage[0], proof.coverage[0]] },
    { ...proof, coverage: proof.coverage.map((x) => ({ ...x, from: x.from + 1 })) },
    { ...proof, rows: [] },
    { ...proof, rows: [answer, answer] },
    ...[{ version: 2 }, { quoted: true }, { explicit: false }, { digest: sha("wrong") }, { id: 2 }].map(
      (x) => ({ ...proof, rows: [{ ...answer, ...x }] }),
    ),
  ])
    await assert.rejects(submit(record))
  for (const change of [
    { content: "Changed reply" },
    { person_handle: "someone-else" },
    { version: 2 },
    { channel: "chat.other" },
    { thread_external_id: "other" },
    { direction: "outgoing" },
    { direction: null },
    { ignored: "withdrawn" },
    { deleted: "true" },
    { conversation: "group_dm" },
    { precision: "inferred" },
    { happened_at: iso(proof.coverage[0].from) },
    { person_handle: "artist", direction: "outgoing" },
    { ingested_at: iso(proof.through + 1) },
  ]) {
    data.rows = [{ ...native, ...change }]
    await assert.rejects(submit(proof))
  }
  data.rows = [native, native]
  await assert.rejects(submit(proof))
  data.rows = [native]
  data.truncated = true
  await assert.rejects(submit(proof))
  data.truncated = false
  data.catalog[0].plugin = "changed"
  await assert.rejects(submit(proof))
  assert.equal(f.store.rows("confirmation").length, 0)
  assert.equal(f.world.board.creates, 0)
})

test("a later edit discovered after checking, or an interrupted acceptance during the query, invalidates the check", async (t) => {
  const l = setup(t)
  const { add, data, native, clock, report, submit, answer } = l
  const id = add()!
  data.rows = [native]
  const a = await report([answer])
  await submit(a)
  data.rows = [{ ...native, version: 2, content: "Still checking." }]
  l.restart()
  await l.f.install.intake.poll()
  assert.equal(l.f.app.inbox.get(id), undefined)
  clock.advance(2 * minute)
  data.rows = [native]
  const b = await report([answer])
  data.onRead = () => {
    add({ version: 2, known: clock.now(), observed: clock.now(), action: "Check a new dimension" })
  }
  await assert.rejects(submit(b))
  await l.f.install.intake.poll()
  assert.equal(l.f.world.transport.sends, 0)
  assert.equal(l.f.world.board.creates, 0)
  assert.notEqual((await l.pending()).items[0].revision, b.revision)
  clock.advance(6 * minute)
  await assert.rejects(submit(await report([answer])))
})

test("the optional source requires an exact installation, unique named people and distinct threads", () => {
  const raw = exampleSite()
  const site = {
    ...raw,
    confirmations: config,
    clients: raw.clients.map((c) => (c.role === "source" ? { ...c, project: "resolution.check" } : c)),
  }
  assert.equal(parseSite(site).confirmations?.people.length, 1)
  assert.throws(() => parseSite({ ...site, clients: raw.clients }))
  assert.throws(() => parseSite({ ...site, confirmations: undefined }))
  for (const change of [
    { person: "supplier" },
    { handle: "merchant" },
    { handle: "artist" },
    { threads: chats },
  ]) {
    assert.equal(
      confirmationBinding.safeParse({
        ...config,
        people: [
          ...config.people,
          {
            person: "unrelated",
            handle: "unrelated",
            threads: [{ ...chats[0], thread: "other" }],
            ...change,
          },
        ],
      }).success,
      false,
    )
  }
  assert.throws(() =>
    confirmationBinding.parse({
      ...config,
      people: [{ ...config.people[0], threads: [{ ...chats[0], thread: "unsupported'input" }] }],
    }),
  )
})

test("typed lenses unwrap the JSON record and preserve the independent revision and time of the table row", async () => {
  const at = Date.now()
  const value = { id: "example", version: 2, known: at - 1 }
  const row = lensRow("people", "contact", value, at)
  const result = projectRow("people", "contact", row)
  assert.equal(result.id, 1)
  assert.equal(result.version, 7)
  assert.equal(result.available, at)
  assert.deepEqual(result.value, value)
  for (const bad of [
    { table_name: "other" },
    { unsupported: true },
    { generated: false },
    { row_status: "retracted" },
    { superseded_by: 2 },
    { confidence: 0.4 },
    { source_message_ids: [] },
    { source_message_ids: [2, 2] },
    { record: { ...row.record, value: { id: "other" } } },
    { data: { ...row.data, subject: "other" } },
    { created_at: iso(at + 1) },
  ]) {
    assert.throws(() => projectRow("people", "contact", { ...row, ...bad }))
  }
  assert.throws(() => projectRow("people", "guest", row))
  assert.throws(() => projectRow("people", "contact", value))
  for (const rows of [
    [row, row],
    [row, { ...row, id: 2 }],
    [row, { ...row, subject: "different" }],
  ]) {
    await assert.rejects(
      readProjection(
        { lens: async () => ({ rows, row_count: rows.length }) },
        "people",
        "contact",
        new AbortController().signal,
      ),
    )
  }
  assert.equal(key(value), key(result.value))
})
