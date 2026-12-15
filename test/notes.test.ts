import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fixture } from "../src/fixture/app.ts"
import { ManualClock, key, minute } from "../src/core/util.ts"
import type { MemoryRecord } from "../src/memory/service.ts"
import type { Delivery, Input, Run } from "../src/core/types.ts"
import { Sessions } from "../src/providers/context.ts"

const note = "Remember that the camp chairs are behind the freezer."
const recall = "Where did I say the camp chairs were?"
function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "notes-")),
    clock = new ManualClock()
  let f = fixture(root, { clock })
  t.after(() => {
    f.close()
    rmSync(root, { recursive: true, force: true })
  })
  const ask = async (text: string, extra: Partial<Input> = {}) => {
    clock.advance(150)
    return f.app.receive(f.world.turn(text, extra))
  }
  const reply = (r: Run) => {
    const letter = f.world.transport
      .messages(r.id)
      .filter((m) => m.kind === "answer" && m.revision === r.revision)
      .at(-1)!
    const d = f.world.db.get<{ delivery: Delivery }>("delivered", letter.id)!.delivery
    return { message: d.remote, venue: r.origin.venue, thread: r.origin.thread, revision: r.revision }
  }
  const notes = () =>
    f.world.db
      .rows<MemoryRecord>("memory")
      .map((r) => r.data)
      .filter((r) => r.channel === "attache.notes" && r.kind === "note")
  return {
    ask,
    reply,
    notes,
    clock,
    get f() {
      return f
    },
    restart() {
      f.close()
      f = fixture(root, { clock })
    },
  }
}

test("read a verified original note, follow its source, correct the location and retire it without reviving the transcript", async (t) => {
  const l = setup(t)
  const saved = await l.ask(note)
  assert.equal(saved.state, "done")
  const first = l.notes()[0],
    reference = l.f.install.memory.reference(first, saved.session, l.clock.now())
  await l.f.install.poll()
  l.restart()
  const a = await l.ask(recall)
  assert.match(a.outcome!.text, /behind the freezer/)
  const date = await l.ask("When did I save that?")
  assert.match(date.outcome!.text, /Dec 11, 2026/)
  const correction = await l.ask("Actually, they’re in the side closet.")
  assert.equal(correction.id, date.id)
  assert.equal(correction.revision, 2)
  assert.match(correction.outcome!.text, /updated/)
  assert.equal(l.notes()[1].content, "the camp chairs are in the side closet.")
  assert.equal(l.notes()[1].version, 2)
  assert.equal(l.f.store.get("source-view", reference), undefined)
  const after = await l.ask("Show my saved note about the camp chairs.")
  assert.match(after.outcome!.text, /side closet/)
  const edited = await l.ask("Change that note to The camp chairs are in the van.")
  assert.equal(edited.state, "done")
  assert.equal(l.notes().at(-1)?.version, 3)
  await l.f.install.poll()
  const history = new Sessions(l.f.store).tail(saved.session, 30)
  assert.ok(!history.some((e) => /freezer|side closet/.test(e.content)))
  const removal = await l.ask("Forget that note.")
  assert.equal(removal.state, "done")
  await l.f.install.poll()
  assert.equal(l.notes().at(-1)!.deleted, true)
  const found = await l.f.install.memory.find({ query: "chairs", asOf: l.clock.now() })
  assert.ok(!found.rows.some((r) => /freezer|side closet|van/.test(r.content)))
  assert.equal((await l.ask("Show my saved note about camp chairs.")).state, "failed")
  assert.equal(l.f.provider.calls, 0)
})

test("exact note replies survive unrelated turns but older, unverified, remote and expired references cannot edit", async (t) => {
  const l = setup(t)
  const first = await l.ask(note),
    reply = l.reply(first)
  await l.ask("2 + 4?")
  const change = "Change that note to The camp chairs are in the garage."
  for (const extra of [
    {},
    { reply, thread: "another" },
    { reply: { ...reply, revision: 3 } },
    { reply: { ...reply, message: "different" } },
  ]) {
    const r = await l.ask(change, extra)
    assert.equal(r.state, "failed")
  }
  const edited = await l.ask(change, { reply })
  assert.equal(edited.state, "done")
  assert.equal((await l.ask("Forget that note.", { reply })).state, "failed")
  assert.equal(l.notes().length, 2)
  l.clock.advance(6 * minute)
  assert.equal((await l.ask("Forget that note.", { reply: l.reply(edited) })).state, "failed")
  assert.equal(l.notes().length, 2)
})

test("ambiguous matches, unverified authors and unconsented or shared rooms cannot disclose or change a note", async (t) => {
  const l = setup(t)
  await l.ask(note)
  await l.ask("Remember that the spare camp chairs are at the cabin.")
  const r = await l.ask(recall)
  assert.equal(r.state, "failed")
  assert.doesNotMatch(r.outcome!.text, /freezer|cabin/)
  for (const extra of [{ audience: "shared" as const }, { source: "glasses" as const, consent: false }]) {
    const response = await l.ask("Show my note about spare camp chairs", extra)
    assert.equal(response.state, "failed")
    assert.doesNotMatch(response.outcome!.text, /cabin/)
    await l.ask("Remember that the bags are in the car.", extra)
  }
  await l.ask("Remember the password for the safe.")
  assert.equal(l.notes().length, 2)
  const fake = { ...l.notes()[1], actor: "another", version: 2 }
  l.f.world.db.add("memory", key("unattributed"), fake, { group: key(fake.channel, fake.id) })
  const view = await l.ask("Show my note about spare camp chairs.")
  assert.equal(view.state, "failed")
  assert.doesNotMatch(view.outcome!.text, /cabin/)
})

test("a pending revision suppresses old evidence through an outage and later replays in order", async (t) => {
  const l = setup(t)
  const r = await l.ask(note)
  const initial = l.notes()[0]
  const write = l.f.memory.write.bind(l.f.memory)
  l.f.memory.write = async () => {
    throw new Error("ingestion disconnected")
  }
  const pending = await l.ask("Change that note to The camp chairs are in the tent.", { reply: l.reply(r) })
  assert.equal(pending.state, "failed")
  assert.match(pending.outcome!.text, /locally/)
  const reading = await l.f.install.memory.find({
    query: "chairs",
    channels: [initial.channel],
    asOf: l.clock.now(),
  })
  assert.equal(reading.rows.length, 0)
  assert.equal(
    (
      await l.f.install.memory.find({
        query: "chairs",
        channels: [initial.channel],
        asOf: initial.known,
        historical: true,
      })
    ).rows[0].content,
    initial.content,
  )
  l.f.memory.write = write
  l.restart()
  await l.f.install.poll(true)
  assert.match((await l.ask(recall)).outcome!.text, /tent/)
  assert.equal(l.notes().length, 2)
})

test("changing a message cannot overwrite a more recent explicit edit or turn a hypothetical into a saved location", async (t) => {
  const l = setup(t)
  const save = await l.ask(note)
  assert.equal((await l.ask("Actually, they might be in the garage.")).state, "failed")
  assert.equal(l.notes().length, 1)
  await l.ask(recall)
  await l.ask("Change that note to The camp chairs are in the attic.")
  assert.equal(l.notes().length, 2)
  const changed = await l.ask("Remember that the camp chairs are on the porch.", {
    message: save.origin.message,
    revision: 2,
  })
  assert.equal(changed.state, "failed")
  assert.equal(l.notes().length, 2)
})
