import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fixture } from "../src/fixture/app.ts"
import { exampleSite } from "../src/fixture/site.ts"
import { ManualClock, minute, sha } from "../src/core/util.ts"
import { Http } from "../src/adapters/http.ts"
import { renderPage, type PageInput } from "../src/adapters/inspect-page.ts"
import { inspectPage } from "../src/adapters/page-review.ts"
import { artifactReview } from "../src/adapters/artifacts.ts"
import type { Child } from "../src/core/types.ts"

process.umask(0o077)
const root = mkdtempSync(join(tmpdir(), "attache-page-check-"))
const clock = new ManualClock(),
  lab = fixture(root, { clock, auto: false, persist: false })
try {
  const { world, app, store } = lab
  const initial = await app.receive(world.turn("Make a page for Saturday"))
  const request = await app.receive(world.turn("Sunday*"))
  assert.equal(request.id, initial.id)
  assert.equal(request.revision, 2)
  world.runner.complete(request.worker!)
  const child = world.db.get<Child>("workers", request.worker!)!
  const a = child.artifact!
  const original = world.db.get<string>("artifacts", a.url)!
  assert.ok(original.includes("<h1>Sunday.") && !original.includes("Saturday"))
  const url = a.url,
    plane = app.inbox.get(request.id)!.plane!.url
  const input: PageInput = { url, plane, zone: "America/Menominee", html: original, headers: {} }
  const check = async (expected: string, html: string, headers: PageInput["headers"] = {}) => {
    const result = await renderPage({ ...input, html, headers }, new AbortController().signal)
    assert.equal(result.status, expected, expected + " check")
    console.log("Detected", expected)
  }
  let reviewCount = 0
  const api = new Http("https://judgment.invalid", undefined, async (u, init) => {
    assert.equal(u.pathname, "/chat/completions")
    const body = JSON.parse(String(init.body))
    assert.equal(body.tools, undefined)
    const parts = body.messages[1].content
    const pictures = parts.filter((p: { type: string }) => p.type === "image_url")
    const checks = JSON.parse(parts[0].text)
    assert.match(checks.request, /Sunday/)
    assert.deepEqual(
      checks.checks.map((v: { width: number; buttons: number; downloads: number }) => [
        v.width,
        v.buttons,
        v.downloads,
      ]),
      [
        [390, 3, 3],
        [1440, 3, 3],
        [320, 3, 3],
        [820, 3, 3],
      ],
    )
    assert.equal(pictures.length, 4)
    assert.equal(new Set(pictures.map((p: { image_url: { url: string } }) => sha(p.image_url.url))).size, 4)
    reviewCount++
    return Response.json({
      choices: [
        {
          finish_reason: "stop",
          message: {
            content: JSON.stringify({
              fulfillment: "pass",
              phone: "pass",
              desktop: "pass",
              behavior: "pass",
            }),
          },
        },
      ],
    })
  })
  const site = {
    ...exampleSite().t3,
    reviews: root,
    artifactOrigins: ["https://fixture.invalid"],
    automaticPageReview: true,
  }
  let fetches = 0
  app.workers.runner.review = artifactReview(
    site,
    async (link) => {
      assert.equal(link.href, url)
      fetches++
      return new Response(original, { headers: { "content-type": "text/html; charset=utf-8" } })
    },
    inspectPage({
      store,
      board: world.board,
      api,
      model: "fixture",
      taste: "Keep the decision in view.",
      zone: input.zone,
    }),
  )
  await app.wake(request.id)
  const result = app.inbox.get(request.id)!
  assert.equal(result.state, "done", result.remaining)
  assert.equal(result.outcome?.url, url)
  assert.equal(reviewCount, 1)
  assert.equal(fetches, 2)
  assert.ok(!JSON.stringify(store.rows("review-result")).includes("image_url"))
  clock.advance(minute)
  await lab.install.poll(true)
  assert.equal(world.transport.messages(request.id).filter((m) => m.kind === "answer").length, 1)
  assert.equal(world.db.get<Child>("workers", request.worker!)!.state, "settled")
  console.log(
    "Four offline renders, 12 control changes, 12 file checks, one simulated visual decision, one delivery.",
  )
  await check("work", original.replace("<a href=", '<a onclick="event.preventDefault()" href='))
  await check("overflow", original.replace("</style>", "body{width:1980px}</style>"))
  await check("action", original.replace("<script>", "<script type='text/plain'>"))
  await check(
    "target",
    original.replace(
      "</style>",
      "button{padding:0!important;height:13px!important;min-height:1px!important}</style>",
    ),
  )
  await check("semantics", original.replace("<h1>", "<h3>").replace("</h1>", "</h3>"))
  await check("link", original.replace("</main>", '<a href="#missing">See more</a></main>'))
  await check("script", original.replace("<script>", "<script>throw Error()</script><script>"))
  await check(
    "unsupported",
    original.replace("</main>", '<img src="https://asset.invalid/unknown.png"></main>'),
  )
  await check("action", original, { "content-security-policy": "script-src 'none'" })
  console.log(
    "Page checks used an isolated Chromium process. No remote model or external site was contacted.",
  )
} finally {
  lab.close()
  rmSync(root, { recursive: true, force: true })
}
