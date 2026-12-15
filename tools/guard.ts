import { resolve } from "node:path"
import { readPrivate } from "../src/core/files.ts"
import { failure, requireThat } from "../src/core/util.ts"
import { guardConfig, sampleGuards } from "../src/ops/guard.ts"
process.umask(0o077)
try {
  const source = process.env.ATTACHE_GUARD_FILE,
    arg = process.argv[2]
  requireThat(source && ["--sample", "--validate"].includes(arg) && process.argv.length === 3, "bad-input")
  const config = guardConfig.parse(readPrivate(resolve(source)))
  if (arg === "--validate") {
    console.log("Guard configuration validated offline. No source files read or markers changed.")
  } else {
    const result = sampleGuards(config)
    console.log(JSON.stringify(result))
    if (Object.values(result).includes("unknown")) process.exitCode = 2
  }
} catch (error) {
  console.error("Guard configuration or output unavailable (" + failure(error, "bad-input") + ").")
  process.exitCode = 1
}
