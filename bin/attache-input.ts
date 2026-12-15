import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join } from "node:path"
import { z } from "zod"
import { bearer, fileSecrets, Http } from "../src/adapters/http.ts"
import { failure, requireThat } from "../src/core/util.ts"
import { inputScope, readInput } from "../src/work/inputs.ts"

process.umask(0o077)
async function main() {
  const [, , request, version, worker, ref] = process.argv
  const scope = inputScope.parse({ request, revision: Number(version), worker, ref })
  const id = process.env.ATTACHE_WORKER_CLIENT,
    file = process.env.ATTACHE_WORKER_FILE,
    origin = process.env.ATTACHE_URL
  requireThat(origin && id && /^[A-Za-z][\w.-]{0,98}$/.test(id) && file && isAbsolute(file), "auth")
  const stat = lstatSync(file)
  requireThat(stat.isFile() && !(stat.mode & 0o077) && stat.size >= 16, "auth")
  const api = new Http(origin, bearer(fileSecrets({ worker: file }), "worker"))
  const input = await readInput(scope, (body) =>
    api.json(
      "v1/worker/input",
      { headers: { "x-attache-client": id }, body, signal: AbortSignal.timeout(6000) },
      z.unknown(),
    ),
  )
  const dir = mkdtempSync(join(tmpdir(), "attache-input-"))
  try {
    const path = join(dir, "source." + input.type)
    writeFileSync(path, input.content, { flag: "wx", mode: 0o600 })
    requireThat(readFileSync(path).equals(input.content), "partial")
    await input.confirm()
    process.stdout.write(path + "\n")
  } catch (err) {
    rmSync(dir, { recursive: true, force: true })
    throw err
  }
}
try {
  await main()
} catch (e) {
  console.error("Could not retrieve this private worker input (" + failure(e) + ").")
  process.exitCode = 1
}
