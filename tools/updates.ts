import { createPublicKey } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { parseSite, readPrivate } from "../src/ops/site.ts"
import { canonical, failure, key, requireThat, sha } from "../src/core/util.ts"
import { prepareUpdate, updateBytes, verifyUpdate } from "../src/ops/updates.ts"

process.umask(0o077)
function write(file: string, content: Buffer | string) {
  requireThat(file)
  writeFileSync(resolve(file), content, { flag: "wx", mode: 0o600, flush: true })
}
function main() {
  const [command, input, second, output] = process.argv.slice(2)
  requireThat(input)
  if (command === "public") {
    const pem = readFileSync(resolve(input), "utf8")
    requireThat(
      /^-----BEGIN PUBLIC KEY-----[\r\na-zA-Z0-9/+ =]+-----END PUBLIC KEY-----\s*$/.test(pem),
      "auth",
    )
    const jwk = createPublicKey(pem).export({ format: "jwk" })
    requireThat(jwk.crv === "Ed25519" && jwk.x, "bad-input")
    console.log(Buffer.from(jwk.x, "base64url").toString("hex"))
    return
  }
  const path = process.env.ATTACHE_SITE_FILE
  requireThat(path)
  const site = parseSite(readPrivate(resolve(path)))
  requireThat(site.updates, "missing-capability")
  const data = readPrivate(resolve(input))
  if (command === "prepare") {
    const prepared = prepareUpdate(site, data)
    const bytes = updateBytes(prepared)
    write(second, bytes)
    console.log(JSON.stringify({ site: key(site), sequence: prepared.sequence, digest: sha(bytes) }))
    return
  }
  requireThat(command === "seal" || command === "inspect")
  const doc =
    command === "inspect" ? data : { payload: data, signature: readFileSync(resolve(second)).toString("hex") }
  const result = verifyUpdate(doc, site.updates, key(site), !!site.hoursLens)
  if (command === "seal") write(output, canonical(result.signed) + "\n")
  const { sequence, hours, guides } = result.signed.payload
  console.log(
    JSON.stringify({ site: key(site), sequence, digest: result.digest, hours, topics: Object.keys(guides) }),
  )
}
try {
  main()
} catch (e) {
  console.error("Cannot prepare or verify the update (" + failure(e, "bad-input") + ").")
  process.exitCode = 1
}
