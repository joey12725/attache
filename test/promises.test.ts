import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { Input } from "../src/core/types.ts"
import { ManualClock, hour, minute, day } from "../src/core/util.ts"
import { fixture } from "../src/fixture/app.ts"
import type { Commitment, Resolution } from "../src/work/intake.ts"

function scene(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "attache-promises-"))
  const clock = new ManualClock(),
    now = clock.now()
  const lab = fixture(root, { clock, auto: false })
  t.after(() => {
    lab.close()
    rmSync(root, { recursive: true, force: true })
  })
  const { app, install, world } = lab
  const owner = app.settings.profile.principalRef
  const rows: Resolution[] = []
  install.intake.check = async () => ({ through: clock.now(), complete: true, rows })
  const action: Commitment = {
    principal: owner,
    actor: owner,
    counterparty: "Rae",
    version: 1,
    known: now - minute,
    ref: "recording",
    source: "wave",
    observed: now - day,
    action: "Pick up the photos",
    due: now + hour,
    acceptance: "I'll pick up the prints by ten.",
    accepted: true,
    topic: "photos",
    occasion: "holiday",
    waitingOn: owner,
    confidence: 0.98,
  }
  const reply: Commitment = {
    ...action,
    ref: "sms",
    source: "sms",
    action: "Get a head count",
    topic: "rsvp",
    acceptance: "I'll check who's coming.",
    counterparty: "Quinn",
    waitingOn: "Quinn",
    due: now + 2 * hour,
  }
  const ask = (q: string, opts: Partial<Input> = {}) => app.receive(world.turn(q, opts))
  const load = async (...items: Commitment[]) => {
    const ids = items.map((item) => install.intake.add(item)!)
    await install.intake.poll()
    return ids
  }
  return { ...lab, ask, load, action, reply, rows, clock }
}
test("the owner can separate their part from someone else's, check the original words, then close just that item", async (t) => {
  const { ask, load, action, reply, app, world, provider } = scene(t)
  const [other, mine] = await load(reply, action)
  const waiting = await ask("Who am I still waiting on?")
  assert.match(waiting.outcome!.text, /1\. Get a head count · waiting on Quinn.*11:00 AM CST.*LAB-1/)
  assert.doesNotMatch(waiting.outcome!.text, /prints|Pick up|LAB-2/)
  const myPart = await ask("What do I still owe people?")
  assert.match(myPart.outcome!.text, /1\. Pick up the photos · your move.*10:00 AM CST.*LAB-2/)
  assert.doesNotMatch(myPart.outcome!.text, /Quinn|prints|LAB-1/)
  const both = await ask("Show me my open promises.")
  assert.match(both.outcome!.text, /1\. Pick up.*LAB-2.*\n2\. Get a head count.*LAB-1/)
  const proof = await ask("Why is the first one on my list?")
  assert.match(proof.outcome!.text, /You said “I'll pick up the prints by ten\.” in Wave on/)
  assert.equal(proof.outcome!.private, true)
  assert.match(proof.outcome!.url!, /LAB-2/)
  assert.equal(app.inbox.get(mine)?.state, "waiting")
  const done = await ask("I finished that one.")
  assert.match(done.outcome!.text, /Completed LAB-2/)
  assert.equal(app.inbox.get(mine)?.state, "done")
  assert.equal(app.inbox.get(other)?.state, "waiting")
  assert.doesNotMatch((await ask("What have I promised?")).outcome!.text, /photos|LAB-2/)
  assert.equal(world.board.creates, 2)
  assert.equal(provider.calls, 0)
})

test("a later reply or missing resolver prevents an old promise from passing as still open", async (t) => {
  const { ask, load, action, reply, install, rows, clock, app } = scene(t)
  const [other] = await load(reply, action)
  clock.advance(minute)
  rows.push({
    ref: "response",
    topic: reply.topic,
    occasion: reply.occasion,
    actor: "Quinn",
    kind: "answered",
    observed: clock.now(),
    known: clock.now(),
    verified: true,
  })
  const current = await ask("What promises are still open?")
  assert.match(current.outcome!.text, /Pick up the photos/)
  assert.doesNotMatch(current.outcome!.text, /Quinn|head count/)
  assert.equal(app.inbox.get(other)?.state, "waiting")
  install.intake.check = async () => ({ through: clock.now() - 6 * minute, rows: [], complete: true })
  assert.doesNotMatch((await ask("What did I say about that one?")).outcome!.text, /prints/)
  assert.match((await ask("What am I on the hook for?")).outcome!.text, /couldn’t verify the full list/)
  install.intake.check = async () => ({ through: clock.now(), rows: [], complete: false })
  const view = await ask("Show my commitments.")
  assert.match(view.outcome!.text, /couldn’t verify/)
  assert.doesNotMatch(view.outcome!.text, /photos|Quinn|head count|any verified open promises/)
})

test("a commitment explanation requires a current private list on the same device and no attachment", async (t) => {
  const { load, ask, action, world, clock, store, install } = scene(t)
  await load(action)
  let checks = 0
  const real = install.intake.check
  install.intake.check = (c, s) => {
    checks++
    return real(c, s)
  }
  for (const opts of [
    { source: "speaker", room: "Kitchen", audience: "shared" },
    { source: "glasses", audience: "owner", consent: false },
    { audience: "shared", venue: "club" },
  ] as const) {
    const result = await ask("What have I committed to?", opts)
    assert.equal(result.state, "failed")
    assert.doesNotMatch(JSON.stringify(world.transport.messages(result.id)), /prints|photos|Rae/)
  }
  assert.equal(checks, 0)
  await ask("What’s waiting on me?", { device: "desk" })
  const mismatch = await ask("What did I say about the first task?", { device: "different" })
  assert.doesNotMatch(mismatch.outcome?.text ?? "", /prints/)
  const list = await ask("Show my promises")
  const why = await ask("What did I say about the first task?")
  assert.match(why.outcome!.text, /prints by ten/)
  assert.ok(why.payload?.privateReading)
  clock.advance(6 * minute)
  await install.poll()
  for (const id of [why.id, list.id]) {
    const r = store.get("run", id)
    assert.doesNotMatch(JSON.stringify(r), /prints|photos/)
  }
  assert.doesNotMatch((await ask("Why is that task on my list?")).outcome!.text, /prints/)
})

test("an unresolved delivery cannot expose a promise after a reply arrived or a new item invalidated an empty result", async (t) => {
  const { app, ask, load, action, reply, clock, world, install } = scene(t)
  const [id] = await load(action)
  world.transport.drop = 1
  const answer = await ask("What's waiting on me?")
  assert.equal(answer.state, "delivering")
  install.intake.invalidate(id)
  clock.advance(minute)
  await app.tick(true)
  const messages = world.transport.messages(answer.id)
  assert.equal(messages.length, 1)
  assert.doesNotMatch(messages[0].text, /photos|prints|Rae/)
  world.transport.drop = 1
  const empty = await ask("Who am I waiting on?")
  assert.equal(empty.state, "delivering")
  await load(reply)
  clock.advance(minute)
  await app.tick(true)
  assert.match(world.transport.messages(empty.id)[0].text, /changed/)
})

test("an authenticated personal voice request points to a private message and never broadcasts an acceptance", async (t) => {
  const { ask, load, action, world } = scene(t)
  await load(action)
  const voice = {
    source: "glasses",
    venue: "walk",
    room: "Studio",
    audience: "owner",
    consent: true,
  } as const
  const heard = await ask("What’s waiting on me?", voice)
  const received = world.transport.messages(heard.id)
  assert.equal(received.filter((m) => m.text.includes("photos")).length, 1)
  assert.equal(received.find((m) => m.text.includes("photos"))?.origin.surface, "discord")
  assert.ok(received.every((m) => m.origin.surface === "discord" || !m.text.includes("photos")))
})
