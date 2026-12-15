import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, symlinkSync, statSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileSecrets } from "../src/adapters/http.ts"
import { parseSite, readPrivate } from "../src/ops/site.ts"
import { token } from "../src/core/util.ts"

test("generate the extended offline example, validate privately and preserve edits", (t) => {
  const root = mkdtempSync(join(tmpdir(), "site-")),
    path = join(root, "site.json")
  t.after(() => rmSync(root, { force: true, recursive: true }))
  const generate = () =>
    execFileSync(process.execPath, ["tools/site-example.ts", "--full"], {
      env: { ...process.env, ATTACHE_EXAMPLE_FILE: path },
      stdio: "pipe",
    })
  generate()
  generate()
  const site = parseSite(readPrivate(path))
  assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.equal(site.t3.inputClient, "builder")
  assert.equal(site.voices.frames.consent, false)
  assert.ok(site.recipients[0].held)
  assert.ok(site.daily?.morning && !Object.hasOwn(site.roles, "morning"))
  assert.equal(site.events.length, 1)
  assert.ok(site.clients.every((c) => site.secrets.files["client." + c.id]?.startsWith("/unbound/")))
  assert.equal(site.rooms[0].dinner, "scene.dinner")
  for (const name of [
    "fresh.calendar",
    "fresh.list",
    "fresh.events",
    "radar.calendar",
    "radar.studio",
    "radar.notes",
  ]) {
    const client = site.clients.find((c) => c.project === name)!
    assert.equal(client.role, "source")
    const other = site.clients.find((c) => c.project !== name && c.role === "source")!
    const replace = (id: string, project: string) => ({
      ...site,
      clients: site.clients.map((c) => (c.id === id ? { ...c, project } : c)),
    })
    assert.throws(() => parseSite(replace(other.id, name)))
    assert.throws(() => parseSite(replace(client.id, name + ".unknown")))
  }
  const result = execFileSync(process.execPath, ["src/service.ts", "--validate"], {
    env: { ...process.env, ATTACHE_SITE_FILE: path },
    encoding: "utf8",
  })
  assert.match(result, /offline/)
  // An unauthorized startup must reject the missing handover before probes,
  // including the local printer process configured in the expanded example.
  const held = spawnSync(process.execPath, ["src/service.ts", "--serve"], {
    env: { ...process.env, ATTACHE_SITE_FILE: path, ATTACHE_HOME: root, ATTACHE_RELEASE_FILE: "" },
    encoding: "utf8",
  })
  assert.equal(held.status, 1)
  assert.equal(held.stdout, "")
  assert.match(held.stderr, /startup held \(auth\)/)
  writeFileSync(path, "{}")
  assert.throws(generate)
  assert.deepEqual(readPrivate(path), {})
  chmodSync(path, 0o644)
  assert.throws(() => readPrivate(path))
})

test("a secret handle checks private permissions, size, format and rotation on every read", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "secret-")),
    path = join(root, "value")
  t.after(() => rmSync(root, { force: true, recursive: true }))
  const secret = fileSecrets({ example: path }),
    signal = new AbortController().signal
  const read = () => secret("example", signal)
  const initial = token()
  writeFileSync(path, initial + "\n", { mode: 0o600 })
  assert.equal((await read()) === initial, true)
  chmodSync(path, 0o640)
  await assert.rejects(read, /auth/)
  chmodSync(path, 0o600)
  writeFileSync(path, "x".repeat(65_537))
  await assert.rejects(read, /auth/)
  writeFileSync(path, token() + "\n" + token())
  await assert.rejects(read, /auth/)
  writeFileSync(path, token())
  assert.equal((await read()) === initial, false)
  await assert.rejects(() => secret("not-declared", signal), /auth/)
})

test("private site and credential readers reject a symbolic link even when its destination has restrictive modes", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "secret-link-"))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  const value = join(root, "value"),
    path = join(root, "reference")
  writeFileSync(value, "{}", { mode: 0o600 })
  symlinkSync(value, path)
  assert.throws(() => readPrivate(path))
  await assert.rejects(fileSecrets({ alias: path })("alias", new AbortController().signal))
})
