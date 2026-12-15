import assert from "node:assert/strict"
import { test } from "node:test"
import {
  channelDeclaration,
  channelPlan,
  provisionChannels,
  readChannels,
  memoryChannels,
} from "../src/adapters/channels.ts"
import { Http } from "../src/adapters/http.ts"
import { MemoryStore } from "../src/adapters/memory-store.ts"
import { key } from "../src/core/util.ts"

const signal = new AbortController().signal
const destination = key("disposable")
const first = channelDeclaration(memoryChannels[0])
function lab() {
  const rows: unknown[] = []
  const calls: string[] = []
  const effects = { dropNext: false, noStore: false, changeOnLogin: false }
  const read = new Http("https://read.invalid", undefined, async (url, init) => {
    assert.equal(url.pathname, "/v1/channels")
    assert.equal(init.method, "GET")
    return Response.json(rows)
  })
  const write = new Http(
    "https://ingest.invalid",
    async () => {
      if (effects.changeOnLogin) rows.push({ ...first, plugin: "foreign" })
      return {}
    },
    async (url, init) => {
      assert.equal(url.pathname, "/v1/channels")
      assert.equal(init.method, "POST")
      const body = JSON.parse(String(init.body))
      calls.push(body.name)
      if (!effects.noStore) rows.push(body)
      if (effects.dropNext) {
        effects.dropNext = false
        throw Error("Lost response")
      }
      return Response.json({ name: body.name })
    },
  )
  const inspect = async () => channelPlan(await readChannels(read, signal), destination)
  return {
    rows,
    calls,
    effects,
    inspect,
    apply: (sig: string) => provisionChannels(read, write, destination, sig, signal),
  }
}
test("an inspected plan installs only missing channels and reconciles a dropped registration response", async () => {
  const { rows, calls, effects, inspect, apply } = lab()
  rows.push(first, { name: "unrelated", fields: [{ label: "other data" }] })
  const plan = await inspect()
  assert.equal(plan.blocked, false)
  assert.equal(plan.channels.filter((c) => c.state === "missing").length, 5)
  await assert.rejects(apply(channelPlan([first], "different installation").digest))
  effects.dropNext = true
  const ready = await apply(plan.digest)
  assert.ok(ready.channels.every((c) => c.state === "ready"))
  await assert.rejects(apply(plan.digest))
  await apply(ready.digest)
  assert.deepEqual(calls, memoryChannels.slice(1))
})
test("duplicate, foreign, external and incompatible declarations block the whole plan before the first write", async () => {
  for (const existing of [
    [first, first],
    [{ ...first, plugin: "another" }],
    [{ ...first, is_outside: true }],
    [{ ...first, record_kind: "reference" }],
    [{ ...first, fields: [{ name: "attache", type: "json" }] }],
    [{ ...first, fields: [...first.fields, ...first.fields] }],
  ]) {
    const { rows, inspect, apply, calls } = lab()
    rows.push(...existing)
    const plan = await inspect()
    assert.equal(plan.blocked, true)
    await assert.rejects(apply(plan.digest))
    assert.equal(calls.length, 0)
  }
})
test("changes after inspection or during login cannot replace a channel, and HTTP 200 is insufficient", async () => {
  for (const scenario of ["after", "during", "empty"]) {
    const { rows, calls, effects, inspect, apply } = lab()
    const before = await inspect()
    if (scenario === "after") rows.push(first)
    if (scenario === "during") effects.changeOnLogin = true
    if (scenario === "empty") effects.noStore = true
    await assert.rejects(apply(before.digest))
    assert.deepEqual(calls, scenario === "empty" ? [first.name] : [])
  }
})
test("version and record kind are checked before ingestion and before a record can become owner evidence", async () => {
  let writes = 0
  const note = {
    channel: "attache.notes",
    thread: "test",
    id: "n",
    kind: "note" as const,
    actor: "owner",
    content: "Sample",
    known: 1,
    observed: 1,
    version: 1,
    confidence: 1,
    visibility: "private" as const,
  }
  let schema = 1,
    kind = "note"
  const client = new Http("https://service.invalid", undefined, async (url) => {
    if (url.pathname !== "/v1/sql") writes++
    return Response.json({
      rows: [
        {
          id: 12,
          version: 1,
          external_id: note.id,
          channel: note.channel,
          thread_external_id: note.thread,
          happened_at: new Date(1).toISOString(),
          ingested_at: new Date(1).toISOString(),
          content: note.content,
          fields: {
            attache: { schema, revision: 1, actor: "owner", visibility: "private", confidence: 1, kind },
          },
        },
      ],
    })
  })
  const tl = new MemoryStore(client, client)
  await assert.rejects(tl.write({ ...note, kind: "owner" }, "attempt", signal))
  await assert.rejects(tl.write({ ...note, version: 0 }, "attempt", signal))
  assert.equal(writes, 0)
  assert.equal((await tl.read(note.channel, note.id, signal))?.kind, "note")
  kind = "owner"
  await assert.rejects(tl.read(note.channel, note.id, signal))
  schema = 2
  kind = "note"
  await assert.rejects(tl.read(note.channel, note.id, signal))
})
