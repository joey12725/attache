import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { fixture } from "../src/fixture/app.ts"
import { ManualClock, minute, iso } from "../src/core/util.ts"
import { BookRequests, Seerr } from "../src/adapters/libraries.ts"
import { Http } from "../src/adapters/http.ts"
import type { Input } from "../src/core/types.ts"
import { parseSite } from "../src/ops/site.ts"
import { exampleSite } from "../src/fixture/site.ts"

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "attache-library-")),
    clock = new ManualClock()
  const f = fixture(dir, { clock, persist: false })
  t.after(() => {
    f.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const a = {
    posts: [] as object[],
    owner: "local",
    state: "queued",
    job: 16,
    available: false,
    present: false,
    hidden: false,
  }
  const books = new BookRequests(
    new Http("https://books.invalid/agent", undefined, async (url, init) => {
      assert.equal(new Headers(init.headers).get("X-Book-Resource"), "https://books.invalid/agent")
      if (url.pathname === "/agent/me")
        return Response.json({ owner: a.owner, service: "books", resource: "https://books.invalid/agent" })
      assert.equal(url.pathname, "/agent/requests")
      if (init.method === "POST") {
        a.posts.push(JSON.parse(String(init.body)))
        assert.match(new Headers(init.headers).get("Idempotency-Key")!, /^[0-9a-f]{32}$/)
        return Response.json({ id: 99, request_ids: [16] })
      }
      assert.equal(url.searchParams.get("q"), "Tin Birds")
      const row = {
        id: a.job,
        title: "Tin Birds",
        author: "L. Lee",
        kind: "book",
        representations: [
          {
            id: 30,
            format: "audio",
            state: a.state,
            presence: a.present
              ? [
                  {
                    state: a.available ? "available" : "unknown",
                    service: "abs",
                    item_id: "b52",
                    url: "https://shelf.invalid/item/b52",
                  },
                ]
              : [],
          },
        ],
      }
      return Response.json(!a.posts.length || a.hidden ? [] : [row])
    }),
    f.store,
    "local",
  )
  const video = {
    user: 8,
    posts: [] as object[],
    status: 1,
    identity: 8,
    wrongID: false,
    dropped: false,
    partial: false,
    visible: true,
    season: 3,
    readySeason: 0,
    unavailable: false,
    block: false,
    ready: false,
    searchCount: 0,
    changedAt: 0,
  }
  const req = (tv = false) => ({
    id: 181,
    status: video.status,
    media: { tmdbId: video.wrongID ? 98 : tv ? 51 : 42 },
    requestedBy: { id: video.identity },
    is4k: false,
    type: tv ? "tv" : "movie",
    seasons: tv ? [{ seasonNumber: video.season, status: 1 }] : [],
    createdAt: iso(clock.now()),
  })
  const seerr = new Seerr(
    new Http("https://video.invalid/api/v1", undefined, async (url, init) => {
      const path = url.pathname.slice(7)
      if (path === "/auth/me") return Response.json({ id: video.user })
      if (path === "/search") {
        video.searchCount++
        if (video.changedAt === video.searchCount) video.block = true
        const title = url.searchParams.get("query"),
          tv = title === "Gold"
        const results = tv
          ? [{ id: 51, mediaType: "tv", name: "Gold", firstAirDate: "2026-10-10" }]
          : [2014, 2021].map((year, i) => ({
              id: 42 + i,
              mediaType: "movie",
              title: "Wild Field",
              releaseDate: year + "-04-05",
            }))
        return Response.json({ page: 1, totalPages: 1, results })
      }
      if (path === "/request") {
        video.posts.push(JSON.parse(String(init.body)))
        if (video.dropped) throw Error("simulated disconnect")
        return Response.json({ id: 181 })
      }
      if (path === "/request/181") {
        if (video.unavailable) return new Response(null, { status: 503 })
        return Response.json(req("seasons" in video.posts[0]))
      }
      assert.ok(path === "/tv/51" || path === "/movie/42")
      const tv = path === "/tv/51"
      return Response.json({
        id: tv ? 51 : 42,
        ...(tv
          ? {
              name: "Gold",
              seasons: [{ seasonNumber: 3 }],
              externalIds: { tvdbId: 999 },
              firstAirDate: "2026-10-10",
            }
          : { title: "Wild Field", releaseDate: "2014-04-05" }),
        mediaInfo: {
          tmdbId: tv ? 51 : 42,
          status: video.block ? 6 : video.ready ? 5 : video.partial ? 4 : 1,
          seasons: [
            { seasonNumber: 1, status: 5 },
            ...(video.readySeason ? [{ seasonNumber: video.readySeason, status: 5 }] : []),
          ],
          requests: video.posts.length && video.visible ? [req(tv)] : [],
        },
      })
    }),
    f.store,
    8,
  )
  f.install.library.ports.set("books", books)
  f.install.library.ports.set("seerr", seerr)
  const say = (text: string, extra: Partial<Input> = {}) => f.app.receive(f.world.turn(text, extra))
  return { ...f, say, a, video, clock, books, seerr }
}
test("BookRequests scopes the representation, verifies the request and requires independent library presence before promising availability", async (t) => {
  const { say, a } = setup(t)
  const add = "Request the audiobook Tin Birds by L. Lee"
  const check = "Is the audiobook Tin Birds by L. Lee in my library?"
  assert.match((await say(add)).outcome!.text, /is queued/)
  assert.deepEqual(a.posts, [
    { items: [{ author: "L. Lee", title: "Tin Birds", kind: "book", formats: ["audio"] }] },
  ])
  a.state = "importing"
  assert.match((await say(add)).outcome!.text, /being imported/)
  a.state = "available"
  a.present = true
  assert.equal((await say(check)).state, "failed")
  a.available = true
  assert.equal((await say(check)).outcome?.url, "https://shelf.invalid/item/b52")
  assert.equal(a.posts.length, 1)
})
test("a mismatched book ID stays unconfirmed. Private edition, author and identity are required", async (t) => {
  const { say, a, app, clock } = setup(t)
  const add = "Request the audiobook Tin Birds by L. Lee"
  assert.equal((await say("Get me the ebook Tin Birds")).state, "failed")
  assert.equal((await say(add, { audience: "shared" })).state, "failed")
  a.owner = "unknown"
  assert.equal((await say(add)).state, "failed")
  assert.equal(a.posts.length, 0)
  a.owner = "local"
  a.job = 99
  const pending = await say(add)
  assert.equal(pending.state, "waiting")
  a.job = 16
  clock.advance(minute)
  await app.tick(true)
  assert.equal(app.inbox.get(pending.id)?.state, "done")
  assert.equal(a.posts.length, 1)
})
test("a title collision, shared channel, conditional request or account mismatch cannot enqueue in Seerr", async (t) => {
  const { say, video } = setup(t)
  const ask = "Request the movie Wild Field (2014)"
  assert.equal((await say("Request the movie Wild Field")).state, "failed")
  assert.equal((await say(ask, { audience: "shared" })).state, "failed")
  assert.equal((await say(ask + " if it’s free")).state, "failed")
  video.user = 2
  assert.equal((await say(ask)).state, "failed")
  video.user = 8
  video.changedAt = video.searchCount + 2
  assert.equal((await say(ask)).state, "failed")
  assert.equal(video.posts.length, 0)
})
test("a lost Seerr response is associated by requested user, TMDB ID and original creation time. Approval differs from a library result", async (t) => {
  const { say, video } = setup(t)
  const ask = "Request the movie Wild Field (2014)"
  video.dropped = true
  assert.match((await say(ask)).outcome!.text, /awaiting library approval/)
  video.status = 2
  assert.match((await say(ask)).outcome!.text, /queued/)
  video.ready = true
  assert.equal((await say(ask)).outcome?.url, "https://video.invalid/movie/42")
  assert.deepEqual(video.posts, [{ mediaType: "movie", mediaId: 42, is4k: false }])
})
test("a partial TV library and other seasons are not proof of the requested season. Recovery uses the original ID only", async (t) => {
  const { say, video, app, clock } = setup(t)
  video.partial = true
  video.status = 2
  video.season = 1
  const r = await say("Request season 3 of Gold (2026)")
  assert.equal(r.state, "waiting")
  video.season = 3
  video.wrongID = true
  clock.advance(minute)
  await app.tick(true)
  assert.equal(app.inbox.get(r.id)?.state, "waiting")
  video.wrongID = false
  video.identity = 92
  clock.advance(minute)
  await app.tick(true)
  assert.equal(app.inbox.get(r.id)?.state, "waiting")
  video.identity = 8
  clock.advance(minute)
  await app.tick(true)
  assert.equal(app.inbox.get(r.id)?.state, "done")
  assert.deepEqual(video.posts, [{ mediaType: "tv", mediaId: 51, tvdbId: 999, seasons: [3], is4k: false }])
})
test("optional library bindings require the matching service identity, resource and handle", () => {
  const site = exampleSite(),
    libraries = { books: { owner: "local" }, seerr: { user: 8 } }
  assert.throws(() => parseSite({ ...site, libraries }))
  site.settings.bindings.books = "https://books.invalid/agent"
  site.settings.bindings.seerr = "https://video.invalid/api/v1"
  assert.throws(() => parseSite({ ...site, libraries }))
  site.secrets.files.books = "/unbound/book"
  site.secrets.files.seerr = "/unbound/video"
  assert.doesNotThrow(() => parseSite({ ...site, libraries }))
})

test("revocation while waiting for library authentication leaves both the send slot and remote job queue empty", async (t) => {
  for (const which of ["audio", "movie"]) {
    const { say, books, seerr, a, video, store } = setup(t)
    const api = which === "audio" ? books.api : seerr.api
    let calls = 0
    api.auth = async () => {
      if (store.rows("effect", { status: "submitted" }).length && ++calls === (which === "audio" ? 3 : 6))
        for (const r of store.rows("grant")) store.remove("grant", r.id)
      return {}
    }
    const request =
      which === "audio" ? "Request the audiobook Tin Birds by L. Lee" : "Request the movie Wild Field (2014)"
    assert.equal((await say(request)).state, "failed", which)
    assert.equal(a.posts.length + video.posts.length, 0)
    assert.equal(store.rows("library-slot").length, 0)
    assert.equal(store.rows("library-submitted").length, 0)
    api.auth = undefined
    assert.equal((await say(request)).state, "done", which)
    assert.equal(a.posts.length + video.posts.length, 1)
  }
})

const audioRequest = "Request the audiobook Tin Birds by L. Lee"
test("a private follow-up follows one audiobook into the library and delivers the shelf item once", async (t) => {
  const { app, a, clock, say, world } = setup(t)
  const source = world.turn(audioRequest)
  await app.receive(source)
  a.state = "importing"
  assert.match(
    (await say("Is it ready yet?")).outcome!.text,
    /Tin Birds by L. Lee \(audiobook\) is still being imported/,
  )
  const wait = await say("Let me know when it’s ready.")
  assert.equal(wait.state, "waiting")
  assert.equal(wait.due, clock.now() + 5 * minute)
  assert.match(world.transport.messages(wait.id)[0].text, /up to a week/)
  const reply = { venue: source.venue, thread: source.thread, message: source.message }
  assert.match((await say("Ping me when it's ready", { reply })).outcome!.text, /already checking/)
  assert.equal(world.board.items().length, 1)
  a.state = "available"
  a.present = true
  clock.advance(5 * minute)
  await app.tick(true)
  assert.equal(app.inbox.get(wait.id)?.state, "waiting")
  assert.equal(world.transport.messages(wait.id).length, 1)
  a.available = true
  clock.advance(5 * minute)
  await app.tick(true)
  await app.tick(true)
  const done = app.inbox.get(wait.id)!
  assert.equal(done.state, "done")
  assert.equal(done.outcome?.url, "https://shelf.invalid/item/b52")
  assert.equal(world.transport.messages(wait.id).filter((x) => x.kind === "answer").length, 1)
  assert.equal(world.board.items().length, 1)
  assert.equal(a.posts.length, 1)
})
test("a movie alert uses the requested release even if the owner talks about another title", async (t) => {
  const { app, video, clock, say, world } = setup(t)
  await say("Request the movie Wild Field (2014)")
  const wait = await say("Tell me once the movie is available")
  assert.equal(wait.state, "waiting")
  await say("Is the movie Wild Field (2021) in my library?")
  video.status = 2
  clock.advance(5 * minute)
  await app.tick(true)
  assert.equal(app.inbox.get(wait.id)?.state, "waiting")
  video.ready = true
  world.transport.unavailable = true
  clock.advance(5 * minute)
  await app.tick(true)
  assert.equal(app.inbox.get(wait.id)?.state, "delivering")
  const count = world.transport.sends
  world.transport.unavailable = false
  clock.advance(7 * minute)
  await app.tick(true)
  assert.equal(world.transport.sends, count)
  assert.equal(app.inbox.get(wait.id)?.outcome?.url, "https://video.invalid/movie/42")
  assert.equal(app.inbox.get(wait.id)?.state, "done")
  const replies = world.transport.messages(wait.id).filter((x) => x.kind === "answer")
  assert.equal(replies.length, 1)
  assert.match(replies[0].text, /Wild Field \(2014\)/)
  assert.equal(video.posts.length, 1)
})
test("a dropped alert loses its claim to availability when the item goes away", async (t) => {
  const { app, a, clock, say, world } = setup(t)
  await say(audioRequest)
  const wait = await say("Notify me when it finishes importing")
  a.state = "available"
  a.present = true
  a.available = true
  world.transport.drop = 1
  clock.advance(5 * minute)
  await app.tick(true)
  assert.equal(app.inbox.get(wait.id)?.state, "delivering")
  a.state = "importing"
  clock.advance(6 * minute)
  await app.tick(true)
  await app.tick(true)
  assert.equal(app.inbox.get(wait.id)?.state, "waiting")
  assert.equal(world.transport.messages(wait.id).filter((x) => x.kind === "answer").length, 0)
  a.state = "available"
  clock.advance(5 * minute)
  await app.tick(true)
  assert.equal(app.inbox.get(wait.id)?.state, "done")
  assert.equal(world.transport.messages(wait.id).filter((x) => x.kind === "answer").length, 1)
  assert.equal(a.posts.length, 1)
})
test("a stopped check cannot deliver, a changed job cannot stand in and an expired subject never reads the library", async (t) => {
  const { app, a, video, clock, say, world } = setup(t)
  await say(audioRequest)
  const wait = await say("Let me know when it's ready.")
  await say("/stop " + wait.id.slice(0, 8))
  clock.advance(5 * minute)
  await app.tick(true)
  assert.equal(app.inbox.get(wait.id)?.state, "cancelled")
  assert.equal(world.transport.messages(wait.id).filter((x) => x.kind === "answer").length, 0)
  await say(audioRequest)
  const next = await say("Let me know when that’s ready")
  a.state = "available"
  a.present = true
  a.available = true
  a.job = 33
  clock.advance(5 * minute)
  await app.tick(true)
  assert.equal(app.inbox.get(next.id)?.state, "failed")
  assert.match(app.inbox.get(next.id)?.outcome!.text!, /changed/)
  assert.equal(a.posts.length, 1)
  await say("Request the movie Wild Field (2014)")
  const reads = video.searchCount
  clock.advance(6 * minute)
  assert.match((await say("Is it available?")).outcome!.text, /expired/)
  assert.equal(video.searchCount, reads)
})
test("permanent import failure ends the watch, and unrelated, edited and shared turns can’t inherit it", async (t) => {
  const { app, a, clock, say, world } = setup(t)
  const source = world.turn(audioRequest)
  await app.receive(source)
  const reply = { venue: source.venue, thread: source.thread, message: source.message }
  await assert.rejects(say("Is it ready?", { reply, direct: false }), /auth/)
  for (const extra of [{ thread: "other" }, { device: "other" }, { audience: "shared" as const }]) {
    const turn = await say("Is it ready?", { reply, ...extra })
    assert.equal(turn.payload?.libraryReference, undefined)
    assert.doesNotMatch(turn.outcome?.text ?? "", /Tin Birds/)
  }
  const w = await say("Let me know when it's ready", { reply })
  a.state = "permanent_failure"
  clock.advance(5 * minute)
  await app.tick(true)
  assert.equal(app.inbox.get(w.id)?.state, "failed")
  assert.match(app.inbox.get(w.id)?.outcome?.text ?? "", /can’t fulfill/)
  a.state = "queued"
  await say(audioRequest, { message: "again" })
  const another = await say("Tell me when it's in my library")
  await say("How many minutes are in an hour?", { message: "again", revision: 2 })
  clock.advance(5 * minute)
  await app.tick(true)
  assert.equal(app.inbox.get(another.id)?.state, "failed")
  assert.match(app.inbox.get(another.id)?.outcome?.text ?? "", /changed/)
  assert.equal(a.posts.length, 1)
})
test("a library watch crosses a restart with a single Plane item, request, and confirmed alert", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "attache-alert-")),
    clock = new ManualClock()
  let f = fixture(dir, { clock })
  t.after(() => {
    f.close()
    rmSync(dir, { recursive: true, force: true })
  })
  await f.app.receive(f.world.turn(audioRequest))
  const w = await f.app.receive(f.world.turn("Let me know when it's ready"))
  assert.equal(w.state, "waiting")
  await f.app.drain()
  f.close()
  f = fixture(dir, { clock })
  const library = f.world.db.rows<{ ref: string; target: string }>("library")
  assert.equal(library.length, 1)
  const request = library[0].data
  f.world.db.put("library", request.target, {
    ...request,
    state: "available",
    url: "https://shelf.invalid/item/b52",
  })
  clock.advance(6 * minute)
  await f.app.tick(true)
  await f.app.tick(true)
  const r = f.app.inbox.get(w.id)!
  assert.equal(r.state, "done")
  assert.match(r.outcome?.text ?? "", /Tin Birds.*in the library/)
  assert.equal(f.world.transport.messages(w.id).filter((x) => x.kind === "answer").length, 1)
  assert.equal(f.world.board.items().length, 1)
  assert.equal(f.world.board.items()[0].projection.state, "done")
  assert.equal(f.world.db.rows("library").length, 1)
})

test("a season alert ignores general and other season readiness, and respects the selected format", async (t) => {
  const { app, video, say, world, clock } = setup(t)
  const source = world.turn("Request season 3 of Gold (2026)")
  await app.receive(source)
  assert.match((await say("Is the book ready?")).outcome!.text, /Which title/)
  const wait = await say("Could you let me know when the season is ready, please?", {
    reply: { venue: source.venue, thread: source.thread, message: source.message },
  })
  assert.equal(wait.state, "waiting")
  video.ready = true
  video.readySeason = 2
  clock.advance(5 * minute)
  await app.tick(true)
  assert.equal(app.inbox.get(wait.id)?.state, "waiting")
  video.readySeason = 3
  clock.advance(5 * minute)
  await app.tick(true)
  assert.equal(app.inbox.get(wait.id)?.state, "done")
  assert.match(app.inbox.get(wait.id)?.outcome?.text ?? "", /Gold \(2026\), season 3 is in the library/)
  assert.equal(video.posts.length, 1)
})
test("a week offline ends a watch without inferring when availability changed", async (t) => {
  const { app, video, say, clock } = setup(t)
  await say("Request the movie Wild Field (2014)")
  const w = await say("Remind me when it's available.")
  video.ready = true
  const reads = video.searchCount
  clock.advance(8 * 24 * 60 * minute)
  await app.tick(true)
  assert.equal(app.inbox.get(w.id)?.state, "failed")
  assert.match(app.inbox.get(w.id)?.outcome?.text ?? "", /seven days/)
  assert.equal(video.searchCount, reads)
  assert.equal(video.posts.length, 1)
})
