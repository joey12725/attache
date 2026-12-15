import { test, type TestContext } from "node:test"
import { lensRow } from "./helpers/lenses.ts"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fixture } from "../src/fixture/app.ts"
import { day, iso, ManualClock, minute, sha } from "../src/core/util.ts"
import { Http } from "../src/adapters/http.ts"
import { Beeper } from "../src/adapters/communication.ts"
import { guestBinding, guestPort, Guests } from "../src/work/guests.ts"
import type { Input } from "../src/core/types.ts"

function setup(t: TestContext, count = 3) {
  const root = mkdtempSync(join(tmpdir(), "guest-")),
    clock = new ManualClock()
  const f = fixture(root, { clock, persist: false }),
    { app, install, world } = f
  t.after(async () => {
    await app.drain()
    f.close()
    rmSync(root, { recursive: true, force: true })
  })
  const now = clock.now(),
    source = "I can bring chips and two friends. Count us in."
  const names = ["Quinn", "Quinn", "Jun"]
  const contacts = Array.from({ length: count }, (_, i) => ({
    person: "p-" + i,
    label: names[i] ?? "Guest " + i,
    peer: "peer" + i,
    self: "self",
    account: "m",
    chat: "room-" + i,
  }))
  const cfg = guestBinding.parse({ lens: "parties", contacts })
  const roster = {
    id: "winter",
    title: "Open Studio",
    since: now - day,
    checked: now - minute,
    known: now,
    complete: true,
    expires: now + day,
    guests: contacts.map((p, i) => ({
      person: p.person,
      label: p.label,
      replies:
        i === 0
          ? [
              {
                id: "message",
                sha256: sha(source),
                verified: true,
                values: { rsvp: "yes", plusOnes: 2, food: "chips" },
              },
            ]
          : [],
    })),
  }
  const state = { events: [roster], extra: 0, calls: 0, inFlight: 0, max: 0, reads: 0, invalid: -1 }
  const message = (i: number, text: string, id = "message", at = now - minute) => ({
    id,
    senderID: contacts[i].peer,
    chatID: contacts[i].chat,
    accountID: "m",
    type: "TEXT",
    isSender: false,
    isHidden: false,
    isDeleted: false,
    timestamp: iso(at),
    text,
  })
  const messages = contacts.map((_, i) => [
    message(i, i === 0 ? source : "Open Studio | RSVP: yes | Plus ones: 0 | Drink: tea | Exchange: in"),
  ])
  const client = new Http("https://messages.invalid", undefined, async (url, opts) => {
    assert.equal(opts.method, "GET")
    const i = Number(url.pathname.match(/room-(\d+)/)?.[1])
    const p = contacts[i]
    state.max = Math.max(state.max, ++state.inFlight)
    await new Promise<void>((resolve) => setImmediate(resolve))
    state.inFlight--
    state.calls++
    if (url.pathname.endsWith("/messages")) return Response.json({ items: messages[i], hasMore: false })
    return Response.json({
      id: p.chat,
      accountID: p.account,
      type: "single",
      participants: {
        items: [
          { id: p.self, isSelf: true },
          { id: i === state.invalid ? "unknown" : p.peer, isSelf: false },
        ],
        total: 2,
        hasMore: false,
      },
    })
  })
  const beeper = new Beeper(client, Object.fromEntries(contacts.map((p) => [p.person, [p.chat]])))
  install.guests = new Guests(
    guestPort(
      {
        lens: async () => {
          state.reads++
          return {
            rows: state.events.map((x, i) => lensRow("parties", "guest", x, now, i)),
            row_count: state.events.length + state.extra,
          }
        },
      },
      beeper,
      cfg,
    ),
  )
  const ask = (text = "Check the guest list for Open Studio", options: Partial<Input> = {}) =>
    app.receive(world.turn(text, options))
  return { ...f, ask, messages, message, clock, now, state, cfg, roster }
}

test("AT12 guest checks batch verified conversations, attribute similar names separately, and show the remaining gaps", async (t) => {
  const { ask, state, messages, message, now, store, world } = setup(t, 54)
  messages[0].push(message(0, "Open Studio | plus ones: 1 | Drink: coffee", "new", now))
  messages[1].push(message(1, "Open Studio | RSVP: no", "new", now))
  messages[2].push(message(2, "Other party | plus ones: 7 | Food: pie", "unrelated", now))
  const result = await ask()
  assert.equal(result.state, "done")
  assert.ok(result.proof)
  assert.match(result.outcome!.text, /54 confirmed/)
  assert.match(result.outcome!.text, /Quinn \(row 1\) — yes · \+1 · food chips · drink coffee · exchange \?/)
  assert.match(result.outcome!.text, /Quinn \(row 2\) — declined/)
  assert.doesNotMatch(result.outcome!.text, /pie|two friends|peer2|p-24/)
  assert.equal(state.reads, 1)
  assert.equal(state.calls, 108)
  assert.equal(state.max, 6)
  assert.equal(store.rows("effect").length, 0)
  assert.equal(world.runner.starts, 0)
})
test("stale, changed, deleted and unattributed replies cannot inflate attendance", async (t) => {
  const { ask, state, messages, message, now } = setup(t, 7)
  state.invalid = 1
  messages[0][0].text = "Changed after the roster sync"
  messages[2][0].isDeleted = true
  messages[3][0].senderID = "someone else"
  messages[4][0].isHidden = true
  messages[5][0].accountID = "someone else"
  messages[6].push(message(6, "Open Studio | RSVP: no", "late", now + 1))
  const result = await ask("Who's coming to Open Studio?")
  assert.match(result.outcome!.text, /At least 1 confirmed · 6 RSVPs open · 2 unverified/)
  assert.doesNotMatch(result.outcome!.text, /chips|declined|someone else|Changed after/)
  assert.equal(state.calls, 13)
})
test("private roster requests reject multiple matches, incomplete and stale views. Shared rooms never read the contacts", async (t) => {
  const { ask, state, roster, clock } = setup(t)
  const room = await ask("Show RSVPs for Open Studio", { audience: "shared", venue: "speaker" })
  assert.equal(room.state, "failed")
  assert.equal(state.reads, 0)
  state.extra = 1
  assert.equal((await ask()).state, "failed")
  state.extra = 0
  state.events.push({ ...roster, id: "another" })
  assert.match((await ask()).outcome!.text, /Which event ID/)
  clock.advance(30 * minute)
  assert.match((await ask("Guest list for winter")).outcome!.text, /fresh sync/)
  assert.equal(state.calls, 0)
})
test("a roster that expires during Discord loss is replaced before retry", async (t) => {
  const { ask, world, clock, app } = setup(t)
  world.transport.drop = 1
  const r = await ask()
  assert.equal(r.state, "delivering")
  clock.advance(6 * minute)
  await app.tick()
  const sent = world.transport.messages()
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /guest check expired/)
  assert.doesNotMatch(sent[0].text, /Quinn|tea|chips/)
})

test("follow-ups recheck attendance and stop carrying choices across a withdrawal", async (t) => {
  const { ask, messages, message, now, state, store, world, clock, app } = setup(t)
  const original = await ask()
  assert.match(original.outcome!.text, /5 confirmed/)
  assert.equal(original.payload?.privateReading, true)
  assert.doesNotMatch(JSON.stringify(original.payload?.guestView), /Open Studio|chips|Quinn|Jun/)
  assert.doesNotMatch(JSON.stringify(store.rows("guest-check")), /Open Studio|chips|Quinn|Jun/)
  messages[0].push(
    message(0, "Open Studio | RSVP: no", "left", now - 5),
    message(0, "Open Studio | RSVP: yes", "back", now),
  )
  const count = await ask("What's the headcount?")
  assert.match(
    count.outcome!.text,
    /At least 3 confirmed.*\n3 yes replies and 0 plus-ones.*missing 1 plus-one count/,
  )
  assert.doesNotMatch((await ask("Who’s bringing food?")).outcome!.text, /chips/)
  assert.match((await ask("Who has a plus-one?")).outcome!.text, /Quinn \(row 1\) — count missing/)
  clock.advance(5)
  messages[0].push(message(0, "Open Studio | plus one: 1 | food: salsa", "new", clock.now()))
  messages[1].push(message(1, "Open Studio | RSVP: maybe", "maybe", clock.now()))
  messages[2].push(message(2, "Open Studio | RSVP: no", "decline", clock.now()))
  const food = (await ask("Who's bringing what?")).outcome!.text
  assert.match(food, /At least 2 confirmed · 1 RSVP open\nQuinn \(row 1\) — Food · salsa/)
  assert.doesNotMatch(food, /row 2|Jun|tea|chips/)
  const tacos = await ask("How many tacos if I plan two per guest?")
  assert.match(tacos.outcome!.text, /4 tacos \(2 × 2\)/)
  assert.match((await ask("1\/2 cup per person")).outcome!.text, /1 US cup /)
  assert.match((await ask("Who is a maybe?")).outcome!.text, /Quinn \(row 2\) — maybe/)
  assert.match((await ask("Who declined?")).outcome!.text, /Jun — declined/)
  assert.equal(state.reads, 9)
  assert.equal(state.calls, 54)
  assert.equal(world.runner.starts, 0)
  assert.equal(store.rows("effect").length, 0)
  assert.doesNotMatch(JSON.stringify(store.rows("history")), /chips|salsa|Quinn|Jun/)
  clock.advance(6 * minute)
  await app.tick()
  store.maintain()
  assert.equal(store.rows("guest-check").length, 0)
  assert.equal(app.inbox.get(original.id)?.payload?.retired, true)
  assert.equal(app.inbox.get(tacos.id)?.outcome, undefined)
  assert.doesNotMatch(JSON.stringify(store.rows("outbox")), /chips|salsa|Quinn|Jun/)
})
test("same-title events require attached evidence, and malformed updates cannot revive an old confirmation", async (t) => {
  const { ask, roster, state, messages, message, now } = setup(t)
  state.events.push({ ...roster, id: "fall" })
  const pinned = await ask("Guest list for winter")
  assert.match(pinned.outcome!.text, /At least 3 confirmed · 2 RSVPs open · 2 unverified/)
  assert.doesNotMatch(pinned.outcome!.text, /tea/)
  state.events.pop()
  messages[1].push(message(1, "Open Studio | RSVP: no | RSVP: yes", "changed", now))
  messages[2].push(message(2, "Open Studio | Plus one: -1", "changed", now))
  const reply = await ask("What about drinks?")
  assert.match(reply.outcome!.text, /3 confirmed · 2 RSVPs open · 2 unverified/)
  assert.doesNotMatch(reply.outcome!.text, /tea/)
  state.events.push({ ...roster })
  assert.equal((await ask()).state, "failed")
  assert.equal(state.calls, 12)
})
test("the event, originating device, voice permission and expiry constrain a guest question", async (t) => {
  const { ask, roster, state, clock, world } = setup(t)
  const denied = await ask("Who's coming to Open Studio?", { source: "glasses", consent: false })
  assert.doesNotMatch(denied.outcome!.text, /Quinn|chips/)
  assert.equal(state.reads, 0)
  const glasses = await ask("What's the headcount for Open Studio?", { source: "glasses", consent: true })
  assert.equal(glasses.payload?.privateDelivery, true)
  assert.ok(
    world.transport
      .messages(glasses.id)
      .every((m) => m.origin.surface === "discord" || !m.text.includes("Open Studio")),
  )
  await ask()
  await ask("Who has a plus one?", { device: "different" })
  assert.equal(state.reads, 2)
  await ask()
  state.events[0] = { ...roster, id: "new" }
  const replaced = await ask("What about drinks?")
  assert.equal(replaced.state, "failed")
  assert.match(replaced.outcome!.text, /event changed/)
  assert.equal(state.calls, 18)
  await ask()
  clock.advance(5 * minute)
  const old = await ask("Who declined?")
  assert.doesNotMatch(old.outcome!.text, /Quinn|chips/)
  assert.equal(state.calls, 24)
})
test("a changed head count revokes a previously staged guest list during a short outage", async (t) => {
  const { ask, world, app, clock, messages, message, now } = setup(t)
  world.transport.drop = 1
  const pending = await ask()
  assert.equal(pending.state, "delivering")
  messages[0].push(message(0, "Open Studio | RSVP: no", "change", now))
  const count = await ask("How many people are coming to Open Studio?", { thread: "party" })
  assert.match(count.outcome!.text, /2 confirmed/)
  clock.advance(20_000)
  await app.tick()
  const arrived = world.transport.messages(pending.id)
  assert.equal(arrived.length, 1)
  assert.match(arrived[0].text, /guest check expired/)
  assert.doesNotMatch(arrived[0].text, /Quinn|chips|5 confirmed/)
})
test("a slower older guest read can't replace the current result or displace newer evidence", async (t) => {
  const { ask, install, messages, message, now, store } = setup(t)
  const guests = install.guests!,
    underlying = guests.port.replies
  const started = Promise.withResolvers<void>(),
    hold = Promise.withResolvers<void>()
  let first = true
  guests.port.replies = async (...args) => {
    const replies = await underlying(...args)
    if (first && args[1].person === "p-0") {
      first = false
      started.resolve()
      await hold.promise
    }
    return replies
  }
  const slow = ask()
  await started.promise
  messages[0].push(message(0, "Open Studio | RSVP: no", "change", now))
  const recent = await ask("Show RSVPs for winter", { thread: "new" })
  hold.resolve()
  assert.equal((await slow).state, "failed")
  assert.equal(guests.eligible(recent, store), true)
  assert.match(recent.outcome!.text, /2 confirmed/)
})

test("a second chat for one network peer or conflicting versions of the same source cannot add people twice", async (t) => {
  const { ask, cfg, messages, message } = setup(t)
  const contacts = structuredClone(cfg.contacts)
  contacts[1].peer = contacts[2].peer
  assert.equal(guestBinding.safeParse({ ...cfg, contacts }).success, false)
  messages[0].push({ ...messages[0][0], isDeleted: true })
  messages[1].push(message(1, "Open Studio | RSVP: no"))
  messages[2].push({ ...messages[2][0] })
  const count = await ask("What's the headcount for Open Studio?")
  assert.match(count.outcome!.text, /At least 1 confirmed · 2 RSVPs open · 2 unverified/)
})
