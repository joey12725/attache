import { existsSync, lstatSync, mkdirSync } from "node:fs"
import { resolve, join } from "node:path"
import { Store } from "../src/core/store.ts"
import { failure, key, requireThat } from "../src/core/util.ts"
import { parseSite, readPrivate } from "../src/ops/site.ts"
import { requiredEvidence, routes } from "../src/ops/bindings.ts"
import { applyPlan, verifyPlan, verifyRecovery } from "../src/ops/handover.ts"
import { Fences, unsettled } from "../src/ops/release.ts"

process.umask(0o077)
async function main() {
  const op = process.argv[2] ?? "status"
  requireThat(["initialize", "status", "verify", "activate", "rollback", "reconcile"].includes(op))
  const path = process.env.ATTACHE_SITE_FILE,
    home = process.env.ATTACHE_HOME
  requireThat(path && home)
  const site = parseSite(readPrivate(resolve(path))),
    root = resolve(home),
    db = join(root, "attache.sqlite")
  if (op === "initialize") {
    requireThat(!existsSync(db), "conflict")
    mkdirSync(root, { recursive: true, mode: 0o700 })
  } else requireThat(existsSync(db), "missing-capability")
  requireThat(lstatSync(root).isDirectory() && !(lstatSync(root).mode & 0o077), "auth")
  const store = new Store(db)
  try {
    const sid = key(site.settings.installation, site.settings.profile.principalRef, site.settings.mode)
    if (op === "initialize") store.add("installation", "principal", sid)
    requireThat(store.get("installation", "principal") === sid, "auth")
    if (op === "initialize" || op === "status") {
      const pending = unsettled(store),
        fences = new Fences(store)
      console.log(
        JSON.stringify(
          {
            site: key(site),
            requiredEvidence,
            routes: Object.fromEntries(
              routes.map((r) => {
                const { epoch, status, writer } = fences.get(r)
                return [r, { epoch, status, writer }]
              }),
            ),
            unknown: pending.effects.length + pending.deliveries.length,
            recovery: !!store.get("recovery", "hold"),
          },
          null,
          2,
        ),
      )
      return
    }
    const file = process.env.ATTACHE_RELEASE_FILE,
      backup = process.env.ATTACHE_SNAPSHOT
    requireThat(file && backup, "missing-capability")
    if (op === "reconcile") verifyRecovery(store, site, resolve(file), resolve(backup))
    else if (op === "verify") verifyPlan(store, site, resolve(file), resolve(backup))
    else {
      requireThat(op === "activate" || op === "rollback")
      applyPlan(store, site, resolve(file), resolve(backup), op)
    }
    console.log("Local " + op + " check complete. No service started or external writer modified.")
  } finally {
    store.close()
  }
}
main().catch((e) => {
  console.error(
    "Handover held (" +
      failure(e, "bad-input") +
      "). Verify the private plan, snapshot, identities, receipts and writer state.",
  )
  process.exitCode = 1
})
