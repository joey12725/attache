import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { day, minute } from "../src/core/util.ts"
import { phoneLab } from "../src/fixture/phone.ts"

async function open(t: TestContext) {
  const rig = await phoneLab()
  t.after(rig.close)
  const { visit, item, origin, callback } = rig
  async function start() {
    const entry = await visit(item(3), { method: "POST", headers: { origin } })
    assert.equal(entry.status, 303)
    const [cookie] = entry.headers["set-cookie"]!
    assert.ok(
      cookie.startsWith("__Host-") && cookie.includes("HttpOnly; SameSite=Lax") && cookie.includes("Secure;"),
    )
    assert.ok(!entry.headers.location!.includes(item(3)))
    return { url: callback(entry.headers.location!), headers: { cookie: cookie.split(";")[0] } }
  }
  async function login() {
    const { url, headers } = await start()
    const completed = await visit(url, { headers })
    assert.equal(completed.status, 303)
    assert.ok(completed.headers.location === origin + item(3))
    return { cookie: completed.headers["set-cookie"]![1].split(";")[0] }
  }
  async function denied(result: Awaited<ReturnType<typeof visit>>) {
    assert.equal(result.status, 303)
    assert.ok(result.headers.location === "/m/auth/unavailable")
    assert.equal(result.headers["referrer-policy"], "no-referrer")
    assert.equal(result.headers["set-cookie"], undefined)
    assert.ok(result.body === "")
    const page = await visit(result.headers.location)
    assert.equal(page.status, 403)
    assert.equal(page.headers["cache-control"], "private, no-store")
    assert.match(page.body, /Couldn’t open this item/)
    assert.ok(!page.body.includes(item(3)) && !page.body.includes(rig.report.items[2].card))
  }
  return { ...rig, start, login, denied }
}

test("a phone scan opens a single edition after owner verification without granting jobs, feedback or other access", async (t) => {
  const { item, visit, login, identity, report, lab, clock, links } = await open(t)
  const landing = await visit(item(3))
  assert.match(landing.body, /Sign in with Discord/)
  assert.ok(!landing.body.includes(report.items[2].card))
  assert.equal(landing.headers["cache-control"], "private, no-store")
  assert.equal(landing.headers["set-cookie"], undefined)
  const different = report.items.find((i) => i.n !== 3 && i.sensitivity !== "shared-safe")!
  assert.equal((await visit(item(different.n))).body, landing.body)
  assert.match(landing.body, /data:image\/webp/)
  assert.doesNotMatch(landing.body, /<script|<iframe/)
  assert.match(
    String(landing.headers["content-security-policy"] ?? ""),
    /default-src 'none'; img-src data:; font-src data:/,
  )
  assert.equal(identity.calls, 0)
  const headers = await login()
  assert.equal(identity.calls, 1)
  assert.equal(identity.ownerReads, 1)
  const page = await visit(item(3), { headers })
  assert.ok(page.body.includes(report.items[2].card))
  assert.ok(page.body.includes(item(2)) && page.body.includes(item(4)))
  assert.ok(!landing.body.includes(item(2)) && !landing.body.includes(item(4)))
  const shared = report.items.find(
    (i) => i.sensitivity === "shared-safe" && i.evidence.every((e) => e.visibility === "shareable-in-scope"),
  )
  if (shared) assert.doesNotMatch((await visit(item(shared.n))).body, /<nav|Sign out/)
  links.revoke(report.id, 4)
  assert.ok(!(await visit(item(3), { headers })).body.includes(item(4)))
  const other = report.items.find((i) => i.n !== 3 && i.sensitivity !== "shared-safe")!
  assert.ok((await visit(item(other.n), { headers })).body.includes("Sign out"))
  assert.equal((await visit("/v1/jobs", { method: "POST", headers })).status, 403)
  assert.equal(lab.store.rows("effect").length, 0)
  assert.equal(lab.store.rows("grant").length, 0)
  const missing = await visit(item(3).replace("/3/", "/4/"), { headers })
  assert.equal(missing.status, 404)
  links.revoke(report.id, 3)
  assert.equal((await visit(item(3), { headers })).status, 404)
  clock.advance(30 * minute)
  assert.match((await visit(item(other.n), { headers })).body, /Sign in with Discord/)
  assert.equal(links.phone!.sessions.size, 0)
  clock.advance(31 * day)
  assert.equal((await visit(item(other.n), { headers })).status, 404)
})
test("cross-site form posts, host confusion, state replay, borrowed browsers, duplicate parameters and incorrect issuers fail closed", async (t) => {
  const { visit, start, identity, item, links, origin, clock, denied } = await open(t)
  const method = "POST"
  for (const headers of [
    { origin: "https://other.invalid" },
    { origin, host: "elsewhere.invalid" },
    { origin: "null" },
  ] as Record<string, string>[])
    assert.equal((await visit(item(3), { method, headers })).status, 403)
  assert.equal(links.phone!.pending.size, 0)
  const { url, headers } = await start()
  await denied(await visit(url))
  await denied(await visit(url, { headers: { cookie: headers.cookie + "; " + headers.cookie } }))
  assert.equal(identity.calls, 0)
  const results = await Promise.all([visit(url, { headers }), visit(url, { headers })])
  assert.equal(results.filter((r) => r.headers.location === origin + item(3)).length, 1)
  await denied(results.find((r) => r.headers.location !== origin + item(3))!)
  assert.equal(identity.calls, 1)
  for (const variant of ["duplicate", "wrong", "denied", "late"]) {
    const { url, headers } = await start()
    if (variant === "late") clock.advance(5 * minute)
    const invalid =
      variant === "duplicate"
        ? url + "&state=x"
        : variant === "wrong"
          ? url.replace("discord.com", "different.invalid")
          : variant === "denied"
            ? url + "&error=denied"
            : url
    await denied(await visit(invalid, { headers }))
  }
  assert.equal(identity.calls, 1)
})
test("wrong accounts, extra scopes, an unavailable provider, revoked links and a lost lease cannot create a session", async (t) => {
  const { visit, start, identity, item, links, report, denied } = await open(t)
  for (const failure of ["account", "scope", "down", "lease", "revoked"]) {
    identity.account = failure === "account" ? "223" : "123"
    identity.scope = failure === "scope" ? "identify email" : "identify"
    identity.service = failure === "down" ? "down" : "ok"
    identity.active = true
    identity.onRead = () => {
      if (failure === "lease") identity.active = false
      if (failure === "revoked") links.revoke(report.id, 3)
    }
    const { url, headers } = await start()
    const result = await visit(url, { headers })
    await denied(result)
    assert.equal(result.headers["set-cookie"], undefined)
    assert.equal(links.phone!.sessions.size, 0)
    assert.ok(!result.body.includes(item(3)) && !result.body.includes(report.items[2].card))
  }
  assert.equal(identity.ownerReads, 3)
})
test("sign-out requires a same-origin post and immediately invalidates a copied session cookie", async (t) => {
  const { visit, login, item, origin } = await open(t)
  const headers = await login()
  assert.equal((await visit("/m/sign-out", { headers, method: "POST" })).status, 403)
  assert.match((await visit(item(3), { headers })).body, /Sign out/)
  const out = await visit("/m/sign-out", { headers: { ...headers, origin }, method: "POST" })
  assert.equal(out.status, 200)
  assert.match(out.body, /Signed out/)
  assert.match((await visit(item(3), { headers })).body, /Sign in with Discord/)
})

test("a route is pinned to the exact card and links even if a later edit preserves the underlying fact hash", async (t) => {
  const { visit, login, item, lab, report } = await open(t)
  const headers = await login(),
    path = item(3)
  for (const edit of ["link", "source", "revision", "text"]) {
    const changed = structuredClone(report),
      card = changed.items[2]
    if (edit === "link") card.links = ["https://other.invalid/example"]
    if (edit === "source") card.evidence[0].source = "other"
    if (edit === "revision") changed.revision++
    if (edit === "text") card.card = "Replacement"
    lab.store.put("brief", report.id, changed)
    assert.equal((await visit(path, { headers })).status, 404, edit)
  }
})

test("a callback still waiting for identity verification cannot revive a sign-out or supersede a new sign-in", async (t) => {
  const { identity, item, links, visit, origin, denied, start } = await open(t)
  for (const action of ["/m/sign-out", item(3)]) {
    const arrived = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>()
    identity.onRead = async () => {
      arrived.resolve()
      await release.promise
    }
    const { url, headers } = await start()
    const first = visit(url, { headers })
    await arrived.promise
    try {
      const exit = await visit(action, { method: "POST", headers: { ...headers, origin } })
      if (action === "/m/sign-out") {
        assert.equal(exit.status, 200)
        assert.equal(exit.headers["set-cookie"]!.filter((v) => v.includes("Max-Age=0")).length, 2)
      } else assert.equal(exit.status, 303)
    } finally {
      release.resolve()
    }
    await denied(await first)
    assert.equal(links.phone!.sessions.size, 0)
    await denied(await visit(url, { headers }))
  }
  assert.equal(identity.calls, 2)
})
