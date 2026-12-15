import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { once } from "node:events"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AddressInfo } from "node:net"
import { Fault } from "../src/core/util.ts"
import { envLogin, openVault, readEnvFile } from "../src/adapters/infisical.ts"
import { configureSecrets, siteSchema } from "../src/ops/site.ts"

const clientId = "client-identity-0001"
const clientSecret = "client-secret-value-0001"
type Fake = {
  base: string
  logins: number
  reads: { path: string; folder: string; auth: string }[]
  secrets: Record<string, Record<string, string>>
  revoke: () => void
  ttl: number
  close: () => Promise<void>
}

async function fakeVault(t: TestContext, folders: Record<string, Record<string, string>>): Promise<Fake> {
  let issued = 0
  const live = new Set<string>()
  const state: Partial<Fake> = { logins: 0, reads: [], secrets: folders, ttl: 3600 }
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url!, "http://local")
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" })
      res.end(JSON.stringify(body))
    }
    if (req.method === "POST" && url.pathname === "/api/v1/auth/universal-auth/login") {
      let raw = ""
      for await (const chunk of req) raw += chunk
      const body = JSON.parse(raw)
      state.logins!++
      if (body.clientId !== clientId || body.clientSecret !== clientSecret) return send(401, {})
      const token = "access-token-" + String(++issued).padStart(8, "0")
      live.add(token)
      return send(200, {
        accessToken: token,
        expiresIn: state.ttl,
        accessTokenMaxTTL: 0,
        tokenType: "Bearer",
      })
    }
    const m = /^\/api\/v4\/secrets\/([\w.-]+)$/.exec(url.pathname)
    if (req.method === "GET" && m) {
      const auth = (req.headers.authorization ?? "").replace(/^Bearer /, "")
      const folder = url.searchParams.get("secretPath") ?? ""
      state.reads!.push({ path: m[1], folder, auth })
      if (!live.has(auth)) return send(401, {})
      if (url.searchParams.get("projectId") !== "project" || url.searchParams.get("environment") !== "prod")
        return send(400, {})
      if (folder === "/forbidden") return send(403, {})
      const value = folders[folder]?.[m[1]]
      if (!value) return send(404, {})
      return send(200, { secret: { secretKey: m[1], secretValue: value } })
    }
    send(404, {})
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()))
  t.after(close)
  return Object.assign(state, {
    base: "http://127.0.0.1:" + (server.address() as AddressInfo).port,
    revoke: () => live.clear(),
    close,
  }) as Fake
}

function loginFile(t: TestContext, secret = clientSecret, mode = 0o600) {
  const dir = mkdtempSync(join(tmpdir(), "vault-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, "login.env")
  writeFileSync(
    file,
    `# machine identity\nINFISICAL_URL=http://vault.invalid\nINFISICAL_CLIENT_ID=${clientId}\nINFISICAL_CLIENT_SECRET="${secret}"\n`,
    { mode },
  )
  // Exercise the requested permission bits even under a restrictive umask.
  chmodSync(file, mode)
  return file
}

const handles = {
  "memory.read": { name: "MEMORY_AGENT_TOKEN" },
  voice: { name: "ELEVENLABS_API_KEY" },
  pinned: { name: "PINNED_KEY", path: "/runtime" },
  absent: { name: "NOT_THERE" },
}

test("universal auth logs in once, caches the token and searches folders in order", async (t) => {
  const fake = await fakeVault(t, {
    "/runtime/attache": { MEMORY_AGENT_TOKEN: "attache-folder-value-1" },
    "/runtime": {
      MEMORY_AGENT_TOKEN: "shadowed-runtime-value",
      ELEVENLABS_API_KEY: "runtime-folder-value",
      PINNED_KEY: "pinned-folder-value",
    },
  })
  const vault = openVault({
    base: fake.base,
    login: envLogin(loginFile(t)),
    projectId: "project",
    environment: "prod",
    handles,
    paths: ["/runtime/attache", "/runtime"],
  })
  const signal = AbortSignal.timeout(5000)
  const [a, b] = await Promise.all([
    vault.resolve("memory.read", signal),
    vault.resolve("memory.read", signal),
  ])
  assert.equal(a, "attache-folder-value-1")
  assert.equal(b, a)
  assert.equal(await vault.resolve("voice", signal), "runtime-folder-value")
  assert.equal(await vault.resolve("pinned", signal), "pinned-folder-value")
  assert.equal(fake.logins, 1, "concurrent first use shares one login")
  assert.deepEqual(
    fake.reads.filter((r) => r.path === "ELEVENLABS_API_KEY").map((r) => r.folder),
    ["/runtime/attache", "/runtime"],
  )
  assert.deepEqual(
    fake.reads.filter((r) => r.path === "PINNED_KEY").map((r) => r.folder),
    ["/runtime"],
  )
  assert.equal(await vault.where("voice", signal), "/runtime")
  await assert.rejects(vault.resolve("absent", signal), (e: unknown) => {
    assert(e instanceof Fault && e.code === "missing-capability")
    return true
  })
  await assert.rejects(vault.resolve("unknown-handle", signal), (e: unknown) => {
    assert(e instanceof Fault && e.code === "auth")
    return true
  })
})

test("a revoked token gets one fresh login and an expiring token is renewed early", async (t) => {
  const fake = await fakeVault(t, { "/runtime/attache": { MEMORY_AGENT_TOKEN: "attache-folder-value-1" } })
  let now = 1_000_000
  const vault = openVault({
    base: fake.base,
    login: envLogin(loginFile(t)),
    projectId: "project",
    environment: "prod",
    handles,
    paths: ["/runtime/attache"],
    now: () => now,
  })
  const signal = AbortSignal.timeout(5000)
  await vault.resolve("memory.read", signal)
  fake.revoke()
  assert.equal(await vault.resolve("memory.read", signal), "attache-folder-value-1")
  assert.equal(fake.logins, 2)
  // 3600 s lifetime renews a minute early.
  now += 3540_000 - 1
  await vault.resolve("memory.read", signal)
  assert.equal(fake.logins, 2)
  now += 2
  await vault.resolve("memory.read", signal)
  assert.equal(fake.logins, 3)
})

test("a permission failure stops the search instead of falling through", async (t) => {
  const fake = await fakeVault(t, { "/runtime": { MEMORY_AGENT_TOKEN: "lower-priority-copy" } })
  const vault = openVault({
    base: fake.base,
    login: envLogin(loginFile(t)),
    projectId: "project",
    environment: "prod",
    handles,
    paths: ["/forbidden", "/runtime"],
  })
  await assert.rejects(vault.resolve("memory.read", AbortSignal.timeout(5000)), (e: unknown) => {
    assert(e instanceof Fault && e.code === "auth")
    return true
  })
  assert(!fake.reads.some((r) => r.folder === "/runtime"))
})

test("wrong client credentials fail without echoing them", async (t) => {
  const fake = await fakeVault(t, {})
  const vault = openVault({
    base: fake.base,
    login: envLogin(loginFile(t, "wrong-secret-value-xyz")),
    projectId: "project",
    environment: "prod",
    handles,
    paths: ["/runtime/attache"],
  })
  await assert.rejects(vault.resolve("memory.read", AbortSignal.timeout(5000)), (e: unknown) => {
    assert(e instanceof Fault && e.code === "auth")
    assert(!String(e.message).includes("wrong-secret") && !String(e.stack).includes("wrong-secret"))
    return true
  })
  assert.equal(fake.reads.length, 0)
})

test("a closed port forward gives a clear, credential-free error", async (t) => {
  const fake = await fakeVault(t, {})
  const base = fake.base
  await fake.close()
  const vault = openVault({
    base,
    login: envLogin(loginFile(t)),
    projectId: "project",
    environment: "prod",
    handles,
    paths: ["/runtime/attache"],
  })
  await assert.rejects(vault.resolve("memory.read", AbortSignal.timeout(5000)), (e: unknown) => {
    assert(e instanceof Fault && e.code === "unavailable")
    assert.match(e.message, /unreachable at http:\/\/127\.0\.0\.1:\d+.*SSH port forward/)
    assert(!e.message.includes(clientSecret) && !e.message.includes(clientId))
    return true
  })
})

test("the login file must be private", async (t) => {
  await assert.rejects(readEnvFile(loginFile(t, clientSecret, 0o644)), (e: unknown) => {
    assert(e instanceof Fault && e.code === "auth")
    return true
  })
  const values = await readEnvFile(loginFile(t))
  assert.equal(values.INFISICAL_CLIENT_SECRET, clientSecret)
})

test("the site keystore accepts a login file and folder search", async (t) => {
  const fake = await fakeVault(t, { "/runtime": { ELEVENLABS_API_KEY: "runtime-folder-value" } })
  const keystore = siteSchema.shape.secrets.shape.infisical.unwrap()
  const parsed = keystore.parse({
    login: loginFile(t),
    paths: ["/runtime/attache", "/runtime"],
    projectId: "project",
    environment: "prod",
    handles: { elevenlabs: { name: "ELEVENLABS_API_KEY" } },
  })
  assert.throws(() => keystore.parse({ ...parsed, tokenFile: "/token" }))
  assert.throws(() => keystore.parse({ ...parsed, paths: undefined }))
  const site = {
    settings: { bindings: { keystore: fake.base } },
    secrets: { files: {}, infisical: parsed },
  } as unknown as Parameters<typeof configureSecrets>[0]
  const { resolve, resolver } = configureSecrets(site)
  assert(resolver)
  assert.equal(await resolve("elevenlabs", AbortSignal.timeout(5000)), "runtime-folder-value")
  assert.equal(fake.logins, 1)
})
