import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { extendedSite, exampleBindings } from "../src/fixture/extended-site.ts"
import { parseSite, readPrivate } from "../src/ops/site.ts"
import { readBindings } from "../src/ops/bindings.ts"
import { key, requireThat } from "../src/core/util.ts"

process.umask(0o077)
const capture = process.argv.includes("--capture")
  ? readBindings(resolve(process.env.ATTACHE_CAPTURE ?? ".state/bindings.json"))
  : undefined
const minimal = exampleBindings(capture)
const full = process.argv.includes("--full")
requireThat(
  process.argv.slice(2).every((p) => p === "--capture" || p === "--full"),
  "bad-input",
)
const site = full ? extendedSite(minimal) : minimal
const target = resolve(
  process.env.ATTACHE_EXAMPLE_FILE ??
    ".state/examples/" + (capture ? "local" : "site") + (full ? "-full" : "") + ".json",
)
const contents = JSON.stringify(site, null, 2) + "\n"
mkdirSync(dirname(target), { mode: 0o700, recursive: true })
if (existsSync(target)) {
  requireThat(
    readFileSync(target, "utf8") === contents,
    "conflict",
    "Existing file differs. Choose a new ATTACHE_EXAMPLE_FILE.",
  )
} else writeFileSync(target, contents, { flag: "wx", mode: 0o600 })
requireThat(key(parseSite(readPrivate(target))) === key(site))
console.log("Validated unbound example at", target)
console.log("No credentials resolved. All endpoint and device placeholders require independent verification.")
