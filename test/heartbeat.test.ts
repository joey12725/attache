import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, execFile } from "node:child_process"
import { promisify } from "node:util"
import { createServer } from "node:https"
import { once } from "node:events"
import { mkdtempSync, rmSync, writeFileSync, readFileSync, utimesSync, chmodSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AddressInfo } from "node:net"
import { Store } from "../src/core/store.ts"
import { observer } from "../src/ops/observer.ts"
import { Sentinel, sign, type Beat } from "../src/ops/sentinel.ts"
import { ManualClock, minute, token } from "../src/core/util.ts"

test("a host-only HTTPS heartbeat requires the right accepted signal, status and timestamp", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "observer-")),
    db = new Store()
  t.after(() => {
    db.close()
    rmSync(dir, { force: true, recursive: true })
  })
  const key = join(dir, "server"),
    cert = join(dir, "local.crt")
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-keyout",
      key,
      "-out",
      cert,
    ],
    { stdio: "ignore" },
  )
  const sentinel = new Sentinel(db, ["wake-ready", "backup-window", "cache-space"])
  const values = new Map<string, string>()
  const secret = (k: string) => {
    if (!values.has(k)) values.set(k, token())
    return values.get(k)!
  }
  const service = observer(sentinel, async (k) => secret(k))
  const tls = createServer({ cert: readFileSync(cert), key: readFileSync(key) }, (req, res) => {
    if (req.url === "/heartbeat") return void service.emit("request", req, res)
    if (req.url === "/empty") return void res.end()
    if (req.url === "/wrong")
      return void res.end(JSON.stringify({ accepted: true, kind: "host", at: 1, ok: true }))
    res.writeHead(302, { location: "/heartbeat" })
    res.end()
  })
  tls.listen(0, "127.0.0.1")
  await once(tls, "listening")
  t.after(() => {
    tls.close()
  })
  const root = "https://127.0.0.1:" + (tls.address() as AddressInfo).port
  const config = join(dir, "route"),
    proof = join(dir, "stamp")
  const run = async (kind: string, route = "heartbeat") => {
    writeFileSync(
      config,
      'url = "' +
        root +
        "/" +
        route +
        '"\ncacert = "' +
        cert +
        '"\nheader = "Authorization: Bearer ' +
        secret(kind) +
        '"\n',
      { mode: 0o600 },
    )
    const r = await promisify(execFile)("bin/attache-heartbeat", [kind, config, proof], {
      env: { PATH: process.env.PATH, HOME: dir, NO_PROXY: "*" },
      timeout: 10000,
    })
    assert.equal(r.stdout + r.stderr, "")
    return db.get<Beat>("liveness", kind)?.ok
  }
  assert.equal(await run("host"), true)
  assert.equal(await run("alarm"), false)
  writeFileSync(proof, "")
  assert.equal(await run("evaluator"), true)
  utimesSync(proof, new Date(), new Date(Date.now() + minute))
  assert.equal(await run("egress"), false)
  utimesSync(proof, new Date(), new Date(Date.now() - 70 * minute))
  assert.equal(await run("canary"), false)
  for (const route of ["empty", "wrong", "redirect"]) await assert.rejects(run("host", route))
  await assert.rejects(run("wake-ready"))
  chmodSync(proof, 0o600)
  writeFileSync(proof, "unknown\n")
  await assert.rejects(run("backup-window"))
  assert.equal(db.get("liveness", "backup-window"), undefined)
  writeFileSync(proof, "failed\n")
  assert.equal(await run("cache-space"), false)
  assert.deepEqual(sentinel.status().urgent, ["cache-capacity"])
  writeFileSync(proof, "ok\n")
  assert.equal(await run("backup-window"), true)
  utimesSync(proof, new Date(), new Date(Date.now() - 3 * minute))
  await assert.rejects(run("wake-ready"))
  chmodSync(config, 0o644)
  await assert.rejects(run("drill"))
  assert.equal(db.get("liveness", "drill"), undefined)
})
test("time skew can never move successful evidence forward on the observer clock", (t) => {
  const clock = new ManualClock(),
    db = new Store(":memory:", clock),
    sentinel = new Sentinel(db),
    secret = token()
  t.after(() => db.close())
  const b: Beat = { kind: "host", at: clock.now() + minute, ok: true }
  assert.throws(() => sentinel.receive(b, sign(b, secret), secret))
  b.at = clock.now() + 3000
  assert.equal(sentinel.receive(b, sign(b, secret), secret), true)
  assert.equal(db.get("live-success", "host"), clock.now())
  clock.advance(3 * minute)
  assert.ok(sentinel.status().faults.includes("host"))
})
