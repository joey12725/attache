import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ManualClock, instant, minute, hour, iso } from "../src/core/util.ts"
import type { Input } from "../src/core/types.ts"
import { Composio } from "../src/adapters/communication.ts"
import { Http } from "../src/adapters/http.ts"
import { fixture } from "../src/fixture/app.ts"
import { changedPlan, calendarCorrection, calendarRemoval } from "../src/work/plan-time.ts"
import { exampleSite } from "../src/fixture/site.ts"
import { parseSite } from "../src/ops/site.ts"

const zone = "America/Menominee"
const request = "Schedule game night tomorrow from 6 to 8 pm."
const local = (date: string, time: string) => instant(date, time, zone)
const calendarId = "private@group.calendar.google.com"
const endpoint =
  "https://www.googleapis.com/calendar/v3/calendars/" + encodeURIComponent(calendarId) + "/events/exact1"
function setup(t: TestContext, access = { conditionalMoves: true, conditionalRemovals: true }) {
  const root = mkdtempSync(join(tmpdir(), "attache-moves-")),
    clock = new ManualClock()
  const lab = fixture(root, { clock, persist: false })
  t.after(() => {
    lab.close()
    rmSync(root, { recursive: true, force: true })
  })
  const { store } = lab
  const q = {
    gets: 0,
    creates: 0,
    patches: 0,
    removals: 0,
    hideDeleted: false,
    wrongDeleted: false,
    changedAtDelete: false,
    hollow: false,
    retain: false,
    missing: false,
    drop: false,
    postpone: false,
    wrong: false,
    veto: false,
    shadow: false,
    omit: false,
    late: false,
    conflict: false,
    change: false,
    revoked: false,
  }
  const row: Record<string, unknown> = {
    id: "exact1",
    etag: '"before"',
    status: "confirmed",
    visibility: "private",
    creator: { self: true },
    organizer: { self: true },
  }
  const seen: string[] = []
  const api = new Http("https://composio.invalid/api/v3.1", undefined, async (url, init) => {
    const body = JSON.parse(String(init.body)),
      account = body.connected_account_id,
      args = body.arguments
    const reply = (data: unknown) => Response.json({ successful: true, data })
    assert.equal(body.user_id, "me")
    seen.push(account)
    if (url.pathname.endsWith("/GOOGLECALENDAR_EVENTS_LIST")) {
      if (q.missing && account === "two") return new Response(null, { status: 503 })
      if (
        (q.conflict || (q.late && q.gets > 0)) &&
        account === "one" &&
        Date.parse(args.timeMin) >= local("2026-12-13", "00:00")
      )
        return reply({
          items: [
            {
              id: "other",
              status: "tentative",
              summary: "Conflict",
              start: { dateTime: args.timeMin },
              end: { dateTime: args.timeMax },
            },
          ],
        })
      const view = q.retain && q.removals ? { ...row, status: "confirmed" } : row
      return reply({ items: account === "assistant" && row.start ? [view] : [] })
    }
    assert.equal(account, "assistant")
    if (url.pathname.endsWith("/GOOGLECALENDAR_CREATE_EVENT")) {
      q.creates++
      assert.equal(args.calendar_id, calendarId)
      Object.assign(row, {
        summary: args.summary,
        start: { dateTime: args.start_datetime },
        end: { dateTime: args.end_datetime },
      })
      if (q.omit) throw Error("unconfirmed id")
      return reply({ id: row.id })
    }
    assert.equal(url.pathname, "/api/v3.1/tools/execute/proxy")
    assert.equal(body.endpoint, endpoint)
    if (body.method === "GET") {
      q.gets++
      assert.equal(body.body, undefined)
      if (q.removals && q.hideDeleted) return Response.json({ status: 404, data: {} })
      if (q.removals && q.wrongDeleted)
        return Response.json({ status: 200, data: { id: "foreign", status: "cancelled" } })
      if (q.postpone && q.patches) return Response.json({ status: 500 })
      if (q.wrong && q.patches) return Response.json({ data: { ...row, id: "other" }, status: 200 })
      return Response.json({ data: row, status: 200 })
    }
    if (body.method === "DELETE") {
      q.removals++
      assert.deepEqual(body.parameters, [
        { name: "If-Match", type: "header", value: row.etag },
        { name: "sendUpdates", type: "query", value: "none" },
      ])
      assert.equal(body.body, undefined)
      if (q.changedAtDelete) return Response.json({ status: 412, data: {} })
      if (!q.hollow) Object.assign(row, { etag: '"deleted"', status: "cancelled" })
      if (q.drop) throw Error("connection ended")
      return Response.json({ status: 204, data: null })
    }
    assert.equal(body.method, "PATCH")
    q.patches++
    assert.deepEqual(
      body.parameters.filter((p: { name: string }) => p.name !== "fields"),
      [
        { name: "If-Match", type: "header", value: row.etag },
        { name: "sendUpdates", type: "query", value: "none" },
      ],
    )
    assert.deepEqual(Object.keys(body.body).sort(), ["end", "start"])
    for (const item of [body.body.start, body.body.end]) {
      assert.equal(item.timeZone, zone)
      assert.ok(Number.isSafeInteger(Date.parse(item.dateTime)))
    }
    if (q.veto) return Response.json({ status: 412, data: {} })
    Object.assign(row, body.body, { etag: '"v' + q.patches + '"' })
    if (q.drop) throw Error("response lost")
    return Response.json({ data: row, status: 200 })
  })
  api.auth = async () => {
    if (q.revoked && q.gets > 0) for (const row of store.rows("grant")) store.remove("grant", row.id)
    if (q.change && q.gets > 0) store.put("read-epoch", "calendar", { revision: 70, at: clock.now() })
    return {}
  }
  const accounts = new Composio(
    api,
    {
      identity: "me",
      version: "known",
      mail: {},
      ...access,
      calendars: [
        { role: "owner", account: "one", name: "one", zone, calendar: "primary" },
        { role: "owner", account: "two", name: "two", zone, calendar: "primary" },
        { role: "assistant", account: "assistant", name: "mine", zone, calendar: calendarId },
      ],
    },
    clock,
  )
  lab.install.plans.binding = {
    target: "mine",
    read: accounts.calendar.bind(accounts),
    write: accounts.inferred(store),
    move: accounts.moves(store),
    remove: accounts.removals(store),
  }
  lab.install.wiring.lookup!.calendar = (s) => accounts.calendar(clock.now(), clock.now() + 24 * hour * 7, s)
  const ask = (text: string, extra: Partial<Input> = {}) => lab.app.receive(lab.world.turn(text, extra))
  return { ...lab, clock, q, ask, row, seen }
}

test("an authenticated correction moves the same calendar ID, refreshes its proof, and keeps duration unless the owner gives a new range", async (t) => {
  const { app, q, ask, row, clock, store, world, seen } = setup(t)
  const start = await ask(request)
  assert.equal(start.state, "done")
  assert.equal(q.creates, 1)
  assert.equal(q.patches, 0)
  seen.length = 0
  clock.advance(minute)
  const turn = world.turn("Actually Sunday.")
  const first = await app.receive(turn)
  assert.equal(first.id, start.id)
  assert.equal(first.revision, 2)
  assert.equal(first.state, "done", first.outcome?.text)
  assert.match(first.outcome!.text, /Moved game night to Sun, Dec 13, 6:00 PM CST – 8:00 PM CST/)
  assert.equal((await app.receive(turn)).revision, 2)
  assert.equal(q.patches, 1)
  assert.ok(["one", "two", "assistant"].every((id) => seen.includes(id)))
  const later = await ask("Move it to 7 pm.")
  assert.equal(later.id, start.id)
  assert.match(later.outcome!.text, /7:00 PM.*9:00 PM/)
  const end = await ask("Actually, Monday from 8 to 9 pm.")
  assert.equal(end.state, "done", end.outcome?.text)
  assert.equal(end.revision, 4)
  assert.match(end.outcome!.text, /Mon, Dec 14, 8:00 PM.*9:00 PM/)
  assert.equal(q.creates, 1)
  assert.equal(q.patches, 3)
  assert.equal(row.id, "exact1")
  assert.equal(store.rows("effect", { group: start.id, status: "verified" }).length, 4)
  assert.equal(store.rows("grant").length, 1)
  assert.equal((await ask("How long is it?")).outcome?.text, "1 hr.")
})
test("an unconfirmed create ID, changed account scope, guest, meeting link, recurrence or new version cannot authorize an edit", async (t) => {
  for (const unsafe of [
    { etag: '"edited"' },
    { attendees: [{ displayName: "Other person" }] },
    { attendeesOmitted: true },
    { locked: true },
    { recurrence: ["RRULE:FREQ=DAILY"] },
    { recurringEventId: "other" },
    { visibility: "default" },
    { organizer: { self: false } },
    { creator: { self: false } },
    { conferenceData: {} },
    { location: "Unknown room" },
    { summary: "Something different" },
    { status: "cancelled" },
  ]) {
    const { q, row, ask } = setup(t)
    await ask(request)
    Object.assign(row, unsafe)
    const r = await ask("Actually Sunday.")
    assert.equal(r.state, "failed", JSON.stringify(unsafe))
    assert.equal(q.patches, 0)
    assert.equal(q.creates, 1)
  }
  const { q, ask } = setup(t)
  q.omit = true
  assert.equal((await ask(request)).state, "done")
  assert.equal((await ask("Sunday*")).state, "failed")
  assert.equal(q.patches, 0)
  assert.equal(q.gets, 0)
})
test("the calendar is checked again at dispatch. Competing holds, a version change, missing accounts and revocation block the change", async (t) => {
  for (const condition of ["missing", "conflict", "late", "change", "revoked"] as const) {
    const { q, ask, row } = setup(t)
    await ask(request)
    q[condition] = true
    const r = await ask("Actually Sunday.")
    assert.equal(r.state, "failed", condition)
    assert.equal(q.creates, 1)
    assert.equal(q.patches, 0)
    assert.deepEqual(row.start, { dateTime: iso(local("2026-12-12", "18:00")) })
  }
  const { q, ask, row } = setup(t)
  await ask(request)
  q.veto = true
  const r = await ask("Actually Sunday.")
  assert.equal(r.state, "failed")
  assert.equal(q.patches, 1)
  assert.deepEqual(row.start, { dateTime: iso(local("2026-12-12", "18:00")) })
})
test("a lost calendar update reconciles only the original private event, without another PATCH", async (t) => {
  const { q, ask, clock, app, world } = setup(t)
  await ask(request)
  q.drop = q.postpone = true
  const waiting = await ask("Actually Sunday.")
  assert.equal(waiting.state, "waiting", waiting.outcome?.text)
  q.postpone = false
  q.wrong = true
  clock.advance(minute)
  await app.tick(true)
  assert.equal(app.inbox.get(waiting.id)?.state, "waiting")
  q.wrong = false
  clock.advance(minute)
  await app.tick(true)
  const result = app.inbox.get(waiting.id)!
  assert.equal(result.state, "done", result.outcome?.text)
  assert.match(result.outcome!.text, /Moved game night to Sun/)
  assert.equal(
    world.transport.messages(waiting.id).filter((m) => m.revision === 2 && m.kind === "answer").length,
    1,
  )
  assert.equal(q.patches, 1)
  assert.equal(q.creates, 1)
})
test("a user edit must still name the same event and cannot reuse an older session or another device", async (t) => {
  const { q, ask } = setup(t)
  const start = await ask(request, { message: "source" })
  const changed = await ask("Schedule game night Sunday from 7 to 9 pm.", { message: "source", revision: 2 })
  assert.equal(changed.id, start.id)
  assert.equal(changed.state, "done", changed.outcome?.text)
  assert.equal(q.patches, 1)
  await ask("Schedule another plan Sunday from 7 to 9 pm.", { message: "source", revision: 3 })
  assert.equal(q.creates, 1)
  assert.equal(q.patches, 1)
  for (const reason of ["device", "reset", "too old", "ambiguous", "other conversation", "wrong kind"]) {
    const lab = setup(t)
    await lab.ask(request, { device: "a", message: "source" })
    if (reason === "too old") lab.clock.advance(11 * minute)
    if (reason === "reset") await lab.ask("/reset")
    const text =
      reason === "ambiguous"
        ? "Actually 7"
        : reason === "wrong kind"
          ? "Actually Sunday and invite Bea"
          : "Actually Sunday."
    await lab.ask(text, {
      device: reason === "device" ? "b" : "a",
      thread: reason === "other conversation" ? "chat" : "main",
      reply: reason === "reset" ? { venue: "owner-dm", thread: "main", message: "source" } : undefined,
    })
    assert.equal(lab.q.patches, 0, reason)
    assert.equal(lab.q.creates, 1, reason)
  }
})
test("changing only a day preserves wall time across DST and refuses a skipped or ambiguous clock time", () => {
  const start = local("2027-03-13", "12:45")
  const prior = { title: "Coffee", start, end: start + hour }
  const result = changedPlan(prior, "Make it Sunday.", start - hour, zone, false)
  assert.equal(result?.start, local("2027-03-14", "12:45"))
  assert.equal(result?.end, local("2027-03-14", "13:45"))
  assert.equal(changedPlan(prior, "Move it to Sunday at 2:15 am", start - hour, zone, false), undefined)
  assert.equal(changedPlan(prior, "Actually November.", start - hour, zone, false), undefined)
  const fall = { ...prior, start: local("2027-11-06", "09:15"), end: local("2027-11-06", "10:15") }
  assert.equal(changedPlan(fall, "Move it to Sunday at 1:30 am", fall.start - hour, zone, false), undefined)
  for (const text of [
    "Cancel it tomorrow",
    "What if it were Friday?",
    "Actually move it and invite Jim",
    "Move it to Friday, maybe",
    "Change the meeting tomorrow",
    "Tell her Sunday instead",
  ])
    assert.equal(calendarCorrection(text), false, text)
})
test("connected moves require the conditional proxy binding", () => {
  const base = exampleSite()
  const site = { ...base, accounts: { ...base.accounts, conditionalMoves: true } }
  assert.throws(() => parseSite(site))
  site.settings.bindings.composio = "https://composio.invalid/api/v3.1"
  assert.doesNotThrow(() => parseSite(site))
})

test("clarification preserves the day and event through a rejected time and never treats another device as the answer", async (t) => {
  const { q, ask } = setup(t)
  const old = await ask(request)
  const early = await ask("Actually Sunday at 7.")
  assert.match(early.outcome!.text, /7 AM or 7 PM/)
  assert.equal(q.patches, 0)
  q.conflict = true
  const clash = await ask("PM.")
  assert.match(clash.outcome!.text, /overlaps/)
  assert.equal(q.patches, 0)
  q.conflict = false
  const same = await ask("Actually Saturday.")
  assert.match(same.outcome!.text, /already at that time/)
  const next = await ask("Move it to Sunday at 8.")
  assert.match(next.outcome!.text, /8 AM or 8 PM/)
  const moved = await ask("8 pm")
  assert.equal(moved.id, old.id)
  assert.equal(moved.state, "done", moved.outcome?.text)
  assert.match(moved.outcome!.text, /Sun, Dec 13, 8:00 PM CST – 10:00 PM/)
  assert.equal(q.patches, 1)
  assert.equal(q.creates, 1)
  const what = await ask("Actually 9.")
  assert.match(what.outcome!.text, /9 AM or 9 PM/)
  await ask("PM", { device: "a different device" })
  assert.equal(q.patches, 1)
})
test("a plain time of day or a competing revision cannot expand a missing confirmation", async (t) => {
  for (const answer of ["I suppose", "7 pm and invite two friends", "yes", "8 pm", "7 am or 7 pm"]) {
    const { ask, q } = setup(t)
    await ask(request)
    await ask("Move it to 7.")
    await ask(answer)
    assert.equal(q.patches, 0, answer)
  }
})

test("a time-only correction after a collision stays on the day the owner was trying to select", async (t) => {
  const { q, ask } = setup(t)
  await ask(request)
  q.conflict = true
  const stop = await ask("Move it to Sunday at 4 pm")
  assert.match(stop.outcome!.text, /overlap/)
  q.conflict = false
  await ask("Actually 5")
  const moved = await ask("PM")
  assert.match(moved.outcome!.text, /Sun, Dec 13, 5:00 PM/)
  assert.equal(q.patches, 1)
})
test("an AM or PM answer just after midnight preserves the meaning of tomorrow", async (t) => {
  const { clock, ask, q } = setup(t)
  clock.value = local("2026-12-11", "23:59")
  await ask("Schedule game night Monday from 6 to 8 pm.")
  await ask("Move it to tomorrow at 7")
  clock.advance(2 * minute)
  const moved = await ask("7 pm")
  assert.match(moved.outcome!.text, /Sat, Dec 12, 7:00 PM/)
  assert.equal(q.patches, 1)
})

const remove = "Take that off my calendar."
test("A private calendar removal uses its own scoped delete grant, conditional request and positive readback", async (t) => {
  for (const moved of [false, true]) {
    const { ask, q, world, store, app, row } = setup(t, {
      conditionalMoves: moved,
      conditionalRemovals: true,
    })
    const created = await ask(request)
    assert.equal(store.rows("calendar-slot").length, 1)
    if (moved) {
      assert.equal((await ask("Move it half an hour earlier")).state, "done")
      assert.equal(store.rows("calendar-slot").length, 0)
    }
    const turn = world.turn("Actually, take that off my calendar.")
    const removed = await app.receive(turn)
    assert.equal(removed.state, "done", removed.outcome?.text)
    assert.notEqual(removed.id, created.id)
    assert.match(
      removed.outcome!.text,
      moved ? /Removed .*game night.*5:30 PM/ : /Removed .*game night.*6:00 PM/,
    )
    const grants = store
      .rows<{ operation: string; basis: string; resource: string; source: { ref: string } }>("grant")
      .filter((r) => r.data.operation === "delete")
    assert.equal(grants.length, 1)
    assert.equal(grants[0].data.basis, "explicit")
    assert.equal(grants[0].data.resource, "mine")
    assert.equal(grants[0].data.source.ref, removed.current)
    assert.equal(row.status, "cancelled")
    assert.equal(store.rows("calendar-slot").length, 0)
    assert.equal(store.rows("calendar-owned").length, 0)
    await app.receive(turn)
    assert.equal(q.removals, 1)
    assert.equal(q.creates, 1)
    assert.equal(q.gets, moved ? 4 : 2)
    assert.equal(q.patches, Number(moved))
    assert.deepEqual(removed.outcome?.evidence, ["exact1"])
  }
})
test("Unknown or contradictory deletion receipts stay pending and recover with just reads", async (t) => {
  for (const reason of ["hideDeleted", "wrongDeleted", "hollow", "retain"] as const) {
    const { ask, q, app, clock, world, row, store } = setup(t)
    await ask(request, { message: "creation" })
    q[reason] = true
    q.drop = reason === "hideDeleted"
    const waiting = await ask(remove)
    assert.equal(waiting.state, "waiting", reason + " " + waiting.outcome?.text)
    assert.equal(store.rows("calendar-slot").length, 1)
    assert.equal(q.removals, 1)
    if (reason === "hollow") {
      const duplicate = await ask(remove, {
        reply: { venue: "owner-dm", thread: "main", message: "creation" },
      })
      assert.equal(duplicate.state, "failed")
      assert.equal(q.removals, 1)
    }
    q[reason] = false
    Object.assign(row, { status: "cancelled", etag: '"gone"' })
    clock.advance(minute)
    await app.tick(true)
    const result = app.inbox.get(waiting.id)!
    assert.equal(result.state, "done", result.outcome?.text)
    assert.equal(q.removals, 1)
    assert.equal(store.rows("calendar-slot").length, 0)
    assert.equal(world.transport.messages(waiting.id).filter((m) => m.kind === "answer").length, 1)
  }
})
test("A guest, recurrence, external notes, stale tag, changed event, missing service or lost permission prevents removal", async (t) => {
  for (const unsafe of [
    { attendees: [{ self: true }] },
    { attendeesOmitted: true },
    { description: "new notes" },
    { locked: true },
    { recurrence: ["RRULE:FREQ=DAILY"] },
    { recurringEventId: "first" },
    { visibility: "public" },
    { organizer: { self: false } },
    { creator: { self: false } },
    { etag: '"updated"' },
    { summary: "another title" },
    { location: "new location" },
    { conferenceData: {} },
    { attachments: [{}] },
    { source: { url: "https://example.invalid" } },
    { extendedProperties: { private: { a: 1 } } },
  ]) {
    const { row, ask, q } = setup(t)
    await ask(request)
    Object.assign(row, unsafe)
    assert.equal((await ask(remove)).state, "failed", JSON.stringify(unsafe))
    assert.equal(q.removals, 0)
  }
  for (const flag of ["omit", "revoked", "change", "missing", "changedAtDelete"] as const) {
    const { row, q, ask } = setup(t)
    if (flag === "omit") q.omit = true
    await ask(request)
    q[flag] = true
    const result = await ask(remove)
    assert.equal(result.state, "failed", flag + " " + result.outcome?.text)
    assert.equal(q.removals, Number(flag === "changedAtDelete"))
    assert.equal(row.status, "confirmed")
  }
})
test("Removal authority never comes from quoted, conditional, hypothetical, vague or edited text", async (t) => {
  for (const text of [
    "Actually take it off my calendar",
    "Please remove that from my calendar",
    "Can you delete that calendar entry?",
    "On second thought, undo that calendar block.",
    "Could you take that one off the calendar, please?",
  ])
    assert.equal(calendarRemoval(text), true, text)
  for (const text of [
    "Cancel it.",
    "Delete it",
    "Never mind",
    "Remove all events",
    "Forget that",
    "/stop",
    "Remove it from my calendar?",
    "If it rains, remove it from my calendar",
    "Take it off my calendar unless he's coming.",
    "What if I take it off my calendar?",
    "Delete that calendar event and send a text",
    "She said remove that from my calendar",
    '"Take that off my calendar."',
    "Actually move it",
  ]) {
    assert.equal(calendarRemoval(text), false, text)
    const { q, ask } = setup(t)
    await ask(request)
    await ask(text)
    assert.equal(q.removals, 0, text)
  }
  for (const reason of [
    "shared",
    "device",
    "stale",
    "edited",
    "reply",
    "thread",
    "reset",
    "forwarded",
    "unrelated",
  ]) {
    const { q, ask, clock } = setup(t)
    await ask(request, { message: "creation", device: "a" })
    if (reason === "stale") clock.advance(10 * minute)
    if (reason === "reset") await ask("/reset", { device: "a" })
    if (reason === "unrelated") await ask("What time is it?", { device: "a" })
    const action = ask(remove, {
      device: reason === "device" ? "b" : "a",
      thread: reason === "thread" ? "other" : "main",
      message: reason === "edited" ? "creation" : "new",
      revision: reason === "edited" ? 2 : 1,
      direct: reason !== "forwarded",
      audience: reason === "shared" ? "shared" : "owner",
      reply: reason === "reply" ? { venue: "owner-dm", thread: "main", message: "unverified" } : undefined,
    })
    if (reason === "forwarded") await assert.rejects(action, /auth/)
    else await action
    assert.equal(q.removals, 0, reason)
  }
})
test("Enabling event moves does not enable deletion. Removal needs a separate compatible binding", async (t) => {
  const { q, ask } = setup(t, { conditionalMoves: true, conditionalRemovals: false })
  await ask(request)
  assert.equal((await ask(remove)).state, "failed")
  assert.equal(q.removals, 0)
  const base = exampleSite()
  const site = { ...base, accounts: { ...base.accounts, conditionalRemovals: true } }
  assert.throws(() => parseSite(site))
  site.settings.bindings.composio = "https://composio.invalid/api/v3.1"
  assert.doesNotThrow(() => parseSite(site))
})
