import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createServer, type AddressInfo } from "node:net"
import {
  chmodSync,
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  statSync,
  mkdirSync,
  symlinkSync,
} from "node:fs"
import { day, minute, ManualClock, token } from "../src/core/util.ts"
import { Store } from "../src/core/store.ts"
import { sampleGuards, guardConfig, type GuardConfig } from "../src/ops/guard.ts"
import { coreBeats, safeguards, Sentinel, sign, type Beat } from "../src/ops/sentinel.ts"
import { observerConfig } from "../src/ops/observer.ts"

function lab(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "guard-"))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  const expected = join(root, "expected"),
    proof = join(root, "actual"),
    directory = join(root, "signals")
  const a = join(root, "a"),
    b = join(root, "b")
  const write = (file: string, value: unknown) => writeFileSync(file, JSON.stringify(value), { mode: 0o600 })
  const config: GuardConfig = {
    directory,
    wake: { expected, proof },
    criticalBackups: [
      { receipt: a, intervalMs: day },
      { receipt: b, intervalMs: 2 * day },
    ],
    cache: { mount: join(root, "disk") },
  }
  const clock = new ManualClock()
  return { config, root, expected, proof, directory, a, b, write, clock }
}
test("an imminent work alarm requires fresh expectation and arming proof for that exact time", (t) => {
  const { config, directory, expected, proof, write, clock } = lab(t)
  const checked = clock.now(),
    at = checked + 30 * minute
  const step = () => sampleGuards(config, clock.now())["wake-ready"]
  assert.equal(step(), "unknown")
  write(expected, { checked, at, workday: false })
  assert.equal(step(), "ok")
  write(expected, { checked, at: at + 1, workday: true })
  assert.equal(step(), "ok")
  write(expected, { checked, at, workday: true })
  assert.equal(step(), "failed")
  write(proof, { checked, at: at + 1, verified: true })
  assert.equal(step(), "failed")
  write(proof, { checked: checked + 1, at, verified: true })
  assert.equal(step(), "failed")
  write(proof, { checked, at, verified: true })
  assert.equal(step(), "ok")
  assert.equal(readFileSync(join(directory, "wake-ready"), "utf8"), "ok\n")
  assert.equal(statSync(join(directory, "wake-ready")).mode & 0o777, 0o600)
  clock.advance(3 * minute)
  assert.equal(step(), "unknown")
  write(expected, { checked: clock.now(), at, workday: true })
  assert.equal(step(), "failed")
  write(expected, { checked: clock.now() + 1, at, workday: true })
  assert.equal(step(), "unknown")
})
test("every critical backup must be provably over twice its own interval before paging", (t) => {
  const { config, write, a, b, clock } = lab(t)
  const at = clock.now(),
    receipt = { finished: at - 4 * day - 1, verified: true, manifest: "b".repeat(64), bytes: 1 }
  const step = () => sampleGuards(config, at)["backup-window"]
  write(a, receipt)
  assert.equal(step(), "unknown")
  for (const bad of [{ verified: false }, { bytes: 0 }, { finished: at + 1 }, { manifest: "none" }]) {
    write(b, { ...receipt, ...bad })
    assert.equal(step(), "unknown")
  }
  write(b, { ...receipt, finished: at - 4 * day })
  assert.equal(step(), "ok")
  write(b, receipt)
  assert.equal(step(), "failed")
  chmodSync(a, 0o644)
  assert.equal(step(), "unknown")
  write(b, { ...receipt, finished: at })
  assert.equal(step(), "ok")
})
test("high disk results need comparable readings of the same volume and clear below the threshold", (t) => {
  const { config, clock, root, directory } = lab(t)
  mkdirSync(config.cache!.mount)
  assert.equal(sampleGuards(config, clock.now())["cache-space"], "unknown")
  const step = (percent: number, identity = "same") => {
    clock.advance(minute)
    return sampleGuards(config, clock.now(), () => ({ percent, identity }))["cache-space"]
  }
  assert.equal(step(96), "unknown")
  assert.equal(step(96), "ok")
  assert.equal(step(97), "failed")
  assert.equal(step(97), "failed")
  assert.equal(step(94), "ok")
  assert.equal(step(95), "failed")
  assert.equal(step(99, "other"), "unknown")
  assert.equal(step(100, "other"), "failed")
  clock.advance(6 * minute)
  assert.equal(step(100, "other"), "unknown")
  assert.equal(step(101), "unknown")
  symlinkSync(directory, join(root, "symlink"))
  assert.throws(() => sampleGuards({ ...config, directory: join(root, "symlink") }))
  assert.throws(() =>
    guardConfig.parse({
      ...config,
      wake: { expected: join(directory, "backup-window"), proof: config.wake!.proof },
    }),
  )
  assert.throws(() => guardConfig.parse({ directory }))
  chmodSync(directory, 0o755)
  assert.throws(() => sampleGuards(config))
})
test("owner and maintenance receipts identify separate episodes and survive stale evidence", (t) => {
  const clock = new ManualClock(),
    db = new Store(":memory:", clock),
    secret = token()
  t.after(() => db.close())
  const s = new Sentinel(db, safeguards)
  const send = (kind: Beat["kind"], ok = true) => {
    const b = { kind, ok, at: clock.now() }
    s.receive(b, sign(b, secret), secret)
  }
  const receipts: string[] = [],
    maintenance: string[] = []
  const post = async (id: string, cause: string) => {
    receipts.push(id)
    assert.equal(cause, "imminent-alarm")
    return receipts.length === 1 ? "unconfirmed" : id
  }
  const maintain = async (id: string, cause: string) => {
    maintenance.push(id)
    assert.equal(cause, "monitor-impaired")
    return id
  }
  const healthy = () => {
    for (const k of [...coreBeats, ...safeguards]) send(k)
    db.put("sentinel", "last-check", { at: clock.now(), pager: true, maintenance: true })
  }
  return (async () => {
    assert.ok(!s.readiness().ok)
    healthy()
    assert.ok(s.readiness().ok)
    clock.advance(1000)
    send("wake-ready", false)
    assert.equal(s.readiness().ok, false)
    await s.deliver(undefined, post)
    for (let i = 0; i < 2; i++) await s.maintain(maintain)
    assert.equal(maintenance.length, 1)
    await s.deliver(undefined, post)
    await s.maintain(maintain)
    assert.equal(receipts[0], receipts[1])
    assert.equal(receipts.length, 2)
    clock.advance(4 * minute)
    assert.ok(s.status().faults.includes("wake-ready"))
    assert.deepEqual(s.status().urgent, [])
    await s.deliver(undefined, post)
    await s.maintain(maintain)
    assert.equal(maintenance.length, 2)
    assert.notEqual(maintenance[0], maintenance[1])
    send("wake-ready", false)
    await s.deliver(undefined, post)
    assert.equal(receipts.length, 2)
    clock.advance(1000)
    healthy()
    await s.deliver(undefined, post)
    await s.maintain(maintain)
    assert.equal(s.readiness().ok, true)
    clock.advance(1000)
    send("wake-ready", false)
    await s.deliver(undefined, post)
    assert.equal(receipts.length, 3)
    assert.notEqual(receipts[0], receipts[2])
  })()
})
test("guard and observer entrypoints validate their private examples without contacting any endpoint", (t) => {
  const { config, root, write, directory } = lab(t)
  for (const name of ["guard", "observer"]) {
    const path = join(root, name)
    writeFileSync(path, readFileSync("config/" + name + ".example.json"), { mode: 0o600 })
    const env = { ["ATTACHE_" + name.toUpperCase() + "_FILE"]: path }
    const cmd = [name === "observer" ? "src/observer.ts" : "tools/guard.ts", "--validate"]
    assert.match(execFileSync(process.execPath, cmd, { env, encoding: "utf8" }), /validated offline/)
    chmodSync(path, 0o644)
    assert.equal(spawnSync(process.execPath, cmd, { env }).status, 1)
  }
  const source = join(root, "local")
  write(source, config)
  const sampled = spawnSync(process.execPath, ["tools/guard.ts", "--sample"], {
    env: { ATTACHE_GUARD_FILE: source },
    encoding: "utf8",
  })
  assert.equal(sampled.status, 2)
  assert.equal(readFileSync(join(directory, "wake-ready"), "utf8"), "unknown\n")
  assert.ok(!sampled.stdout.includes(root))
})
test("an isolated observer process requires its own status identity and reports an unbound pager", async (t) => {
  const { root, write } = lab(t)
  const socket = createServer()
  socket.listen(0, "127.0.0.1")
  await once(socket, "listening")
  const port = (socket.address() as AddressInfo).port
  await new Promise<void>((r) => socket.close(() => r()))
  const roles = [...coreBeats, "status"],
    keys = Object.fromEntries(roles.map((r) => [r, token()]))
  const tokens = Object.fromEntries(roles.map((r) => [r, join(root, r)]))
  const source = join(root, "site")
  for (const r of roles) writeFileSync(tokens[r], keys[r], { mode: 0o600 })
  write(source, { port, tokens })
  assert.throws(() => observerConfig.parse({ tokens, guards: ["wake-ready"] }))
  const processHandle = spawn(process.execPath, ["src/observer.ts"], {
    env: { ATTACHE_OBSERVER_FILE: source, ATTACHE_OBSERVER_HOME: root },
    stdio: ["ignore", "pipe", "pipe"],
  })
  t.after(() => {
    if (processHandle.exitCode === null) processHandle.kill()
  })
  let logs = ""
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Observer failed to start")), 10000)
    timer.unref()
    processHandle.stderr.on("data", (b) => {
      logs += b.toString()
      if (logs.includes("listening")) {
        clearTimeout(timer)
        resolve()
      }
    })
    processHandle.once("exit", () => {
      clearTimeout(timer)
      reject(new Error("Observer exited"))
    })
  })
  const url = "http://127.0.0.1:" + port
  const headers = (role: string) => ({ authorization: "Bearer " + keys[role] })
  assert.equal((await fetch(url + "/health")).status, 200)
  assert.equal((await fetch(url + "/ready", { headers: headers("host") })).status, 403)
  const b = { kind: "host", at: Date.now(), ok: true }
  assert.deepEqual(
    await (
      await fetch(url + "/heartbeat", { method: "POST", headers: headers("host"), body: JSON.stringify(b) })
    ).json(),
    { accepted: true },
  )
  const response = await fetch(url + "/ready", { headers: headers("status") })
  assert.equal(response.status, 503)
  const state = (await response.json()) as { pager: boolean; pending: string[] }
  assert.equal(state.pager, false)
  assert.ok(!state.pending.includes("host"))
  const end = once(processHandle, "exit")
  processHandle.kill("SIGTERM")
  const [code] = await end
  assert.equal(code, 0)
  assert.ok(!Object.values(keys).some((k) => logs.includes(k)))
})
