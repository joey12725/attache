import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { mkdtempSync, rmSync } from "node:fs"
import { fixture } from "../src/fixture/app.ts"
import { ManualClock, minute, iso, sha } from "../src/core/util.ts"
import { Http } from "../src/adapters/http.ts"
import { OwnerPages, PublicResearch, publicAddress, publicQuery } from "../src/adapters/research.ts"
import { researchTools } from "../src/tools/research.ts"
import { selectTools } from "../src/tools/life.ts"
import type { Context } from "../src/core/runtime.ts"
import { parseSite } from "../src/ops/site.ts"
import { exampleSite } from "../src/fixture/site.ts"

function setup(t: TestContext) {
  const clock = new ManualClock()
  const root = mkdtempSync(join(tmpdir(), "attache-lookup-"))
  const f = fixture(root, { clock, persist: false })
  t.after(() => {
    f.close()
    rmSync(root, { recursive: true, force: true })
  })
  const h = {
    version: "current",
    state: "active",
    owned: true,
    cursor: false,
    expiresAt: null as string | null,
    changed: false,
    calls: [] as string[],
    sites: ["fair"],
    primary: "https://fair.invalid/",
    shared: false,
  }
  const p = new Http("https://here.now", undefined, async (url, init) => {
    assert.equal(init.method, "GET")
    assert.equal(init.redirect, "error")
    assert.ok(new Headers(init.headers).get("X-HereNow-Client"))
    h.calls.push(url.pathname)
    if (url.pathname === "/api/v1/publishes/search") {
      assert.equal(url.searchParams.has("includeShared"), false)
      assert.equal(url.searchParams.get("q"), "book fair")
      return Response.json({
        query: "book fair",
        nextCursor: h.cursor ? "next" : null,
        results: h.sites.map((slug) => ({
          displayName: "October book fair",
          slug,
          primaryUrl: h.primary,
          siteUrl: "https://" + slug + ".here.now/",
          ownership: h.shared ? "shared" : "owned",
          currentVersionId: "current",
          indexedVersionId: h.changed ? "prior" : "current",
          matchedFields: ["content"],
          snippet: "private site content",
          matchedPaths: ["instructions.txt"],
        })),
      })
    }
    const slug = url.pathname.split("/").at(-1)
    if (slug === "mine" && !h.owned) return new Response(null, { status: 403 })
    return Response.json({
      slug,
      siteUrl: "https://" + slug + ".here.now/",
      status: h.state,
      currentVersionId: h.version,
      manifest: [{ path: "index.html", size: 100, hash: sha("sample") }],
      expiresAt: h.expiresAt,
    })
  })
  const pages = new OwnerPages(p, { owned: "mine", domains: ["https://fair.invalid"] }, clock)
  const log = {
    reads: 0,
    search: 0,
    content:
      "<html><title>Fixture</title><form>password area</form><script>hidden()</script><p>Blue &amp; green</p><p hidden>ignored</p>",
    type: "text/html",
    result: "https://public.invalid/paper",
  }
  const api = new Http("https://api.search.brave.com", undefined, async (url, init) => {
    assert.equal(url.pathname, "/res/v1/web/search")
    assert.equal(init.method, "GET")
    assert.equal(url.searchParams.get("text_decorations"), "false")
    assert.equal(url.searchParams.get("q"), "colored paper")
    log.search++
    return Response.json({
      web: {
        results: [
          { title: "Paper", url: log.result, description: "A lead" },
          { title: "Discard", url: "https://localhost/path" },
          { title: "Gated", url: "https://accounts.invalid/claim?code=abc" },
        ],
      },
    })
  })
  const web = new PublicResearch(
    { origins: ["https://public.invalid"], search: true },
    clock,
    async (url, init) => {
      assert.equal(url.origin, "https://public.invalid")
      assert.equal(init.method, "GET")
      assert.equal(init.credentials, "omit")
      assert.equal(init.redirect, "error")
      assert.equal(new Headers(init.headers).has("Authorization"), false)
      log.reads++
      return new Response(log.content, { headers: { "Content-Type": log.type } })
    },
    api,
  )
  f.install.wiring.research = { pages, web }
  const reg = f.install.registry
  researchTools(reg, { pages, web })
  const scope = {
    surface: "discord" as const,
    model: "astra" as const,
    allowed: new Set(["web", "pages"]),
    audience: "owner",
  }
  const start = (text: string): Context => {
    const id = f.app.accept(f.world.turn(text)).request
    const run = f.app.inbox.get(id)!
    return {
      runtime: f.app,
      run,
      turn: f.app.inbox.source(run)!,
      signal: new AbortController().signal,
      fence: f.app.inbox.claim(run, minute)!,
    }
  }
  const ask = () => f.app.receive(f.world.turn("Find my here.now page for book fair"))
  return { ...f, reg, scope, log, start, h, web, ask, clock }
}
test("one request finds a verified, currently owned page. Search excerpts and access details stay private", async (t) => {
  const { h, ask, app, world } = setup(t)
  const a = await ask()
  assert.equal(a.outcome?.url, "https://fair.invalid/")
  assert.match(a.outcome!.text, /October/)
  assert.doesNotMatch(JSON.stringify(a.outcome), /private site|instructions\.txt/)
  assert.deepEqual(h.calls, ["/api/v1/publish/mine", "/api/v1/publishes/search", "/api/v1/publish/fair"])
  h.primary = "https://unconfirmed.invalid/"
  assert.equal((await ask()).outcome?.url, "https://fair.here.now/")
  h.sites = []
  assert.match((await ask()).outcome!.text, /couldn’t find/)
  const n = h.calls.length
  assert.equal(
    (await app.receive(world.turn("Find my here.now page for book fair", { audience: "shared" }))).state,
    "failed",
  )
  assert.equal(h.calls.length, n)
  h.owned = false
  assert.equal((await ask()).state, "failed")
  assert.deepEqual(h.calls.slice(n), ["/api/v1/publish/mine"])
})
test("pending or expired pages, shared ownership, stale content indexes and mismatched versions never become current links", async (t) => {
  const { h, ask, clock } = setup(t)
  for (const mismatch of [
    { state: "pending" },
    { expiresAt: iso(clock.now()) },
    { version: "changed" },
    { changed: true },
    { shared: true },
  ]) {
    const prior = { ...h }
    Object.assign(h, mismatch)
    const result = await ask()
    assert.equal(result.state, "failed")
    assert.ok(!result.outcome?.url)
    Object.assign(h, prior)
  }
  h.cursor = true
  const partial = await ask()
  assert.match(partial.outcome!.text, /may be more/)
  assert.ok(!partial.outcome!.url)
})
test("public retrieval is isolated, bounded and tied to the current owner request and result set", async (t) => {
  const { reg, scope, log, start, clock } = setup(t)
  const prompt = start("Search the web for colored paper")
  const call = (q: Context, name: string, args: object) => reg.dispatch(name, args, q, scope)
  const names = selectTools(reg, prompt)
  assert.ok(names.includes("web_search") && !names.includes("owner_pages"))
  const url = log.result
  assert.equal((await call(prompt, "web_read", { url })).state, "auth")
  assert.equal((await call(prompt, "web_search", { query: "private history" })).state, "auth")
  assert.equal(log.search, 0)
  const search = await call(prompt, "web_search", { query: "colored paper" })
  assert.equal(search.refs.length, 1)
  assert.ok(!search.observation.includes("localhost"))
  const result = await call(prompt, "web_read", { url })
  assert.equal(result.state, "success")
  assert.equal(JSON.parse(result.observation).text, "Fixture Blue & green")
  assert.equal(log.reads, 1)
  assert.equal((await call(prompt, "web_read", { url: "https://public.invalid/other" })).state, "auth")
  assert.equal((await call(start("Search online for paper"), "web_read", { url })).state, "auth")
  assert.equal(
    (
      await call(start("Read https://private.invalid/page"), "web_read", {
        url: "https://private.invalid/page",
      })
    ).state,
    "auth",
  )
  const direct = start("Read https://public.invalid/paper")
  log.type = "application/octet-stream"
  assert.equal((await call(direct, "web_read", { url })).state, "partial")
  clock.advance(11 * minute)
  assert.equal((await call(prompt, "web_read", { url })).state, "auth")
  assert.equal(log.reads, 2)
  assert.equal(log.search, 1)
})
test("only approved public HTTPS origins and service hosts are eligible", () => {
  for (const url of [
    "file:///tmp/file",
    "https://127.0.0.1",
    "https://[::1]/",
    "https://u:p@public.invalid/",
    "https://host.home/",
    "https://example.invalid:4001/",
    "https://example.invalid/s?access_token=value",
    "https://example.invalid/claim",
  ]) {
    assert.equal(publicAddress(url), false)
  }
  assert.equal(publicQuery("someone@private.invalid", "someone@private.invalid"), false)
  assert.equal(publicQuery("spare words", "where to get a spare wheel"), false)
  const site = exampleSite()
  assert.throws(() => parseSite({ ...site, research: { pages: { owned: "sample" } } }))
  site.settings.bindings.herenow = "https://different.invalid"
  assert.throws(() => parseSite({ ...site, research: { pages: { owned: "sample" } } }))
})
