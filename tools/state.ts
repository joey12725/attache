import { resolve, join } from "node:path"
import { existsSync } from "node:fs"
import { Store } from "../src/core/store.ts"
import { inspectBundle, snapshot, restore, unsettled, snapshotReceipt } from "../src/ops/release.ts"
import { requireThat } from "../src/core/util.ts"

process.umask(0o077)
const [op, src, to] = process.argv.slice(2)
requireThat(src && existsSync(src), "bad-input", "Specify an existing volume or bundle")
const root = resolve(src)
if (op === "receipt") {
  requireThat(to, "bad-input", "Specify a new proof path or a previous receipt")
  const receipt = snapshotReceipt(root, to)
  console.log("Checked every artifact and recorded verified bundle age and size.", receipt.bytes, "bytes.")
} else if (op === "inspect" || op === "restore") {
  requireThat(op !== "restore" || to)
  const manifest = op === "restore" ? restore(root, resolve(to)) : inspectBundle(root)
  console.log("Verified", manifest.files.length, "files and", manifest.rows, "operational records.")
  if (op === "restore") console.log("New volume fenced for receipt reconciliation.")
} else {
  const path = join(root, "attache.sqlite")
  requireThat(existsSync(path) && ["status", "backup"].includes(op))
  const store = new Store(path)
  try {
    if (op === "backup") {
      requireThat(to)
      const m = await snapshot(store, root, resolve(to))
      console.log("Verified backup with", m.files.length, "files.")
    } else {
      const pending = unsettled(store)
      console.log(
        JSON.stringify({
          hold: !!store.get("recovery", "hold"),
          unknownEffects: pending.effects.length,
          unknownDeliveries: pending.deliveries.length,
          pendingMemory: store.rows("memory-pending").length,
          pendingPlane: store.rows("plane-sync", { status: "pending" }).length,
          openIncidents: store.rows("incident", { status: "open" }).length,
        }),
      )
    }
  } finally {
    store.close()
  }
}
