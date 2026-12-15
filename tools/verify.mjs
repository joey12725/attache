import { existsSync, readFileSync, readdirSync } from "node:fs"
import { dirname, resolve } from "node:path"
import assert from "node:assert/strict"

const read = (path) => readFileSync(path, "utf8")
const docs = [".", "docs"].flatMap((dir) =>
  readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .map((f) => resolve(dir, f)),
)
for (const file of docs) {
  for (const [, path] of read(file).matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
    if (!/^https?:/.test(path)) assert.ok(existsSync(resolve(dirname(file), path)), "Missing link " + path)
  }
}
const pkg = JSON.parse(read("package.json"))
for (const cmd of Object.values(pkg.scripts)) {
  for (const [, path] of cmd.matchAll(/(?:node|bash) ((?:src|tools|bench)\/[\w./-]+)/g))
    assert.ok(existsSync(path), "Missing script " + path)
}
for (const file of readdirSync("config/assistant").filter((f) => f.endsWith(".json")))
  JSON.parse(read("config/assistant/" + file))
console.log("Documentation links, script entry points and sample JSON checked.")
