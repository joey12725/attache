import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { ManualClock, minute, token, hour } from "../src/core/util.ts"
import { fixture } from "../src/fixture/app.ts"
import { Negotiations, contacts } from "../src/work/coordination.ts"
import { Interchange } from "../src/ops/interchange.ts"
import type { Composio } from "../src/adapters/communication.ts"
import type { Input, Delivery } from "../src/core/types.ts"
import type { Slot } from "../src/work/peer.ts"
import { parseSite } from "../src/ops/site.ts"
import { exampleSite } from "../src/fixture/site.ts"

const request = "Ask Casey’s assistant to find a time for pickleball tomorrow afternoon for 45 minutes."
function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "peer-lab-")),
    clock = new ManualClock(),
    secret = token()
  const people = contacts.parse([
    { id: "one", name: "Casey", activities: ["pickleball", "coffee"], held: false },
  ])
  let f = fixture(root, { clock })
  t.after(() => {
    f.close()
    rmSync(root, { recursive: true, force: true })
  })
  function bridge() {
    const cal = f.install.wiring.calendar!
    const hub = new Interchange(
      f.store,
      { calendar: cal.read } as Composio,
      { one: secret, two: token() },
      "America/Menominee",
    )
    f.install.negotiations = new Negotiations(f.app, { peers: hub.peers, people }, cal)
    return { hub, service: hub.bind(f.install) }
  }
  let { hub, service } = bridge()
  const client = { role: "peer" as const, environment: "other", id: "one", project: "court" }
  const send = (text: string, extra: Partial<Input> = {}) => f.app.receive(f.world.turn(text, extra))
  const available = (id: string, slots: Slot[]) =>
    service(
      "/v1/peer/availability",
      { correlation: id, at: clock.now(), windows: slots, priceCents: 0 },
      client,
    )
  const wire = (id: string, type: string, body = {}) =>
    hub.peers.receive("one", secret, {
      version: 1,
      at: clock.now(),
      event: token(),
      correlation: id,
      request: { type, ...body },
    })
  const invite = async () => {
    const r = await send(request)
    assert.match(r.outcome!.text, /offered Casey’s assistant 3 openings/i)
    const result = (await service("/v1/peer/invitations", { version: 1 }, client)) as {
      invitations: { correlation: string; slots: Slot[] }[]
    }
    assert.equal(result.invitations.length, 1)
    assert.deepEqual(
      Object.keys(result.invitations[0]).sort(),
      ["version", "correlation", "state", "activity", "zone", "slots", "duration", "round"].sort(),
    )
    assert.doesNotMatch(JSON.stringify(result), /private|account|owner|Design review|Casey|Flight/)
    const { correlation: id, slots } = result.invitations[0]
    assert.equal(slots.length, 3)
    return { id, r, slots }
  }
  const select = async (id: string, slots: Slot[]) => {
    await available(id, slots)
    await wire(id, "select", { slot: slots[0] })
    await f.install.negotiations.poll()
    const question = f.world.transport
      .messages()
      .filter((m) => m.edition?.startsWith("peer."))
      .at(-1)!
    assert.match(question.text, /45 minutes.*confirm/)
    const delivery = f.world.db.get<{ delivery: Delivery }>("delivered", question.id)!.delivery
    return { message: delivery.remote, venue: question.origin.venue, thread: question.origin.thread }
  }
  const boot = () => {
    f.close()
    f = fixture(root, { clock })
    const renewed = bridge()
    hub = renewed.hub
    service = renewed.service
  }
  return {
    people,
    clock,
    invite,
    select,
    available,
    send,
    boot,
    wire,
    get hub() {
      return hub
    },
    get f() {
      return f
    },
  }
}

test("a named assistant can retrieve only their own times and sees a match only after a receipt-bound private decision", async (t) => {
  const x = setup(t)
  const { id, r, slots } = await x.invite()
  assert.equal(x.hub.peers.pending("two").invitations.length, 0)
  await assert.rejects(x.wire(id, "select", { slot: slots[0] }), /expired/)
  assert.match((await x.send("Any update on pickleball with Casey’s assistant?")).outcome!.text, /waiting/)
  const reply = await x.select(id, slots)
  assert.match(
    (await x.send("What’s the status of the pickleball request with Casey’s assistant?")).outcome!.text,
    /They picked/,
  )
  await x.f.install.negotiations.poll()
  assert.equal(x.f.world.transport.messages(r.id).length, 2)
  await x.send("confirm")
  await x.send("confirm", { reply, audience: "shared" })
  await x.send("confirm", { reply: { ...reply, message: "other" } })
  assert.equal(x.hub.peers.get(id).state, "awaiting-owner")
  const event = x.f.world.turn("Confirm.", { reply })
  const result = await x.f.app.receive(event)
  assert.match(result.outcome!.text, /Confirmed pickleball/)
  assert.equal(x.hub.peers.get(id).state, "confirmed")
  assert.equal(x.hub.peers.pending("one").invitations.length, 0)
  x.boot()
  const again = await x.f.app.receive(event)
  assert.equal(again.proof, result.proof)
  assert.equal(x.f.world.transport.messages(result.id).length, 1)
  for (const bucket of ["private-calendar", "private-text"]) assert.equal(x.f.world.db.rows(bucket).length, 0)
})

test("a new tentative hold retracts the selected slot, and a previous reply cannot confirm its replacement", async (t) => {
  const x = setup(t),
    { id, slots } = await x.invite()
  const reply = await x.select(id, slots)
  x.f.cal.push({
    id: "new",
    account: "owner",
    title: "Private reason",
    confirmed: false,
    zone: "America/Menominee",
    ...slots[0],
  })
  const r = await x.send("confirm", { reply })
  assert.match(r.outcome!.text, /stopped working/)
  const a = x.hub.peers.get(id)
  assert.equal(a.state, "proposed")
  assert.ok(a.offered.every((w) => w.start >= slots[0].end))
  x.clock.advance(100)
  const next = await x.select(id, a.offered)
  await x.send("confirm", { reply })
  assert.equal(x.hub.peers.get(id).state, "awaiting-owner")
  await x.send("withdraw", { reply: next })
  assert.equal(x.hub.peers.get(id).state, "withdrawn")
  assert.doesNotMatch(JSON.stringify(await x.wire(id, "status")), /slots|Private reason/)
})

test("a short outage across restart retains one approval, rechecks and reports once without another owner message", async (t) => {
  const x = setup(t),
    { id, slots } = await x.invite()
  const reply = await x.select(id, slots)
  x.clock.advance(2 * minute)
  const r = await x.send("confirm", { reply })
  assert.match(r.outcome!.text, /five minutes/)
  assert.equal(x.hub.peers.get(id).state, "awaiting-owner")
  x.boot()
  x.clock.advance(6_000)
  await x.available(id, slots)
  x.f.world.transport.disconnect++
  await x.f.install.poll(true)
  await x.f.install.poll()
  assert.equal(x.hub.peers.get(id).state, "confirmed")
  const notices = x.f.world.transport.messages(r.id).filter((m) => m.kind === "notice")
  assert.equal(notices.length, 1)
  assert.match(notices[0].text, /Confirmed/)
})

test("an expired approval cannot become a confirmation when the peer returns", async (t) => {
  const x = setup(t),
    { id, slots } = await x.invite()
  const reply = await x.select(id, slots)
  x.clock.advance(2 * minute)
  const r = await x.send("Confirm", { reply })
  x.clock.advance(6 * minute)
  await x.available(id, slots)
  await x.f.install.negotiations.poll()
  assert.notEqual(x.hub.peers.get(id).state, "confirmed")
  assert.equal(x.f.world.transport.messages(r.id).length, 2)
  assert.match(x.f.world.transport.messages(r.id).at(-1)!.text, /lapsed/)
  await x.send("Withdraw the pickleball offer to Casey's assistant.")
  assert.equal(x.hub.peers.get(id).state, "withdrawn")
})

test("no invitations on hearsay, shared rooms, unbound activities, obsolete revisions or relationship holds", async (t) => {
  const x = setup(t)
  await x.send(request, { audience: "shared" })
  await x.send("Someone said “" + request + "”")
  await x.send("Ask Casey’s assistant to arrange dinner tomorrow")
  await x.send(request, { venue: "other" })
  x.people[0].held = true
  await x.send(request)
  assert.equal(x.f.store.rows("agreement").length, 0)
  x.people[0].held = false
  const { id, r } = await x.invite()
  const notify = x.f.app.inbox.source(r)!
  await x.send("Never mind.", { message: notify.message, revision: notify.revision + 1 })
  assert.equal(x.hub.peers.pending("one").invitations.length, 0)
  assert.equal(x.hub.peers.get(id).state, "withdrawn")
  await x.invite()
  x.people[0].held = true
  assert.equal(x.hub.peers.pending("one").invitations.length, 0)
})

test("lost delivery cannot post an obsolete decision and expired offers do not reopen", async (t) => {
  const x = setup(t),
    { id, r, slots } = await x.invite()
  await x.available(id, slots)
  await x.wire(id, "select", { slot: slots[0] })
  x.f.world.transport.drop = 1
  await x.f.install.negotiations.poll()
  await x.wire(id, "withdraw")
  await x.f.install.poll()
  assert.ok(!x.f.world.transport.messages(r.id).some((m) => m.edition?.startsWith("peer.")))
  const next = await x.invite()
  x.clock.advance(25 * hour)
  await x.f.install.poll()
  assert.equal(x.hub.peers.get(next.id).state, "expired")
  assert.equal(x.hub.peers.pending("one").invitations.length, 0)
})

test("a peer mapping needs its own authenticated identity and starts on hold", () => {
  const row = { id: "peer", name: "Casey", activities: ["pickleball"] }
  assert.equal(parseSite({ ...exampleSite(), peerContacts: [row] }).peerContacts![0].held, true)
  assert.throws(() => parseSite({ ...exampleSite(), peerContacts: [{ ...row, id: "device" }] }))
  assert.throws(() => parseSite({ ...exampleSite(), peerContacts: [row, { ...row, name: "casey" }] }))
})
