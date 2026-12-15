import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Store } from "../src/core/store.ts"
import { hour, key, ManualClock, sha } from "../src/core/util.ts"
import { Gate } from "../src/ops/gate.ts"
import { snapshot, restore, snapshotReceipt } from "../src/ops/release.ts"
import { activeApproval, applyPlan, verifyPlan, verifyRecovery } from "../src/ops/handover.ts"
import { requiredEvidence, routes } from "../src/ops/bindings.ts"
import { exampleSite } from "../src/fixture/site.ts"
import { parseSite } from "../src/ops/site.ts"

async function lab(t: TestContext) {
  const clock = new ManualClock(),
    root = mkdtempSync(join(tmpdir(), "attache-transfer-"))
  const volume = join(root, "data"),
    store = new Store(join(volume, "attache.sqlite"), clock)
  t.after(() => {
    store.close()
    rmSync(root, { recursive: true, force: true })
  })
  const site = parseSite(exampleSite()),
    gate = new Gate(store, site)
  store.put(
    "installation",
    "principal",
    key(site.settings.installation, site.settings.profile.principalRef, site.settings.mode),
  )
  const bundle = join(root, "backup")
  await snapshot(store, volume, bundle)
  const manifest = sha(readFileSync(join(bundle, "manifest.json")))
  const path = join(root, "review.json")
  const privateWrite = (p: string, q: unknown) => writeFileSync(p, JSON.stringify(q), { mode: 0o600 })
  mkdirSync(join(root, "evidence"))
  const report = (name: string) => join(root, "evidence", name + ".json")
  const evidence = Object.fromEntries(
    requiredEvidence.map((name) => {
      const data = {
        site: key(site),
        name,
        result: "passed",
        reviewedAt: clock.now(),
        receipt: "local simulation " + name,
      }
      privateWrite(report(name), data)
      return [name, sha(JSON.stringify(data))]
    }),
  )
  const doc = {
    site: key(site),
    version: 1,
    action: "activate",
    snapshot: manifest,
    ownerProof: "local simulation",
    authorizedAt: clock.now(),
    until: clock.now() + hour,
    evidence,
    epochs: Object.fromEntries(routes.map((name) => [name, 1])),
    bindings: Object.fromEntries(
      routes.map((name) => [
        name,
        {
          drained: true,
          receiptsVerified: true,
          destinationVerified: true,
          checkpoint: name,
          wakeCursor: "fixture",
        },
      ]),
    ),
  }
  privateWrite(path, doc)
  return { store, site, gate, doc, path, bundle, manifest, privateWrite, report, root, clock }
}
test("all routes change in one local transaction. Active process, changed evidence and unknown deliveries fence handover and rollback", async (t) => {
  const { store, site, gate, doc, path, bundle, privateWrite, report } = await lab(t)
  const apply = () => applyPlan(store, site, path, bundle, "activate")
  assert.doesNotThrow(() => verifyPlan(store, site, path, bundle))
  assert.throws(() => activeApproval(store, site, path))
  store.put("outbox", "uncertain", {}, { status: "unknown" })
  assert.throws(apply)
  store.remove("outbox", "uncertain")
  privateWrite(path, { ...doc, epochs: { ...doc.epochs, media: 3 } })
  assert.throws(apply)
  assert.equal(store.rows("route-fence").length, 0)
  privateWrite(path, doc)
  const receipt = report(requiredEvidence.at(-1)!)
  const original = readFileSync(receipt)
  privateWrite(receipt, {})
  assert.throws(apply)
  writeFileSync(receipt, original)
  apply()
  assert.throws(apply)
  const approved = activeApproval(store, site, path)
  gate.acquire(approved)
  for (const route of routes) gate.assert(route)
  privateWrite(path, { ...doc, ownerProof: "other" })
  assert.throws(() => activeApproval(store, site, path))
  privateWrite(path, {
    ...doc,
    action: "rollback",
    epochs: Object.fromEntries(routes.map((name) => [name, 2])),
  })
  const rollback = () => applyPlan(store, site, path, bundle, "rollback")
  assert.throws(rollback)
  gate.release()
  assert.throws(rollback)
  const fresh = bundle + "-current"
  await snapshot(store, join(bundle, "..", "data"), fresh)
  privateWrite(path, {
    ...doc,
    action: "rollback",
    epochs: Object.fromEntries(routes.map((name) => [name, 2])),
    snapshot: sha(readFileSync(join(fresh, "manifest.json"))),
  })
  applyPlan(store, site, path, fresh, "rollback")
  assert.throws(() => gate.acquire(approved))
  assert.throws(() => activeApproval(store, site, path))
  for (const name of routes) assert.ok(gate.fences.eligible(name, "hermes", 2))
})
test("reconciliation requires the exact restored snapshot, matching owner installation and receipt evidence", async (t) => {
  const { site, root, clock, path, bundle, manifest, privateWrite } = await lab(t)
  const recovered = join(root, "restore")
  restore(bundle, recovered)
  const db = new Store(join(recovered, "attache.sqlite"), clock)
  t.after(() => db.close())
  const q = {
    version: 1,
    site: key(site),
    ownerProof: "local simulation",
    snapshot: manifest,
    receipts: ["independent readback"],
  }
  const check = () => verifyRecovery(db, site, path, bundle)
  for (const variant of [{ site: "elsewhere" }, { snapshot: sha("another manifest") }, { receipts: [] }]) {
    privateWrite(path, { ...q, ...variant })
    assert.throws(check)
    assert.ok(db.get("recovery", "hold"))
  }
  privateWrite(path, q)
  check()
  assert.equal(db.get("recovery", "hold"), undefined)
  assert.throws(check)
})

test("a long outage permits exactly the same reviewed installation to resume while its transfer is current", async (t) => {
  const { store, site, gate, clock, path, bundle } = await lab(t)
  gate.acquire(applyPlan(store, site, path, bundle, "activate"))
  clock.advance(hour / 2)
  assert.throws(() => gate.assert("home"))
  const permit = activeApproval(store, site, path),
    replacement = new Gate(store, site)
  assert.throws(() => replacement.acquire({ ...permit, until: permit.until + 1 }))
  replacement.acquire(permit)
  for (const route of routes) replacement.assert(route)
  assert.throws(() => gate.assert("home"))
  gate.release()
  replacement.release()
  replacement.fences.freeze("home", "attache", 1)
  clock.advance(hour / 4)
  assert.throws(() => replacement.acquire(permit))
  assert.equal(store.rows("writer-claim").length, 0)
  assert.ok(!replacement.fences.eligible("memory", "attache", 1))
  clock.advance(hour / 4)
  assert.throws(() => activeApproval(store, site, path))
  assert.throws(() => replacement.acquire(permit))
})
test("changed checkpoints, changed media and a mismatched principal all hold a reviewed transfer", async (t) => {
  const { store, site, path, bundle, root } = await lab(t)
  const verify = () => verifyPlan(store, site, path, bundle)
  store.add("projection", "late", { pending: true })
  assert.throws(verify)
  store.remove("projection", "late")
  assert.doesNotThrow(verify)
  mkdirSync(join(root, "data", "files"))
  const extra = join(root, "data", "files", "late")
  writeFileSync(extra, "new")
  assert.throws(verify)
  rmSync(extra)
  assert.doesNotThrow(verify)
  store.put("installation", "principal", key("different principal"))
  assert.throws(verify)
})

test("a backup receipt represents actual complete data and an older, future or incomplete bundle cannot replace it", async (t) => {
  const { store, clock, bundle, root } = await lab(t)
  const file = join(root, "monitor", "snapshot.json")
  const current = () => JSON.parse(readFileSync(file, "utf8"))
  const receipt = snapshotReceipt(bundle, file, clock.now())
  assert.ok(receipt.verified && receipt.bytes > 0)
  assert.deepEqual(receipt, current())
  assert.throws(() => snapshotReceipt(bundle, join(bundle, "any"), clock.now()))
  clock.advance(hour)
  assert.equal(snapshotReceipt(bundle, file, clock.now()).finished, clock.now() - hour)
  const next = join(root, "next")
  await snapshot(store, join(root, "data"), next)
  assert.throws(() => snapshotReceipt(next, file, clock.now() - 1))
  assert.deepEqual(receipt, current())
  const fresh = snapshotReceipt(next, file, clock.now())
  assert.throws(() => snapshotReceipt(bundle, file, clock.now()))
  writeFileSync(join(next, "attache.sqlite"), "broken")
  assert.throws(() => snapshotReceipt(next, file, clock.now()))
  assert.deepEqual(fresh, current())
})
