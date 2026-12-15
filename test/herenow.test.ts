import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, statSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Http } from "../src/adapters/http.ts"
import {
  HereNow,
  HereNowDrive,
  filePasswords,
  passwordName,
  type PageFile,
  type SinkRecord,
} from "../src/adapters/herenow.ts"
import { PageDelivery, publishingRunner, researchPage } from "../src/delivery/pages.ts"
import { Store } from "../src/core/store.ts"
import { ManualClock, minute, sha } from "../src/core/util.ts"
import { fixture } from "../src/fixture/app.ts"
import type { Runner } from "../src/core/types.ts"

// An in-memory here.now: API, presigned storage, edge and password gate.
class FakeHereNow {
  sites = new Map<
    string,
    { live?: string; versions: Map<string, Map<string, Uint8Array>>; password?: string; staged?: string }
  >()
  blobs = new Map<string, Uint8Array>()
  drive = new Map<string, { bytes: Uint8Array; etag: string }>()
  log: string[] = []
  seq = 0
  // How many visitor reads still see the previous version after finalize.
  stale = 0
  tamper = false
  // A PUT that resets the Site's access mode, and the display names the API was given.
  resetOnPut = false
  names: string[] = []
  fetch = async (url: URL, init: RequestInit = {}): Promise<Response> => {
    const method = init.method ?? "GET"
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
    if (url.hostname === "storage.invalid") {
      assert.equal(new Headers(init.headers).get("authorization"), null)
      this.blobs.set(url.pathname, new Uint8Array(await new Response(init.body as BodyInit).arrayBuffer()))
      this.log.push("PUT storage")
      return new Response(null, { status: 200 })
    }
    if (url.hostname.endsWith(".here.now")) {
      const slug = url.hostname.split(".")[0]
      const site = this.sites.get(slug)
      if (!site?.live) return new Response("gone", { status: 404 })
      if (site.password) {
        if (method === "POST") {
          const form = new URLSearchParams(String(init.body))
          if (form.get("password") !== site.password) return new Response("gate", { status: 401 })
          return new Response(null, {
            status: 303,
            headers: { location: url.href, "set-cookie": "__hn_unlock_" + slug + "=ok; Path=/; HttpOnly" },
          })
        }
        if (new Headers(init.headers).get("cookie") !== "__hn_unlock_" + slug + "=ok")
          return new Response("<form method=POST>", { status: 401 })
      }
      this.log.push("visit " + slug)
      let version = site.live
      if (this.stale > 0) {
        this.stale--
        version = [...site.versions.keys()].at(-2) ?? version
      }
      const path = decodeURIComponent(url.pathname.slice(1)) || "index.html"
      const bytes = site.versions.get(version)!.get(path)
      return bytes ? new Response(Buffer.from(bytes), { status: 200 }) : new Response("", { status: 404 })
    }
    assert.equal(url.origin, "https://here.now")
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer test-key")
    const body = init.body ? JSON.parse(String(init.body)) : undefined
    const parts = url.pathname.split("/").slice(3)
    this.log.push(method + " " + parts.join("/").replace(/[a-z]+-[a-z]+-\d+/, "{slug}"))
    const stage = (slug: string, files: { path: string; hash: string }[]) => {
      const version = "v" + ++this.seq
      const site = this.sites.get(slug)!
      site.staged = version
      site.versions.set(version, new Map())
      ;(site as any)[version] = files
      return json(200, {
        slug,
        siteUrl: "https://" + slug + ".here.now/",
        upload: {
          versionId: version,
          uploads: files.map((f) => ({
            path: f.path,
            method: "PUT",
            url: "https://storage.invalid/" + version + "/" + f.path,
            headers: { "Content-Type": "text/html" },
          })),
        },
      })
    }
    if (parts[0] === "publish" && parts.length === 1 && method === "POST") {
      this.names.push(body.displayName)
      const slug = "test-site-" + ++this.seq
      this.sites.set(slug, { versions: new Map() })
      return stage(slug, body.files)
    }
    if (parts[0] === "drives") {
      if (parts[1] === "default") return json(200, { drive: { id: "drv_1", isDefault: true } })
      if (parts[3] === "uploads") {
        this.log.push("drive-condition " + (body.ifMatch ? "match" : body.ifNoneMatch))
        return json(200, {
          uploadId: "up" + ++this.seq + ":" + body.path,
          uploadUrl: "https://storage.invalid/d/" + body.path,
          headers: {},
        })
      }
      if (parts[3] === "finalize") {
        const path = body.uploadId.split(":")[1]
        const bytes = this.blobs.get("/d/" + path)!
        const etag = "e" + ++this.seq
        this.drive.set(path, { bytes, etag })
        return json(200, {
          path,
          etag,
          versionId: "dv" + this.seq,
          size: bytes.length,
          sha256: "sha256:" + sha(bytes),
        })
      }
      if (parts[2] === "files" && parts.length === 3) {
        const prefix = url.searchParams.get("prefix") ?? ""
        return json(200, {
          files: [...this.drive]
            .filter(([p]) => p.startsWith(prefix))
            .map(([path, f]) => ({
              path,
              etag: f.etag,
              versionId: "dv",
              size: f.bytes.length,
              sha256: sha(f.bytes),
            })),
        })
      }
      const path = parts.slice(3).map(decodeURIComponent).join("/")
      if (method === "DELETE") {
        assert.equal(new Headers(init.headers).get("if-match"), this.drive.get(path)?.etag)
        this.drive.delete(path)
        return json(200, { deleted: 1 })
      }
      const f = this.drive.get(path)
      return f ? new Response(Buffer.from(f.bytes)) : json(404, {})
    }
    const slug = parts[1]
    const site = this.sites.get(slug)
    if (!site) return json(404, { error: "Not found" })
    const op = parts[2]
    if (!op && method === "PUT") {
      assert.equal(body.baseVersionId, site.live)
      this.names.push(body.displayName)
      if (this.resetOnPut) site.password = undefined
      return stage(slug, body.files)
    }
    if (!op && method === "DELETE") {
      this.sites.delete(slug)
      return json(200, { success: true })
    }
    if (!op) {
      const files = site.live ? site.versions.get(site.live)! : new Map()
      return json(200, {
        slug,
        siteUrl: "https://" + slug + ".here.now/",
        status: "active",
        currentVersionId: site.live ?? null,
        manifest: [...files].map(([path, b]) => ({
          path,
          size: b.length,
          hash: this.tamper ? "0".repeat(64) : sha(b),
        })),
      })
    }
    if (op === "finalize") {
      const version = body.versionId
      const files = (site as any)[version] as { path: string }[]
      for (const f of files)
        site.versions.get(version)!.set(f.path, this.blobs.get("/" + version + "/" + f.path)!)
      site.live = version
      return json(200, {
        success: true,
        slug,
        siteUrl: "https://" + slug + ".here.now/",
        currentVersionId: version,
      })
    }
    if (op === "metadata") {
      if (!site.live)
        return json(409, { error: "Cannot set password on an unfinalized site. Finalize first." })
      site.password = body.password
      return json(200, { success: true, passwordProtected: true })
    }
    if (op === "access")
      return json(200, { access: { mode: site.password ? "password" : "anyone_with_link" } })
    return json(404, {})
  }
}
const html = (text: string): PageFile => ({
  path: "index.html",
  bytes: new TextEncoder().encode("<!doctype html><title>t</title><main>" + text + "</main>"),
  contentType: "text/html; charset=utf-8",
})
function setup(t: TestContext, options: { allowPublic?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "attache-herenow-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const fake = new FakeHereNow()
  const sunk: SinkRecord[] = []
  const api = new Http("https://here.now", async () => ({ Authorization: "Bearer test-key" }), fake.fetch)
  const passwords = filePasswords(join(root, "pw"))
  const publisher = new HereNow({
    api,
    passwords,
    fetcher: fake.fetch,
    sink: async (r) => {
      sunk.push(r)
      return "sink-" + sunk.length
    },
    allowPublic: options.allowPublic ? async () => true : undefined,
    settle: { attempts: 4, delay: 1 },
  })
  return { root, fake, sunk, publisher, passwords, api }
}
const signal = new AbortController().signal

test("a new page goes live behind a stored password before any private byte is uploaded", async (t) => {
  const { fake, publisher, passwords, root } = setup(t)
  const page = html("private plan")
  const result = await publisher.publish({ title: "Plan", files: [page] }, signal)
  assert.equal(result.state, "published")
  if (result.state !== "published") return
  assert.match(result.url, /^https:\/\/test-site-\d+\.here\.now\/$/)
  assert.equal(result.access, "password")
  assert.equal(result.digest, sha(page.bytes))
  const password = await passwords.get(result.slug, signal)
  assert.ok(password && password.length >= 20)
  // The password never leaves the vault in results.
  assert.doesNotMatch(JSON.stringify(result), new RegExp(password))
  const file = join(root, "pw", passwordName(result.slug))
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(statSync(join(root, "pw")).mode & 0o777, 0o700)
  assert.deepEqual(readdirSync(join(root, "pw")), [passwordName(result.slug)])
  // Placeholder finalize, then password, then the real upload.
  const order = fake.log.filter((l) =>
    /^(POST publish$|PATCH|PUT publish\/|PUT storage|POST publish\/.*finalize)/.test(l),
  )
  assert.deepEqual(order, [
    "POST publish",
    "PUT storage",
    "POST publish/{slug}/finalize",
    "PATCH publish/{slug}/metadata",
    "PUT publish/{slug}",
    "PUT storage",
    "POST publish/{slug}/finalize",
  ])
  // Anonymous visitors get the gate; the stored password unlocks the page.
  assert.equal(await publisher.gated(result.slug, signal), true)
  assert.equal(sha(await publisher.readback(result.slug, "", signal)), result.digest)
})

test("the real title waits for the password, a new Site is reported at once, and a lost password is repaired", async (t) => {
  const { fake, publisher } = setup(t)
  const sites: string[] = []
  const first = await publisher.publish(
    { title: "Private plan", files: [html("one")], onSite: (slug) => sites.push(slug) },
    signal,
  )
  assert.equal(first.state, "published")
  if (first.state !== "published") return
  assert.deepEqual(fake.names, ["Attaché", "Private plan"])
  assert.deepEqual(sites, [first.slug])
  // A revision whose PUT drops the password: the failure is reported, and the Site is gated again
  // (or gone) before it is.
  fake.resetOnPut = true
  const asset: PageFile = {
    path: "notes.txt",
    bytes: new TextEncoder().encode("x"),
    contentType: "text/plain",
  }
  await assert.rejects(
    publisher.publish({ title: "Private plan", files: [html("two"), asset], slug: first.slug }, signal),
    /lost its password/,
  )
  const site = fake.sites.get(first.slug)
  assert(!site || site.password, "the Site is protected again or removed")
  if (site) assert.equal(await publisher.gated(first.slug, signal, ["notes.txt"]), true)
})

test("revisions update the same Site in place and wait out a stale edge", async (t) => {
  const { fake, publisher } = setup(t)
  const store = new Store()
  const delivery = new PageDelivery(store, publisher)
  const first = await delivery.deliver(
    "req",
    1,
    { title: "Plan", summary: "Plan", files: [html("one")] },
    signal,
  )
  fake.stale = 2
  const posts = fake.log.filter((l) => l === "POST publish").length
  const second = await delivery.deliver(
    "req",
    2,
    { title: "Plan", summary: "Plan", files: [html("two")] },
    signal,
  )
  assert.equal(second.slug, first.slug)
  assert.notEqual(second.version, first.version)
  assert.equal(fake.log.filter((l) => l === "POST publish").length, posts)
  assert.equal(fake.stale, 0)
  // Retrying the same revision returns the stored receipt without publishing.
  const before = fake.log.length
  const again = await delivery.deliver(
    "req",
    2,
    { title: "Plan", summary: "Plan", files: [html("two")] },
    signal,
  )
  assert.deepEqual(again, second)
  assert.equal(fake.log.length, before)
  const outcome = delivery.outcome(second, "Your plan")
  assert.equal(outcome.url, second.url)
  assert.deepEqual(outcome.evidence, [second.ref])
})

test("public publishing goes to the sink unless a gate admits it", async (t) => {
  const { fake, publisher, sunk } = setup(t)
  const r = await publisher.publish({ title: "Open", files: [html("hello")], access: "public" }, signal)
  assert.equal(r.state, "sunk")
  assert.equal(sunk.length, 1)
  assert.equal(sunk[0].class, "CP")
  assert.equal(sunk[0].request.files[0].hash, sha(html("hello").bytes))
  assert.deepEqual(fake.log, [])
  await assert.rejects(
    new PageDelivery(new Store(), publisher).deliver(
      "r",
      1,
      { title: "Open", summary: "s", files: [html("x")], access: "public" },
      signal,
    ),
    /approval/,
  )
  const admitted = setup(t, { allowPublic: true })
  const p = await admitted.publisher.publish(
    { title: "Open", files: [html("hello")], access: "public" },
    signal,
  )
  assert.equal(p.state, "published")
  assert.equal(
    admitted.fake.log.some((l) => l.startsWith("PATCH")),
    false,
  )
})

test("reserved manifests, traversal and mismatched live files are refused", async (t) => {
  const { fake, publisher } = setup(t)
  const bytes = new TextEncoder().encode("{}")
  for (const path of [".herenow/proxy.json", "../x.html", "a//b.html", "/abs.html"])
    await assert.rejects(
      publisher.publish(
        { title: "x", files: [html("a"), { path, bytes, contentType: "application/json" }] },
        signal,
      ),
    )
  await assert.rejects(
    publisher.publish(
      {
        title: "x",
        files: [
          { path: "a.css", bytes, contentType: "text/css" },
          { path: "b.css", bytes, contentType: "text/css" },
        ],
      },
      signal,
    ),
    /index/,
  )
  assert.deepEqual(fake.log, [])
  fake.tamper = true
  await assert.rejects(publisher.publish({ title: "x", files: [html("a")] }, signal), /match/)
})

test("non-page files go to the private Drive with conditional writes", async (t) => {
  const { fake, api } = setup(t)
  const drive = new HereNowDrive(api, fake.fetch)
  const one = await drive.put("attache/report.pdf", new TextEncoder().encode("one"), signal)
  assert.equal(one.digest, sha("one"))
  await drive.put("attache/report.pdf", new TextEncoder().encode("two"), signal)
  assert.deepEqual(
    fake.log.filter((l) => l.startsWith("drive-condition")),
    ["drive-condition *", "drive-condition match"],
  )
  assert.equal(new TextDecoder().decode(await drive.read("attache/report.pdf", signal)), "two")
  await drive.remove("attache/report.pdf", signal)
  assert.equal(await drive.stat("attache/report.pdf", signal), undefined)
  await assert.rejects(drive.put("../escape", new Uint8Array(1), signal))
})

test("a reviewed worker page is delivered as its here.now link with the publication in the proof", async (t) => {
  const { publisher } = setup(t)
  const clock = new ManualClock()
  const root = mkdtempSync(join(tmpdir(), "attache-herenow-app-"))
  const lab = fixture(root, { clock, auto: false, persist: false })
  t.after(() => {
    lab.close()
    rmSync(root, { recursive: true, force: true })
  })
  const { app, world, store } = lab
  const delivery = new PageDelivery(store, publisher)
  const inner: Runner = {
    start: world.runner.start.bind(world.runner),
    read: world.runner.read.bind(world.runner),
    control: world.runner.control.bind(world.runner),
    review: world.runner.review.bind(world.runner),
  }
  const wrapped = publishingRunner(inner, delivery, async (a) =>
    new TextEncoder().encode(world.db.get<string>("artifacts", a.url)!),
  )
  world.runner.review = (a, r) => wrapped.review(a, r, signal) as ReturnType<typeof world.runner.review>
  const run = await app.receive(world.turn("Make a page for Sunday"))
  world.runner.complete(run.worker!)
  clock.advance(2 * minute)
  await app.tick(true)
  const done = app.inbox.get(run.id)!
  assert.equal(done.state, "done")
  const receipt = delivery.receipt(run.id, done.revision)!
  assert.ok(receipt)
  const sent = world.transport
    .messages(run.id)
    .map((m) => m.text)
    .join("\n")
  assert.ok(sent.includes(receipt.url), "the delivered message carries the here.now link")
  assert.ok(!sent.includes("fixture.invalid/result"), "not the worker preview link")
  assert.equal(done.outcome?.url, receipt.url)
  assert.ok(done.proof)
  assert.equal(sha(await publisher.readback(receipt.slug, "", signal)), receipt.digest)
})

test("research results render as an escaped page", () => {
  const [page] = researchPage({
    title: "Q <script>",
    summary: "Short answer.",
    sections: [{ heading: "Detail", body: "a\n\nb" }],
    sources: [
      { title: "Doc", url: "https://example.com/a" },
      { title: "Bad", url: "javascript:alert(1)" },
    ],
  })
  const text = new TextDecoder().decode(page.bytes)
  assert.match(text, /Q &lt;script&gt;/)
  assert.doesNotMatch(text, /javascript:/)
  assert.match(text, /<p>a<\/p>\n<p>b<\/p>/)
  assert.match(text, /noindex/)
})
