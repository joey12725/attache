import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { day, hour, instant, ManualClock, minute } from "../src/core/util.ts"
import type { Delivery, Input } from "../src/core/types.ts"
import { sampleIdea } from "../src/fixture/idea.ts"
import { fixture } from "../src/fixture/app.ts"
import { Interchange } from "../src/ops/interchange.ts"
import type { Composio } from "../src/adapters/communication.ts"
import { ScheduledJobs } from "../src/ops/compatibility.ts"

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "decision-"))
  const clock = new ManualClock(instant("2026-12-14", "19:30", "America/Menominee"))
  const f = fixture(root, { clock, persist: false }),
    { world, app, store, install } = f
  t.after(async () => {
    await app.drain()
    f.close()
    rmSync(root, { recursive: true, force: true })
  })
  const api = new Interchange(store, {} as Composio, {}, app.settings.profile.timeZone).bind(install)
  const call = (body: unknown, project = "attention.work", action = "offer") =>
    api("/v1/attention/" + action, body, { id: "work", role: "source", project, environment: "lab" })
  const box = world.transport,
    desk = install.decisions
  const proposal = {
    event: "f1",
    subject: "studio time",
    question: "Use the earlier slot?",
    recommendation: "I’d take the first opening.",
    reason: "The other group is waiting.",
    searched: true,
    ready: true,
    needsOwner: true,
    waiting: true,
    expires: clock.now() + day,
    evidence: ["calendar-check", "contact-reply"],
  }
  const receipts = () => store.rows<{ card: string }>("attention-receipt")
  const sent = () => box.messages().filter((m) => m.edition === "attention")
  const message = (i = 0) => world.db.get<{ delivery: Delivery }>("delivered", sent()[i].id)!.delivery.remote
  const reply = (text: string, i = 0, changes: Partial<Input> = {}) =>
    app.receive(
      world.turn(text, {
        thread: undefined,
        reply: { venue: app.settings.privateVenue, message: message(i) },
        ...changes,
      }),
    )
  return { ...f, box, desk, clock, call, proposal, receipts, sent, reply }
}

test("a scoped attention source can propose or withdraw, never supply authority, answers, mentions or work IDs", async (t) => {
  const { desk, proposal, call, store, sent } = setup(t)
  for (const body of [
    { work: "other" },
    { answer: "Pay now" },
    { ready: false },
    { evidence: [] },
    { question: "@everyone take it?" },
    { link: "http://example.org/x" },
  ])
    await assert.rejects(call({ ...proposal, ...body }))
  await assert.rejects(call(proposal, "mail"), /auth/)
  assert.deepEqual(await call(proposal), { accepted: true })
  assert.deepEqual(await call(proposal), { accepted: true })
  await assert.rejects(call({ ...proposal, subject: "unrelated" }), /conflict/)
  assert.deepEqual(await call({ ...proposal, event: "f2" }), { accepted: false })
  assert.equal(store.rows("card").length, 1)
  await call({ event: "f1" }, "attention.sales", "withdraw")
  assert.equal(desk.attention.candidates("goodnight").length, 1)
  await call({ event: "f1" }, undefined, "withdraw")
  assert.ok((await desk.night()).quiet)
  assert.equal(sent().length, 0)
})

test("goodnight reconciles a lost acknowledgement, reserves a single slot, and accepts replies only on this private message", async (t) => {
  const { box, clock, store, app, desk, install, proposal, call, receipts, sent, reply } = setup(t)
  await call(proposal)
  const jobs = new ScheduledJobs(install, {}, { morning: false, goodnight: "20:00" })
  clock.advance(30 * minute)
  box.disconnect = 1
  await jobs.poll()
  assert.equal(receipts().length, 0)
  assert.equal(store.rows("card")[0].status, "pending")
  assert.equal(sent().length, 1)
  assert.equal(sent()[0].origin.venue, app.settings.privateVenue)
  assert.ok(!sent()[0].text.includes("\n"))
  clock.advance(minute)
  await Promise.all([jobs.poll(), desk.poll(), desk.night()])
  assert.equal(sent().length, 1)
  assert.equal(receipts().length, 1)
  assert.equal(store.rows("card")[0].status, "asked")
  assert.equal(store.rows("job-command")[0].status, "done")
  assert.equal((await reply("yes", 0, { audience: "shared", venue: "another" })).state, "failed")
  assert.equal((await reply("send it")).state, "failed")
  assert.equal((await reply("make a page for this")).state, "failed")
  assert.equal(store.rows("decision-answer").length, 0)
  assert.equal((await reply("yes")).state, "done")
  assert.equal(store.rows("decision-answer")[0].status, "yes")
  assert.equal(store.rows("grant").length, 0)
  assert.equal(store.rows("effect").length, 0)
  assert.equal((await reply("Actually, no")).state, "done")
  assert.equal(store.rows("decision-answer")[0].status, "pass")
  assert.equal((await reply("Kill it")).state, "done")
  assert.equal(store.rows("card")[0].status, "killed")
  assert.equal((await reply("yes")).state, "failed")
})

test("urgent interruptions require a near deadline, share a daily cap, and reserve nothing after verified withdrawal", async (t) => {
  const { box, clock, desk, proposal, call, receipts, sent, store } = setup(t)
  const d = { ...proposal, harmBeforeGoodnight: true }
  await call(d)
  await desk.poll()
  assert.equal(sent().length, 0)
  await call({ ...d, question: "Withdraw me?", event: "gone", deadline: clock.now() + minute })
  box.drop = 1
  await desk.poll()
  assert.equal(store.rows("attention-hold").length, 1)
  await call({ event: "gone" }, undefined, "withdraw")
  clock.advance(6000)
  await desk.poll()
  assert.equal(store.rows("attention-hold").length, 0)
  assert.equal(sent().length, 0)
  for (const n of [2, 1, 4, 3])
    await call({ ...d, event: "evt" + n, question: "Choose " + n + "?", deadline: clock.now() + n * minute })
  for (let i = 0; i < 5; i++) await desk.poll()
  assert.equal(sent().length, 3)
  assert.match(sent()[0].text, /Choose 1/)
  assert.equal(receipts().length, 3)
  assert.ok((await desk.night()).quiet)
  assert.equal(box.sends, 4)
})

test("later with no time stays quiet, a requested wake survives a full budget and the old reply cannot change the new ask", async (t) => {
  const { clock, desk, proposal, call, receipts, sent, reply, store } = setup(t)
  desk.attention.cap = 1
  await call(proposal)
  await desk.night()
  await reply("later")
  clock.advance(hour)
  await desk.poll()
  assert.equal(sent().length, 1)
  assert.equal(store.rows("card")[0].status, "later")
  assert.equal((await reply("remind me in 2 days")).state, "failed")
  assert.equal((await reply("Later at 9 pm")).state, "done")
  clock.advance(29 * minute)
  await desk.poll()
  assert.equal(sent().length, 1)
  clock.advance(minute)
  await desk.poll()
  assert.equal(receipts().length, 2)
  assert.equal(sent().length, 2)
  assert.equal((await reply("yes")).state, "failed")
  assert.equal((await reply("ignore", 1)).state, "done")
  assert.equal(store.rows("card")[0].status, "ignored")
  clock.advance(day)
  await desk.poll()
  await desk.night()
  assert.equal(sent().length, 2)
})

test("a muted, expired or retracted decision cannot be resubmitted after a failed DM", async (t) => {
  const { clock, box, desk, proposal, call, store, sent } = setup(t)
  box.drop = 1
  await call(proposal)
  assert.equal((await desk.night()).pending, true)
  desk.attention.mute(proposal.subject)
  clock.advance(6000)
  await desk.poll()
  assert.equal(sent().length, 0)
  assert.equal(store.rows("attention-receipt").length, 0)
  assert.equal(store.rows("card")[0].status, "expired")
  desk.attention.mute(proposal.subject, false)
  clock.advance(day)
  assert.ok((await desk.night()).quiet)
  assert.equal(sent().length, 0)
})

test("a lost goodnight decision can never become a successful quiet night on retry", async (t) => {
  const { clock, box, desk, proposal, call, store, install, sent } = setup(t)
  box.drop = 10
  await call(proposal)
  const jobs = new ScheduledJobs(install, {}, { morning: false, goodnight: "20:00" })
  clock.advance(30 * minute)
  for (let i = 0; i < 5; i++) {
    await jobs.poll()
    clock.advance(5 * minute)
  }
  assert.equal(box.sends, 3)
  assert.equal(sent().length, 0)
  assert.deepEqual(await desk.night(), { failed: true })
  assert.equal(store.rows("job-command")[0].status, "failed")
  assert.equal(store.rows("attention-receipt").length, 0)
  assert.equal(store.rows("attention-hold").length, 0)
  assert.ok(
    store.rows("metric").some((x) => (x.data as { name: string }).name === "decision-delivery-unverified"),
  )
})
test("a retracted delivery is intentionally quiet and expired DM text leaves only a deduplication key and receipt", async (t) => {
  const { clock, desk, proposal, call, store, box, app } = setup(t)
  box.drop = 1
  await call(proposal)
  assert.ok((await desk.night()).pending)
  await call({ event: proposal.event }, undefined, "withdraw")
  assert.deepEqual(await desk.night(), { quiet: true })
  clock.advance(day)
  await call({ ...proposal, event: "other", question: "Take Tuesday?", expires: clock.now() + day })
  assert.ok((await desk.night()).delivered)
  const retired = store.rows<{ group: string }>("ask-expiry")
  assert.equal(retired.length, 2)
  clock.advance(16 * day)
  await desk.poll()
  store.maintain()
  assert.equal(store.rows("card").length, 0)
  assert.equal(store.rows("decision-source").length, 0)
  assert.equal(store.rows("ask-expiry").length, 0)
  for (const r of retired) assert.equal(app.outbox.letters(r.data.group)[0].message.text, "")
  assert.ok(app.outbox.verified(retired[1].data.group))
  assert.equal(store.rows("attention-receipt").length, 1)
})

test("a vacant goodnight slot can carry one verified private opening. Only an explicit reply to that receipt can add it", async (t) => {
  const { install, desk, store, world, app, sent, reply, receipts } = setup(t)
  sampleIdea(install)
  await desk.poll()
  assert.equal(sent().length, 0)
  await Promise.all([desk.night(), desk.night()])
  assert.equal(sent().length, 1)
  assert.equal(receipts().length, 1)
  assert.match(
    sent()[0].text,
    /10:15 AM.*11:00 AM.*Scan family photos.*scanner.*album.*put it on my calendar/i,
  )
  assert.equal(sent()[0].origin.audience, "owner")
  assert.equal(sent()[0].origin.venue, app.settings.privateVenue)
  assert.equal(store.rows("idea-handled").length, 1)
  assert.equal(store.rows("radar-offer").length, 0)
  assert.equal((await reply("Put it on my calendar.", 0, { venue: "neighbor" })).state, "failed")
  assert.equal((await reply("Put it on my calendar.", 0, { thread: "elsewhere" })).state, "failed")
  await app.receive(world.turn("Put it on my calendar.", { thread: undefined }))
  await reply("Yes.")
  assert.equal(world.db.rows("private-calendar").length, 0)
  const a = await reply("Put it on my calendar.")
  assert.equal(a.state, "done")
  assert.match(a.outcome!.text, /Added.*Scan family photos/)
  assert.equal((await reply("Put it on my calendar.")).state, "failed")
  assert.equal(world.db.rows("private-calendar").length, 1)
  assert.equal(store.rows("card", { status: "resolved" }).length, 1)
  assert.equal(world.board.creates, 0)
  const fresh = await app.receive(world.turn("Any ideas for me?"))
  assert.match(fresh.outcome!.text, /don’t see/)
})
test("existing decisions outrank discovery. Muted or busy opportunities never fill a slot", async (t) => {
  for (const state of ["busy", "mute", "cap", "ordinary", "no data", "removed"]) {
    const { install, desk, sent, call, proposal, cal, clock, world } = setup(t)
    sampleIdea(install)
    const binding = install.plans.binding!,
      read = binding.read
    let reads = 0
    binding.read = async (a, b, s) => {
      reads++
      if (state === "busy") cal.push({ ...cal[1], start: a, end: b, confirmed: false })
      if (state === "removed")
        install.radar.update("studio", {
          previous: "first",
          cursor: "gone",
          entries: [{ kind: "remove", ref: "device", rev: 2, observed: clock.now(), known: clock.now() }],
        })
      const result = await read(a, b, s)
      return { ...result, complete: state !== "no data" }
    }
    if (state === "mute") install.attention.mute("photo-session")
    if (state === "cap") install.attention.cap = 0
    if (state === "ordinary") await call(proposal)
    await desk.night()
    if (state === "ordinary") {
      assert.equal(sent().length, 1)
      assert.match(sent()[0].text, /Use the earlier slot/)
    } else assert.equal(sent().length, 0, state)
    assert.equal(reads, ["mute", "cap", "ordinary"].includes(state) ? 0 : 1, state)
    assert.equal(world.db.rows("private-calendar").length, 0)
  }
})
test("a later opening request rechecks the calendars and invalidates the old message. Passing or a changed source is final for the quoted opening", async (t) => {
  for (const why of ["pass", "cancel", "later", "expired", "ignore"]) {
    const { install, desk, sent, reply, clock, world, store } = setup(t)
    sampleIdea(install)
    await desk.night()
    if (why === "cancel")
      install.radar.update("studio", {
        previous: "first",
        cursor: "new",
        entries: [{ kind: "remove", ref: "device", rev: 2, observed: clock.now(), known: clock.now() }],
      })
    if (why === "expired") clock.advance(day)
    if (why === "ignore") await reply("Ignore")
    if (why === "pass") await reply("Pass")
    if (why === "later") {
      const r = await reply("Later, remind me in 20 minutes.")
      assert.match(r.outcome!.text, /bring this back/)
      clock.advance(20 * minute)
    }
    await desk.poll()
    assert.equal(sent().length, why === "later" ? 2 : 1, why)
    assert.equal((await reply("Put it on my calendar.")).state, "failed", why)
    assert.equal(world.db.rows("private-calendar").length, 0)
    if (why === "later") {
      assert.equal((await reply("Put it on my calendar.", 1)).state, "done")
      assert.equal(world.db.rows("private-calendar").length, 1)
    }
    assert.equal(store.rows("idea-handled").length, 1)
  }
})
test("a goodnight opening with a lost DM receipt suppresses a second pitch even while the exact calendar evidence changes", async (t) => {
  for (const lost of [false, true]) {
    const { install, desk, box, app, clock, world, receipts, sent, reply, store } = setup(t)
    sampleIdea(install)
    if (lost) box.disconnect = 1
    else box.drop = 1
    assert.ok((await desk.night()).pending)
    const asked = await app.receive(world.turn("Any ideas for me?"))
    assert.match(asked.outcome!.text, /don’t see/)
    install.radar.update("studio", {
      previous: "first",
      cursor: "gone",
      entries: [{ kind: "remove", ref: "device", rev: 2, observed: clock.now(), known: clock.now() }],
    })
    clock.advance(7000)
    await desk.poll()
    const result = await desk.night()
    if (lost) {
      assert.ok(result.delivered)
      assert.equal((await reply("Put it on my calendar")).state, "failed")
    } else assert.ok(result.quiet)
    assert.equal(sent().length, lost ? 1 : 0)
    assert.equal(receipts().length, lost ? 1 : 0)
    assert.equal(world.db.rows("private-calendar").length, 0)
    assert.equal(store.rows("radar-claim").length, 0)
  }
})
