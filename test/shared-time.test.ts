import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { fixture } from "../src/fixture/app.ts"
import { companyExample } from "../src/fixture/shared-time.ts"
import { ManualClock, minute } from "../src/core/util.ts"
import { expireCalendar } from "../src/discovery/versions.ts"

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "attache-time-"))
  const clock = new ManualClock()
  let f = fixture(root, { clock })
  const restart = () => {
    f.close()
    f = fixture(root, { clock })
    return { ...f, ...companyExample(f) }
  }
  t.after(async () => {
    await f.app.drain()
    f.close()
    rmSync(root, { recursive: true, force: true })
  })
  const read: string[] = []
  const road = f.install.wiring.travel!,
    est = road.estimate,
    leg = road.between!
  road.between = async (a, b, s) => {
    read.push(a + " to " + b)
    return leg(a, b, s)
  }
  road.estimate = async (a, s) => {
    read.push("here to " + a)
    return est(a, s)
  }
  return { ...f, ...companyExample(f), clock, restart, road, read }
}
const quiet = /couldn’t verify/
test("independent statements, local inventory and company combine without a goal or a supplied match. Only one private outcome survives restart", async (t) => {
  const { store, world, app, install, launch, post, stock, ask, read, restart } = setup(t)
  await launch(true)
  await post("venues", [{ ...stock, centsEach: 225, rev: 2 }], "two", "first")
  await install.poll()
  assert.equal(store.rows("radar-goal").length, 0)
  const leads = store.rows("shared-lead")
  assert.equal(leads.length, 2)
  assert.doesNotMatch(JSON.stringify(leads), /Moon Station|Robin|Erin|Cedar Hall|together/)
  assert.deepEqual(read, [])
  await assert.rejects(
    app.receive(world.turn("Anything fun before the workshop?", { direct: false })),
    /auth/,
  )
  for (const opts of [
    { source: "glasses" as const, audience: "shared" as const },
    { audience: "shared" as const },
  ]) {
    const r = await app.receive(world.turn("Anything fun before the workshop?", opts))
    assert.doesNotMatch(r.outcome?.text ?? "", /Robin|Moon|Erin|Cedar Hall/)
  }
  assert.deepEqual(read, [])
  assert.match((await ask("What can we do before dinner?")).outcome!.text, quiet)
  assert.deepEqual(read, [])
  const match = await ask()
  assert.equal(match.outcome!.private, true)
  assert.equal(match.outcome!.evidence!.length, 6)
  assert.match(
    match.outcome!.text,
    /Robin wanted to play Moon Station.+Cedar Hall.+\$2\.25 each.+8 min.+28 minutes.+9:36 AM\./,
  )
  assert.deepEqual(read, ["Cedar Hall to Riverside Studio", "here to Cedar Hall"])
  assert.equal(world.db.rows("private-text").length + world.db.rows("private-calendar").length, 0)
  assert.equal(store.rows("idea-handled").length, 1)
  const next = restart()
  assert.match((await next.ask("Anything fun right now?")).outcome!.text, quiet)
  assert.equal(next.store.rows("owner-pass").length, 0)
})
test("an independent second combination can succeed when someone backs out, without exposing the private reason", async (t) => {
  const { launch, window, post, read, ask, store } = setup(t)
  await launch(true)
  await post("company", [{ ...window, rev: 2, state: "unavailable", relationship: "held" }], "two", "first")
  const r = await ask()
  assert.match(r.outcome!.text, /Erin.+see Night Maps.+Courtyard Press.+\$5 each.+21 minutes/)
  assert.doesNotMatch(r.outcome!.text, /Robin|unavailable|held|hold|Station|Cedar Hall/)
  assert.deepEqual(read, ["Courtyard Press to Riverside Studio", "here to Courtyard Press"])
  assert.equal(store.rows("idea-handled").length, 1)
  assert.match((await ask()).outcome!.text, quiet)
})
test("a source cannot fabricate other domains or relabel an existing fact, revive old availability or mix a future row into an update", async (t) => {
  const { launch, post, wish, window, stock, now, ask, store } = setup(t)
  await launch()
  const rev = 2
  await assert.rejects(post("notes", [stock]))
  await assert.rejects(post("company", [{ ...stock, rev }], "new", "first"))
  await assert.rejects(post("interests", [{ ...wish, display: "@everyone", rev }], "new", "first"))
  await assert.rejects(post("interests", [{ ...wish, person: "b32", rev }], "new", "first"))
  await assert.rejects(post("venues", [{ ...stock, ref: "replacement", rev }], "new", "first"))
  await assert.rejects(
    post(
      "venues",
      [
        { ...stock, rev, status: "planned" },
        { ...stock, ref: "other", item: "other", known: now + 1 },
      ],
      "new",
      "first",
    ),
  )
  assert.equal(store.rows("radar-fact").length, 3)
  await post("company", [{ ...window, rev, state: "unavailable" }], "new", "first")
  await assert.rejects(post("company", [{ ...window, rev: 3, observed: now - 1 }], "later", "new"))
  await assert.rejects(post("company", [{ ...window, rev: 3, ref: "duplicate" }], "later", "new"))
  assert.match((await ask()).outcome!.text, quiet)
})
test("inferred, unconfirmed, blocked, unknown price, stale or hypothetical projections cannot cause a location lookup", async (t) => {
  const { launch, post, wish, stock, window, ask, read, clock } = setup(t)
  await launch()
  const verify = async (name: string, original: object, variants: object[]) => {
    let v = 1,
      cursor = "first"
    for (const variant of variants) {
      const next = "v" + ++v
      await post(name, [{ ...original, ...variant, rev: v }], next, cursor)
      assert.match((await ask()).outcome!.text, quiet)
      cursor = next
    }
    await post(name, [{ ...original, rev: v + 1 }], "restored", cursor)
  }
  await verify("interests", wish, [
    { origin: "quoted" },
    { origin: "inferred" },
    { identity: "uncertain" },
    { intent: "passed" },
    { intent: "tried" },
  ])
  await verify("venues", stock, [
    { status: "unconfirmed" },
    { status: "planned" },
    { walkInForTwo: false },
    { centsEach: null },
    { centsEach: 1501 },
    { closes: clock.now() + minute },
  ])
  await verify("company", window, [
    { relationship: "held" },
    { relationship: "unreconciled" },
    { withOwner: false },
    { state: "tentative" },
    { state: "unknown" },
    { start: clock.now() + minute },
  ])
  clock.advance(5 * minute)
  assert.match((await ask()).outcome!.text, quiet)
  assert.deepEqual(read, [])
})
test("check the cheaper contradiction first. A missing calendar, uncertain commitment or impossible trip needs no position fix", async (t) => {
  const { launch, read, install, now, cal, ask, road } = setup(t)
  await launch()
  const binding = install.wiring.calendar!,
    readCal = binding.read
  binding.read = async () => ({ checked: now, complete: false, events: cal })
  assert.match((await ask()).outcome!.text, quiet)
  binding.read = readCal
  cal[0].confirmed = false
  assert.match((await ask()).outcome!.text, quiet)
  cal[0].confirmed = true
  cal.push({ ...cal[0], id: "other", start: now + 6 * minute, confirmed: false })
  assert.match((await ask()).outcome!.text, quiet)
  cal.pop()
  cal[0].start = now + 19 * minute
  assert.match((await ask()).outcome!.text, quiet)
  assert.deepEqual(read, [])
  cal[0].start = now + 45 * minute
  const leg = road.between!
  road.between = async (a, b, s) => ({ ...(await leg(a, b, s)), minutes: 33 })
  assert.match((await ask()).outcome!.text, quiet)
  assert.deepEqual(read, ["Cedar Hall to Riverside Studio"])
})
test("the calendar and each underlying revision are fenced across both route reads and final delivery", async (t) => {
  const { launch, cal, ask, road, stock, post, clock, app, store, world } = setup(t)
  await launch()
  const incoming = road.estimate
  road.estimate = async (a, s) => {
    const result = await incoming(a, s)
    cal[0].start -= 20 * minute
    return result
  }
  assert.match((await ask()).outcome!.text, quiet)
  cal[0].start += 20 * minute
  road.estimate = async (a, s) => {
    const result = await incoming(a, s)
    await post("venues", [{ ...stock, rev: 2, status: "unavailable" }], "v2", "first")
    return result
  }
  assert.match((await ask()).outcome!.text, quiet)
  road.estimate = incoming
  await post("venues", [{ ...stock, rev: 3 }], "v3", "v2")
  world.transport.drop = 1
  const pending = await ask()
  assert.equal(pending.state, "delivering")
  expireCalendar(store)
  clock.advance(16000)
  await app.tick()
  const sent = world.transport.messages(pending.id)
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /opening changed/)
  assert.doesNotMatch(sent[0].text, /Robin|Station/)
  assert.equal(store.rows("idea-handled").length, 0)
})
test("retiring a source or an explicit owner stop suppresses even an already indexed opportunity", async (t) => {
  const { launch, install, ask, post, wish, window, now, read } = setup(t)
  await launch()
  await install.poll()
  const decision = { observed: now, known: now, subject: wish.person, scope: "shared-time" }
  const stop = await install.radar.decision({ ...decision, event: "pause", kind: "stop" })
  assert.match((await ask()).outcome!.text, quiet)
  await install.radar.decision({ ...decision, event: "back", kind: "reversal", reverses: stop.reference })
  await post(
    "company",
    [{ kind: "remove", ref: window.ref, known: now, observed: now, rev: 2 }],
    "two",
    "first",
  )
  assert.match((await ask()).outcome!.text, quiet)
  assert.deepEqual(read, [])
})

test("a lost receipt keeps the occasion reserved even after the route estimate expires and the process restarts", async (t) => {
  const { launch, world, ask, clock, restart } = setup(t)
  await launch(true)
  world.transport.disconnect = 1
  const first = await ask()
  assert.equal(first.state, "delivering")
  assert.equal(world.transport.messages(first.id).length, 1)
  clock.advance(2 * minute)
  const again = restart()
  assert.match((await again.ask()).outcome!.text, quiet)
  await again.app.tick(true)
  assert.equal(again.world.transport.messages(first.id).length, 1)
  assert.equal(again.store.rows("idea-handled").length, 1)
  assert.match((await again.ask()).outcome!.text, quiet)
})

test("cost and departure follow-ups stay with the delivered match, including after a restart", async (t) => {
  const { ask, launch, stock, post, read, restart, world, store } = setup(t)
  await launch(true)
  await post("venues", [{ ...stock, centsEach: 225, rev: 2 }], "two", "first")
  const answer = await ask()
  assert.match(answer.outcome!.text, /Cedar Hall/)
  assert.doesNotMatch(JSON.stringify(store.rows("shared-context")), /Cedar|Robin|Riverside|Workshop|Moon/)
  assert.equal((await ask("How much for both of us?")).outcome!.text, "$4.50 for both of you at Cedar Hall.")
  assert.equal(read.length, 2)
  assert.match(
    (await ask("What if we leave in five minutes?")).outcome!.text,
    /23 minutes.*9:36 AM.*4-minute trip/,
  )
  assert.equal(read.length, 4)
  assert.match(
    (await ask("Can we leave in 15 minutes?")).outcome!.text,
    /only have 13 minutes.*9:13 AM.*15 minutes/,
  )
  assert.equal(read.length, 6)
  assert.equal(world.db.rows("private-text").length + world.db.rows("private-calendar").length, 0)
  const next = restart()
  assert.match(
    (await next.ask("What's the latest we could leave?")).outcome!.text,
    /here by 9:13 AM.*9:36 AM/,
  )
  assert.match((await next.ask("How long could we stay there?")).outcome!.text, /28 minutes.*9:36 AM/)
  assert.match((await next.ask()).outcome!.text, quiet)
  assert.equal(next.store.rows("idea-handled").length, 1)
})
test("a question needs its own private thread and a visible reply. An explicit reply can recover the subject", async (t) => {
  const { launch, ask, read, world, app } = setup(t)
  await launch(true)
  const first = await ask()
  const receipt = app.outbox.letters(String(first.payload?.group))[0].receipt!
  const reply = {
    message: receipt.remote,
    thread: first.origin.thread,
    venue: first.origin.venue,
    revision: first.revision,
  }
  const inquiry = "How much for both of us?"
  const visible = /Cedar Hall|\$4|Moon Station|Robin/
  for (const options of [
    { thread: "unrelated" },
    { audience: "shared" as const },
    { reply: { ...reply, revision: 4 } },
    { reply: { ...reply, message: "unrelated" } },
  ]) {
    const outcome = await app.receive(world.turn(inquiry, options))
    assert.doesNotMatch(outcome.outcome?.text ?? "", visible)
  }
  await ask("What is 8 plus 2?")
  assert.doesNotMatch((await ask(inquiry)).outcome?.text ?? "", visible)
  assert.match((await app.receive(world.turn(inquiry, { reply }))).outcome!.text, /Cedar Hall/)
  await ask("/reset")
  assert.doesNotMatch((await app.receive(world.turn(inquiry, { reply }))).outcome?.text ?? "", visible)
  assert.equal(read.length, 2)
})
test("a later constraint, edited venue or stale check cannot leak an old answer into follow-ups", async (t) => {
  const { launch, ask, post, window, world, app, clock } = setup(t)
  await launch()
  await ask()
  world.transport.drop = 1
  const follow = await ask("What if we leave in 10 minutes?")
  assert.equal(follow.state, "delivering")
  await post(
    "company",
    [{ ...window, rev: 2, state: "unavailable", relationship: "held" }],
    "second",
    "first",
  )
  clock.advance(16000)
  await app.tick()
  const result = world.transport.messages(follow.id)
  assert.equal(result.length, 1)
  assert.match(result[0].text, /outing changed/)
  assert.doesNotMatch(result[0].text, /Robin|Cedar|9:|18 minutes/)
})
test("a moved commitment stops the route read before requesting another location fix", async (t) => {
  const { launch, ask, cal, read } = setup(t)
  await launch()
  await ask()
  cal[0].place = "Other Building"
  const response = await ask("When do we need to leave there?")
  assert.equal(response.state, "failed")
  assert.match(response.outcome!.text, /couldn’t recheck that outing/)
  assert.equal(read.length, 2)
})
