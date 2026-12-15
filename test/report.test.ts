import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { day, hour, key, ManualClock, minute, sha, token } from "../src/core/util.ts"
import { fixture } from "../src/fixture/app.ts"
import { exampleInputs, people } from "../src/fixture/morning.ts"
import { jobLine, sections, type Story } from "../src/reports/compiler.ts"
import { publicBrief, renderText } from "../src/reports/output.ts"
import { rank } from "../src/reports/contacts.ts"
import { serve } from "../src/core/server.ts"
import type { MemoryRecord } from "../src/memory/service.ts"
import type { Material } from "../src/reports/attention.ts"

function lab(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "attache-report-")),
    clock = new ManualClock(Date.parse("2026-12-14T12:00:00Z"))
  const rig = fixture(root, { clock, persist: false })
  t.after(() => {
    rig.close()
    rmSync(root, { recursive: true, force: true })
  })
  return { ...rig, clock, root, morning: rig.install.morning!, attention: rig.install.attention }
}
test("AT09 one owner-wide attention budget, mute, material change and final deadline without nagging", async (t) => {
  const { attention: a, clock, install } = lab(t)
  const desk = install.decisions
  const m: Material = { subject: "door battery", facts: { part: "Door", value: 20 } }
  a.seen(m, "shown", "dm")
  assert.equal(a.why({ ...m, subject: " DOOR Battery ", facts: { value: 20, part: "door" } }), "unchanged")
  a.mute(m.subject)
  const changed = { ...m, facts: { ...m.facts, value: 12 } }
  assert.equal(a.why(changed), "muted")
  a.mute(m.subject, false)
  assert.equal(a.why(changed), undefined)
  a.seen(changed, "acknowledged", "tv")
  assert.equal(a.why(changed), "known")
  const d = { ...m, subject: "music plan", deadline: clock.now() + 4 * day }
  a.seen(d, "shown", "dm")
  clock.advance(day)
  assert.equal(a.why(d), undefined)
  a.seen(d, "shown", "next")
  assert.equal(a.why(d), "unchanged")
  const card = {
    id: "a",
    question: "Extend it?",
    reason: "The window ends tonight.",
    answer: "Reply yes.",
    recommendation: "Take one more day.",
    subject: "draft",
    blocked: true,
    searched: true,
    needsOwner: true,
    ready: true,
    expires: clock.now() + day,
  }
  assert.equal(a.offer({ ...card, searched: false }), false)
  assert.ok(a.offer(card))
  assert.equal(a.offer({ ...card, id: "other" }), false)
  assert.equal(a.candidates("urgent").length, 0)
  const proof = await desk.night()
  assert.ok(proof.delivered)
  assert.deepEqual(await desk.night(), proof)
  a.respond("a", "ignore")
  for (let i = 1; i < 4; i++)
    assert.ok(a.offer({ ...card, id: "case" + i, question: "Choose " + i + "?", harmBeforeGoodnight: true }))
  await desk.poll()
  await desk.poll()
  assert.equal(a.candidates("urgent").length, 0)
  assert.equal(a.store.rows("attention-receipt").length, 3)
  assert.equal(a.respond("case1", "later").after, undefined)
  clock.advance(day)
  assert.equal(a.candidates("goodnight").length, 0)
})
test("AT15 dead writers, lost DM ack, frozen player and offline archive recover independently", async (t) => {
  const { morning, world, reports, memory, store } = lab(t)
  let calls = 0
  reports.writers = [
    async () => {
      calls++
      throw Error()
    },
    async () => {
      calls++
      return []
    },
    async () => {
      calls++
      throw Error()
    },
  ]
  const collect = reports.gather
  reports.gather = async (q, s) => {
    const input = await collect(q, s)
    for (const f of input.feeds) if (["wave", "local"].includes(f.id)) f.state = "unavailable"
    return input
  }
  reports.tv.stuck = true
  world.transport.disconnect = 1
  memory.offline = true
  const { report, status } = await morning.run({ alarm: true })
  assert.equal(calls, 2)
  assert.equal(report.writer, "deterministic")
  assert.ok(report.quality.includes("writer unavailable"))
  assert.deepEqual(report.skipped.sort(), ["local (0m)", "wave (0m)"])
  assert.ok(report.items.some((x) => x.section === "news"))
  assert.equal(report.sections.news, "degraded")
  assert.ok(status.markdown && status.artifact && status.video && status.fallback)
  assert.ok(!status.dm && !status.memory && !status.playing)
  assert.deepEqual(status.issues.sort(), ["dm", "memory", "playback"])
  assert.equal(store.get("morning-cursor", "local"), undefined)
  const posted = world.transport.messages(report.id)[0]
  memory.offline = false
  reports.tv.stuck = false
  const recovered = await morning.run({ alarm: true })
  assert.ok(recovered.status.playing && recovered.status.memory && recovered.status.dm)
  assert.deepEqual(recovered.status.issues, [])
  assert.equal(reports.tv.alarms, 1)
  assert.equal(reports.tv.starts, 1)
  assert.equal(reports.tv.renders, 1)
  assert.equal(world.transport.messages(report.id).filter((x) => x.id === posted.id).length, 1)
  assert.equal(calls, 2)
  assert.equal(world.db.rows<MemoryRecord>("memory").filter((x) => x.data.kind === "report").length, 1)
  assert.ok(!world.transport.messages(report.id).some((m) => m.text.includes("**Jobs**")))
  assert.ok(renderText(report, "archive").includes("## Jobs"))
  assert.equal(store.get("morning-cursor", "local"), undefined)
  assert.ok(store.get("morning-cursor", "changes"))
  const before = world.transport.sends
  await morning.run({ alarm: true })
  assert.equal(world.transport.sends, before)
})
test("the alarm survives a hung gather and a disconnected display, forbids yesterday's video and shared-room private playback", async (t) => {
  const { morning, clock, reports } = lab(t)
  const prior = await morning.run()
  clock.advance(day)
  const original = reports.gather
  let release!: () => void
  const pending = new Promise<void>((r) => {
    release = r
  })
  reports.gather = async (q, s) => {
    await pending
    return original(q, s)
  }
  reports.tv.offline = true
  const build = morning.run()
  const wake = await morning.alarm()
  assert.ok(wake.fallback)
  assert.equal(wake.playing, undefined)
  release()
  const today = await build
  assert.notEqual(prior.report.id, today.report.id)
  assert.ok(today.status.fallback)
  assert.equal(today.status.video, undefined)
  assert.equal(reports.tv.starts, 0)
  reports.tv.offline = false
  reports.tv.audience = "shared"
  assert.equal((await morning.run({ alarm: true })).status.playing, undefined)
  assert.equal(reports.tv.alarms, 1)
})
test("QR routes expire, revoke and authorize an item only. Voice and glasses resolve late references without triggering actions", async (t) => {
  const { morning, app, world, clock, install, store } = lab(t)
  const { report } = await morning.run()
  const secret = token()
  const server = serve({
    jobs: install.jobs,
    clients: [{ id: "phone", role: "owner", project: "fixture", environment: "fixture" }],
    credentials: async () => secret,
    page: morning.links.page,
    readiness: () => ({ ok: true, mode: "fixture", gaps: [] }),
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const addr = server.address()
  assert.ok(addr && typeof addr !== "string")
  const path = (n: number) => new URL(morning.links.issue(report, report.items[n - 1])).pathname
  const get = (url: string, auth = false) =>
    fetch("http://127.0.0.1:" + addr.port + url, {
      headers: auth ? { authorization: "Bearer " + secret } : {},
    })
  const privatePath = path(3),
    shared = report.items.find((x) => x.sensitivity === "shared-safe")!,
    publicPath = path(shared.n)
  assert.equal((await get(privatePath)).status, 404)
  assert.equal((await get(privatePath, true)).status, 200)
  assert.equal((await get(publicPath)).status, 200)
  assert.equal((await get(publicPath.replace("/" + shared.n + "/", "/3/"), true)).status, 404)
  assert.equal(store.rows("grant").length, 0)
  clock.advance(day)
  await morning.run()
  const r = await app.receive(
    world.turn("open three", { source: "glasses", device: "glasses", selection: report.id }),
  )
  assert.equal(r.outcome?.text, report.items[2].card)
  const down = await app.receive(
    world.turn("thumbs down on two", { source: "speaker", venue: "clock", selection: report.id }),
  )
  assert.equal(down.state, "done")
  assert.equal(install.attention.why(report.selected[1]), "down")
  morning.links.revoke(report.id, 3)
  assert.equal((await get(privatePath, true)).status, 404)
  clock.advance(30 * day)
  assert.equal((await get(publicPath, true)).status, 404)
  assert.equal(store.rows("effect").length, 0)
})
test("fresh filters, health constraints, actual event floor, writer cannot erase facts or send broken links", async (t) => {
  const { reports, morning, clock } = lab(t)
  const input = exampleInputs(clock.now())
  const shadow = input.entries.find((x) => x.section === "events")!
  const add = (ref: string, base: Story, extra: Partial<Story>) =>
    input.entries.push({ ...base, subject: ref, ref, ...extra })
  add("old", shadow, { existingPlan: true })
  add("health", input.entries[1], { kind: "health" })
  add("invalid", shadow, { links: ["https://fixture.invalid/absent"] })
  add("timed-out", input.entries[3], { observed: clock.now() - 8 * day })
  add("duplicate", input.entries[3], { subject: input.entries[3].subject })
  add("arriving later", input.entries[3], { known: clock.now() + minute })
  reports.gather = async () => input
  reports.writers.unshift(async () => [])
  const { report, status } = await morning.run()
  assert.equal(report.writer, "alternate")
  assert.ok(!status.linkGaps)
  assert.deepEqual(report.items.filter((x) => x.section === "events").length, 3)
  assert.ok(report.dispositions.some((x) => x.reason === "duplicate"))
  for (const ref of ["old", "health", "invalid", "timed-out", "arriving later"]) {
    assert.ok(!report.selected.some((x) => x.ref === ref))
    assert.ok(report.dispositions.some((x) => x.ref === ref))
  }
  assert.ok(report.quality.includes("unverified links withheld"))
  assert.ok(!renderText(report, "dm").includes("fixture.invalid"))
  const line = jobLine(
    { at: clock.now() - 31 * minute, fresh: 20, total: 20, exceptions: [], repairs: 1 },
    clock.now(),
    report.zone,
  )
  assert.match(line, /WATCHER SILENT/)
})
test("30 dated editions cover late changes once, 14-day content and contact replay, dual archives, and a single repair for a recurring gap", async (t) => {
  const { reports, morning, clock, world, store } = lab(t)
  const late = "The studio added a pickup lane this morning."
  const collect = reports.gather
  let cycle = 0,
    repairs = 0,
    final = false
  reports.gather = async (q, s) => {
    const f = await collect(q, s)
    if (cycle >= 15 && cycle <= 18) f.feeds.find((x) => x.id === "wave")!.state = "unavailable"
    if (cycle === 0 && final)
      f.entries.push({
        ...f.entries[0],
        priority: 999,
        ref: "lane",
        card: late,
        subject: "lane",
        facts: { place: "studio" },
      })
    return f
  }
  reports.repair = async () => {
    repairs++
  }
  const picks: string[] = [],
    dates = new Set<string>()
  let inRange = 0,
    events = 0
  for (; cycle < 30; cycle++) {
    const draft = await morning.run({ draft: true })
    if (cycle === 0) assert.ok(!draft.report.items.some((x) => x.card === late))
    final = true
    clock.advance(minute)
    const { report, status } = await morning.run({ alarm: true })
    if (cycle === 0) assert.equal(report.items[0].card, late)
    dates.add(report.date)
    const paths = morning.paths(report.date)
    assert.deepEqual(
      JSON.parse(readFileSync(paths.artifact, "utf8")),
      JSON.parse(JSON.stringify(publicBrief(report))),
    )
    assert.equal(sha(readFileSync(paths.markdown)), status.markdown)
    assert.equal(status.memory, status.markdown)
    assert.deepEqual(status.issues, [])
    assert.equal(Object.keys(report.sections).length, Object.keys(sections).length)
    assert.ok(report.items.some((x) => x.section === "jobs"))
    assert.ok(report.items.every((x, i) => x.n === i + 1 && x.evidence.length))
    if (report.contact) picks.push(report.contact.id)
    if (cycle < 14) {
      inRange += Number(report.wordCount >= 400 && report.wordCount <= 700)
      events += report.items.filter((x) => x.section === "events" && x.links.length).length
    }
    const total = world.transport.sends
    await morning.run()
    assert.equal(total, world.transport.sends)
    assert.ok(status.playing && status.dm && !status.late)
    clock.advance(day - minute)
  }
  assert.equal(repairs, 1)
  assert.equal(dates.size, 30)
  assert.ok(inRange >= 12)
  assert.ok(events / 14 >= 2.5)
  assert.equal(new Set(picks.slice(0, 23)).size, 23)
  assert.equal(world.db.rows("memory").length, 30)
  assert.equal(store.rows("section-repair").length, 0)
})
test("no suggestion for held, conflicted, recent, unidentified or stale relationships", (t) => {
  const { install, clock } = lab(t),
    now = clock.now(),
    [p] = people(now)
  assert.ok(rank(p, now))
  for (const bad of [
    { knownSilence: true },
    { space: true },
    { work: true },
    { dating: true },
    { conflict: true },
    { hold: true },
    { resolved: false },
    { checked: now - 49 * hour },
    { exchanges: [...p.exchanges, { ...p.exchanges[0], at: now }] },
  ])
    assert.equal(rank({ ...p, ...bad }, now), undefined)
  assert.equal(install.contacts.select([p], false), undefined)
  install.contacts.shown(p, "today")
  clock.advance(23 * day)
  assert.equal(install.contacts.select([{ ...p, checked: clock.now() }], true), undefined)
  install.contacts.acted(p.id, now)
  assert.ok(install.contacts.select([{ ...p, checked: clock.now() }], true))
  assert.equal(key("contact", p.id).length, 32)
})

test("a dated edition and a direct reply bind the intended report, without falling back to today after revocation or cleanup", async (t) => {
  const { morning, app, world, clock, store } = lab(t)
  const { report: first, status } = await morning.run()
  const event = first.items.find((i) => i.section === "events")!
  const letter = app.outbox.letters(status.outbox!)[0]
  const { origin } = letter.message
  const reply = { message: letter.receipt!.remote, venue: origin.venue, thread: origin.thread }
  const open = (text: string, selection?: string) =>
    app.receive(world.turn(text, { selection, venue: origin.venue, thread: origin.thread, reply }))
  clock.advance(day)
  const today = (await morning.run()).report
  assert.notEqual(first.id, today.id)
  assert.notEqual(today.items[event.n - 1].card, event.card)
  const original = await open("Open item " + event.n)
  assert.equal(original.outcome?.text, event.card)
  assert.equal((await open("Show " + event.n, today.id)).state, "failed")
  assert.equal((await open("Open " + event.n + " from today’s report")).state, "failed")
  assert.equal(
    (await app.receive(world.turn("Open number " + event.n + " from yesterday's report"))).outcome?.text,
    event.card,
  )
  assert.equal(
    (await app.receive(world.turn("Open " + event.n, { selection: key("unrelated") }))).state,
    "failed",
  )
  const url = morning.links.issue(first, event)
  morning.links.revoke(first.id, event.n)
  assert.equal((await open("Open " + event.n)).state, "failed")
  assert.equal(morning.links.access(new URL(url).pathname, true), undefined)
  clock.advance(29 * day)
  store.maintain()
  assert.throws(() => morning.links.issue(first, event), /expired/)
  assert.equal((await open("Open " + event.n)).state, "failed")
  assert.equal(store.rows("report-route", { group: first.id }).length, 0)
  assert.equal(store.rows("effect").length, 0)
})
test("a numbered morning item can become one exact private appointment, with fresh source, link, calendar and receipt checks", async (t) => {
  for (const flow of ["number", "follow-up", "reply", "prior edition"]) {
    const { morning, app, world, clock, install, provider } = lab(t)
    const { report, status } = await morning.run()
    const item = report.items.find((x) => x.card.includes("Eastside Listening Room"))!
    const story = report.selected[item.n - 1]
    const { event } = story
    const port = install.outings!.port
    let reads = 0,
      links = 0
    port.listings = async () => {
      reads++
      // A fresh snapshot may have a different ingestion identity. The actual
      // offer must be identical to the one the owner selected.
      return {
        complete: true,
        stories: [
          {
            ...story,
            ref: "latest",
            rev: story.rev + 1,
            observed: clock.now(),
            known: clock.now(),
            event: { ...event!, checked: clock.now(), radar: clock.now() },
          },
        ],
      }
    }
    port.link = async (url) => {
      links++
      return url === item.links[0]
    }
    const sent = app.outbox.letters(status.outbox!)[0],
      origin = sent.message.origin
    const reply = { message: sent.receipt!.remote, venue: origin.venue, thread: origin.thread }
    if (flow === "follow-up") {
      const open = await app.receive(world.turn("Open item " + item.n))
      assert.equal(open.outcome?.text, item.card)
      assert.equal(reads, 0)
      assert.equal(world.db.rows("private-calendar").length, 0)
    }
    if (flow === "prior edition" || flow === "reply") {
      clock.advance(day)
      await morning.run()
    }
    const request =
      flow === "follow-up"
        ? world.turn("Put it on my calendar.")
        : flow === "number"
          ? world.turn("Please put report item eleven on my calendar.")
          : flow === "reply"
            ? world.turn("Add item " + item.n + " to my calendar.", {
                venue: origin.venue,
                thread: origin.thread,
                reply,
              })
            : world.turn("Add item " + item.n + " from yesterday’s report to my calendar.")
    const result = await app.receive(request)
    assert.equal(result.state, "done", flow + " " + result.outcome?.text)
    assert.ok(result.proof)
    assert.equal((await app.receive(request)).proof, result.proof)
    const entries = world.db.rows<{ start: number; end: number; place?: string }>("private-calendar")
    assert.equal(entries.length, 1)
    assert.equal(entries[0].data.start, event!.at)
    assert.equal(entries[0].data.end, event!.end)
    assert.equal(entries[0].data.place, event!.venue)
    assert.equal(reads, 2)
    assert.equal(links, 2)
    assert.equal(provider.calls, 0)
  }
})
test("a report number or QR scan cannot authorize a changed, undelivered, private or incomplete listing", async (t) => {
  for (const why of [
    "missing",
    "revoked",
    "revoke during login",
    "price",
    "time",
    "room",
    "duration",
    "link",
    "conflict",
    "shared",
    "unknown reply",
    "non-event",
    "stale",
    "partial",
    "withdrawn",
  ]) {
    const { app, store, world, morning, install, cal, clock } = lab(t)
    const { report } = await morning.run()
    const item = report.items.find((x) => x.section === "events")!,
      story = structuredClone(report.selected[item.n - 1])
    const path = new URL(morning.links.issue(report, item)).pathname
    assert.ok(morning.links.access(path, true))
    assert.equal(store.rows("grant").length, 0)
    const port = install.outings!.port
    let calls = 0
    port.listings = async () => {
      if (++calls === 2 && why === "revoke during login") morning.links.revoke(report.id, item.n)
      return { complete: why !== "partial", stories: why === "withdrawn" ? [] : [story] }
    }
    port.link = async () => why !== "link"
    if (why === "missing") store.remove("morning-status", report.id)
    if (why === "revoked") morning.links.revoke(report.id, item.n)
    if (why === "price") story.event!.price = "Free"
    if (why === "time") story.event!.at += minute
    if (why === "room") story.event!.venue = "Other venue"
    if (why === "duration") delete story.event!.end
    if (why === "conflict")
      cal.push({ ...cal[1], start: story.event!.at, end: story.event!.end!, confirmed: false })
    if (why === "stale") clock.advance(day * 3)
    const request = world.turn("Put item " + (why === "non-event" ? 1 : item.n) + " on my calendar.", {
      selection: report.id,
      audience: why === "shared" ? "shared" : "owner",
      reply:
        why === "unknown reply" ? { venue: "owner-dm", thread: "main", message: "not-a-report" } : undefined,
    })
    const outcome = await app.receive(request)
    assert.equal(outcome.state, "failed", why)
    assert.equal(world.db.rows("private-calendar").length, 0, why)
  }
})

test("onboarding during an outage preserves only the unseen source window until a receipt arrives", async (t) => {
  const { morning, reports, clock, store } = lab(t)
  const gather = reports.gather,
    first = clock.now() - day
  let days = 0
  const seen: number[] = []
  reports.gather = async (q, s) => {
    const input = await gather(q, s)
    seen.push(q.uncovered?.mail ?? 0)
    if (days < 3) input.feeds.find((f) => f.id === "mail")!.state = "unavailable"
    return input
  }
  for (; days < 5; days++) {
    const { status } = await morning.run()
    assert.ok(status.dm && status.covered)
    assert.equal(store.get("morning-uncovered", "mail"), days < 3 ? first : undefined)
    assert.equal(!!store.get("morning-cursor", "mail"), days >= 3)
    assert.equal(store.get("morning-uncovered", "weather"), undefined)
    clock.advance(day)
  }
  assert.deepEqual(seen, [0, first, first, first, 0])
})
test("partial sources cannot bypass freshness or invent coverage, but good rows in a current partial feed survive", (t) => {
  const { morning, clock } = lab(t)
  for (const kind of ["old", "future", "current", "false empty"]) {
    const input = exampleInputs(clock.now()),
      f = input.feeds.find((f) => f.id === "wave")!
    f.state = kind === "false empty" ? "empty" : "partial"
    f.canary = true
    if (kind === "old") f.asOf = clock.now() - 2 * day
    if (kind === "future") f.asOf = f.checked = clock.now() + 1
    const report = morning.compiler.compile(input)
    assert.equal(
      report.items.some((i) => i.evidence[0].source === "wave"),
      kind === "current",
    )
    assert.equal(report.sections["loose-ends"], "degraded")
    assert.equal(report.watermarks.wave, undefined)
    assert.ok(report.watermarks.mail)
  }
})
test("only selected current links are contacted, normalized once and verified before delivery", async (t) => {
  const { morning, reports, clock, attention } = lab(t)
  const input = exampleInputs(clock.now())
  const sample = input.entries.find((x) => x.section === "events")!
  const clean = "https://public.invalid/artist%28set%29?event=1"
  sample.links = ["https://public.invalid/artist(set)?event=1&utm_medium=trial"]
  const forbidden = "https://private.invalid/"
  const add = (name: string, changes: Partial<Story>) =>
    input.entries.push({
      ...sample,
      subject: name,
      ref: name,
      links: [forbidden + name],
      priority: 999,
      ...changes,
    })
  add("not-yet", { known: clock.now() + 1 })
  add("not-picked", { priority: 0 })
  add("bad-price", { event: { ...sample.event!, price: " " } })
  add("resolved", { resolved: true })
  add("old", { ref: sample.ref, rev: 0 })
  add("muted", {})
  attention.mute("muted")
  add("dead", { links: ["https://public.invalid/dead"] })
  const seen: string[] = []
  reports.gather = async () => input
  reports.checkLink = async (url) => {
    seen.push(url)
    return !url.endsWith("/dead")
  }
  const { report, status } = await morning.run()
  assert.equal(
    seen.some((x) => x.startsWith(forbidden)),
    false,
  )
  assert.equal(seen.filter((x) => x === clean).length, 1)
  assert.equal(seen.length, new Set(seen).size)
  assert.equal(seen.filter((x) => x.endsWith("/dead")).length, 1)
  assert.ok(report.items.some((i) => i.links[0] === clean))
  assert.equal(report.items.filter((i) => i.section === "events").length, 3)
  assert.equal(report.dispositions.find((d) => d.ref === "dead")?.reason, "link unavailable")
  assert.ok(
    report.items.every((item) => item.links.every((url) => seen.includes(url) && !url.endsWith("/dead"))),
  )
  assert.equal(status.linkGaps, 0)
  assert.equal(report.watermarks.listings, undefined)
  assert.ok(status.dm)
})
test("artist and finished work indexes are verified, private and separately recoverable from a missing link", async (t) => {
  for (const mode of ["missing", "dead", "live"]) {
    const { morning, reports, clock } = lab(t)
    const input = exampleInputs(clock.now())
    const shows = "https://indexes.invalid/music",
      work = "https://plane.invalid/project/done"
    const show = input.entries.find((x) => x.section === "events")!,
      made = input.entries.find((x) => x.section === "made")!
    const insert = (base: Story, ref: string, kind?: Story["kind"]) =>
      input.entries.push({
        ...base,
        ref,
        subject: ref,
        kind,
        card: "A result for " + ref,
        links: ["https://items.invalid/" + ref],
        shared: true,
        facts: { ref },
      })
    for (let i = 0; i < 5; i++) insert(show, "act" + i, "artist")
    for (let i = 1; i < 10; i++) insert(made, "work" + i)
    if (mode !== "missing") {
      input.extraShows = shows
      input.extraWork = work
    }
    reports.gather = async () => input
    reports.checkLink = async (link) => mode === "live" || ![shows, work].includes(link)
    const { report, status } = await morning.run()
    assert.ok(status.dm && status.video)
    assert.equal(report.selected.filter((i) => i.kind === "artist").length, 2)
    assert.equal(report.items.filter((i) => i.section === "made").length, 8)
    for (const [section, url, source] of [
      ["events", shows, "listings"],
      ["made", work, "plane"],
    ] as const) {
      const item = report.items.filter((x) => x.section === section).at(-1)!
      assert.equal(item.links.includes(url), mode === "live")
      assert.equal(report.sections[section], mode === "live" ? "present" : "degraded")
      assert.equal(!!report.watermarks[source], mode === "live")
      if (mode === "live") {
        assert.equal(item.sensitivity, "owner")
        const path = new URL(morning.links.issue(report, item)).pathname
        assert.equal(morning.links.access(path, false), undefined)
        assert.ok(morning.links.access(path, true))
        assert.ok(renderText(report, "dm").includes(url) && renderText(report, "archive").includes(url))
      }
    }
    assert.equal(
      report.dispositions.filter(
        (d) => d.reason === (mode === "live" ? "linked from index" : "index unavailable"),
      ).length,
      5,
    )
  }
})
test("a whole publisher outage is bounded and can never make an unchecked replacement public", async (t) => {
  const { morning, reports, clock } = lab(t)
  const input = exampleInputs(clock.now()),
    template = input.entries.find((x) => x.section === "news")!
  for (let i = 0; i < 120; i++) {
    const ref = "news-" + i
    input.entries.push({
      ...template,
      priority: 500 + i,
      ref,
      subject: ref,
      links: ["https://down.invalid/" + i],
    })
  }
  const checked = new Set<string>()
  reports.gather = async () => input
  reports.checkLink = async (url) => {
    checked.add(url)
    return !url.startsWith("https://down.invalid/")
  }
  const { report, status } = await morning.run()
  assert.ok(status.dm && status.video && status.markdown)
  assert.ok(checked.size <= 48)
  assert.ok(report.quality.includes("link check budget reached"))
  assert.ok(
    report.items.every((i) =>
      i.links.every((url) => checked.has(url) && !url.startsWith("https://down.invalid/")),
    ),
  )
  assert.equal(report.sections.news, "degraded")
})

test("a crowded day uses available short copy and trims optional rows while preserving a complete useful edition", (t) => {
  const { morning, clock } = lab(t)
  for (const condensed of [true, false]) {
    const input = exampleInputs(clock.now())
    const prototype = input.entries.find((s) => s.section === "events")!
    for (let i = 0; i < 2; i++)
      input.entries.push({
        ...prototype,
        ref: "artist" + i,
        subject: "artist" + i,
        kind: "artist",
        facts: { artist: i },
      })
    const extra = input.entries.find((s) => s.section === "loose-ends")!
    for (let i = 0; i < 2; i++)
      input.entries.push({ ...extra, ref: "promise" + i, subject: "promise" + i, facts: { task: i } })
    input.entries
      .filter((s) => ["odds", "loose-ends"].includes(s.section))
      .forEach((s, i) => {
        s.card = "Item " + i + ". " + "A selected note with a few more details. ".repeat(8).trim()
        if (!condensed) s.short = undefined
      })
    const original = structuredClone(input)
    const edition = morning.compiler.compile(input)
    assert.deepEqual(input, original)
    assert.ok(edition.wordCount >= 400 && edition.wordCount <= 700, edition.wordCount + " words")
    assert.equal(edition.items.filter((s) => s.section === "events").length, 5)
    assert.equal(edition.items.filter((s) => s.section === "news").length, 3)
    for (const section of Object.keys(sections).filter((s) => s !== "skipped"))
      assert.ok(edition.items.some((s) => s.section === section))
    assert.equal(edition.dispositions.filter((d) => d.reason === "included").length, edition.items.length)
    if (!condensed) assert.ok(edition.dispositions.some((d) => d.reason === "body limit"))
    assert.ok(edition.items.every((item, i) => item.n === i + 1 && item.card === edition.selected[i].card))
  }
})
test("muted contacts yield to the next eligible person and only actual contact changes the cooldown", (t) => {
  const { morning, attention, clock, install } = lab(t),
    now = clock.now()
  const input = exampleInputs(now)
  const picked = morning.compiler.compile(input).contact!
  attention.mute("contact/" + picked.id)
  const fresh = morning.compiler.compile(input).contact
  assert.ok(fresh && fresh.id !== picked.id)
  const p = input.contacts!.find((p) => p.id === picked.id)!
  install.contacts.shown(p, "first")
  clock.advance(23 * day)
  const observation = { ...p, checked: clock.now() }
  const after = (direction: "sent" | "received", blast: boolean) => ({
    ...observation,
    exchanges: [...p.exchanges, { at: now + minute, direction, ref: "new", blast, groupSize: 2 }],
  })
  assert.equal(install.contacts.select([after("received", false)], true), undefined)
  assert.equal(install.contacts.select([after("sent", true)], true), undefined)
  assert.equal(install.contacts.select([after("sent", false)], true)?.contact.id, p.id)
  assert.equal(rank({ ...p, exchanges: [...p.exchanges, p.exchanges[0]] }, clock.now()), undefined)
})

test("feed text, compact DM copy, narration, contact drafts and source labels cannot introduce unverified destinations", async (t) => {
  const { reports, morning, clock } = lab(t)
  const input = exampleInputs(clock.now())
  const title = input.entries.find((s) => s.section === "headline")!
  title.short = "Short copy with [another destination](https://sneaky.invalid/other)"
  title.spoken = "Start at https://sneaky.invalid/"
  const note = input.entries.find((s) => s.source === "weather")!
  note.card = "A **bold** title\n## Another section"
  const event = input.entries.find((e) => e.section === "events")!
  const unverified = [
    "A [link](//sneaky.invalid)",
    "A photo <img src='//sneaky.invalid'>",
    "News @everyone",
    "Attached [item][alternate]",
    "Bad \u202etext",
    "Plain www.sneaky.invalid",
    "Unverified [tap](javascript:alert(1))",
  ]
  for (const [i, card] of unverified.entries())
    input.entries.push({ ...event, priority: 900, ref: "hidden" + i, subject: "trap" + i, card })
  input.feeds.push({
    id: "dark",
    label: "[Extra](https://sneaky.invalid/label)",
    section: "odds",
    state: "unavailable",
    asOf: clock.now(),
    checked: clock.now(),
    maxAge: minute,
  })
  input.contacts = people(clock.now()).map((p) => ({ ...p, draft: "Check www.sneaky.invalid." }))
  reports.gather = async () => input
  const seen: string[] = []
  reports.checkLink = async (url) => {
    seen.push(url)
    return true
  }
  const { report } = await morning.run()
  const dm = renderText(report, "dm"),
    archive = renderText(report, "archive")
  assert.equal(report.items[0].spoken, title.card)
  assert.ok(dm.includes(title.card))
  assert.equal(report.contact, undefined)
  assert.equal(
    report.dispositions.filter((r) => r.ref.startsWith("hidden") && r.reason === "invalid evidence").length,
    unverified.length,
  )
  for (const text of [dm, archive, ...report.items.flatMap((i) => [i.card, i.spoken]), ...seen])
    assert.doesNotMatch(text, /sneaky|@everyone|<img|\n## Another|javascript:|\u202e/)
  assert.ok(archive.includes("A \\*\\*bold\\*\\* title ## Another section"))
  assert.ok(dm.includes("[Open]("))
  assert.ok(report.items.filter((i) => i.section === "events").length >= 2)
})

test("private questions about a report event preserve its original reference but lose authority when the route is revoked", async (t) => {
  for (const revoke of [false, true]) {
    const { morning, app, world, install } = lab(t)
    const { report } = await morning.run()
    const item = report.items.find((x) => x.card.includes("Eastside Listening Room"))!
    const ask = (q: string) => app.receive(world.turn(q))
    await ask("Open item " + item.n)
    assert.match((await ask("When does it start?")).outcome!.text, /6:00 PM/)
    if (revoke) {
      const original = install.outings!.port.link
      install.outings!.port.link = async (url, s) => {
        morning.links.revoke(report.id, item.n)
        return original(url, s)
      }
    }
    const answer = await ask("When should I get there?")
    if (revoke) {
      assert.equal(answer.state, "failed")
      assert.doesNotMatch(answer.outcome!.text, /5:45 PM/)
      assert.equal((await ask("Put it on my calendar.")).state, "failed")
      assert.equal(world.db.rows("private-calendar").length, 0)
    } else {
      assert.match(answer.outcome!.text, /5:45 PM/)
      assert.equal(world.db.rows("private-calendar").length, 0)
      assert.equal((await ask("Put it on my calendar.")).state, "done")
      assert.equal(world.db.rows("private-calendar").length, 1)
    }
  }
})
