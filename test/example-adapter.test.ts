// The worked example from docs/writing-an-adapter.md. Keep the two in sync.
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import { Http, bearer, fileSecrets, type Fetcher } from "../src/adapters/http.ts"
import { Fault, requireThat } from "../src/core/util.ts"

// A read-only client for a hypothetical bookmarks service.
const bookmark = z.object({ id: z.string(), title: z.string(), url: z.string().url() })
export class Bookmarks {
  api: Http
  constructor(api: Http) {
    this.api = api
  }
  async search(query: string, signal: AbortSignal) {
    requireThat(query.trim().length > 0 && query.length <= 200, "bad-input")
    const r = await this.api.json(
      "v1/bookmarks?" + new URLSearchParams({ q: query }),
      { signal },
      z.object({ items: z.array(bookmark).max(50) }),
    )
    return r.items
  }
}

test("an adapter maps a typed HTTP API and its failures without leaking the credential", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "example-adapter-"))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  const tokenFile = join(dir, "bookmarks-token")
  writeFileSync(tokenFile, "placeholder-token\n", { mode: 0o600 })

  const seen: { url: string; auth?: string }[] = []
  const fetcher: Fetcher = async (url, init) => {
    seen.push({ url: url.href, auth: (init.headers as Record<string, string>).Authorization })
    if (url.searchParams.get("q") === "missing") return new Response("", { status: 404 })
    return Response.json({ items: [{ id: "1", title: "Example", url: "https://example.com/" }] })
  }
  const api = new Http(
    "https://bookmarks.example.invalid/api/",
    bearer(fileSecrets({ bookmarks: tokenFile }), "bookmarks"),
    fetcher,
  )
  const client = new Bookmarks(api)

  const items = await client.search("example", AbortSignal.timeout(1000))
  assert.equal(items[0].title, "Example")
  assert.equal(seen[0].url, "https://bookmarks.example.invalid/api/v1/bookmarks?q=example")
  assert.equal(seen[0].auth, "Bearer placeholder-token")

  // HTTP statuses become typed faults the runtime already knows how to report.
  await assert.rejects(client.search("missing", AbortSignal.timeout(1000)), (err: unknown) => {
    assert.ok(err instanceof Fault)
    assert.equal(err.code, "missing-capability")
    return true
  })
  // Plain HTTP is refused except on loopback.
  assert.throws(() => new Http("http://bookmarks.example.invalid/"))
})
