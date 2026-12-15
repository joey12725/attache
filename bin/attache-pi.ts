import { homedir } from "node:os"
import { join } from "node:path"
import { bearer, fileSecrets, Http } from "../src/adapters/http.ts"
import { Pi, RemoteJobs } from "../src/surfaces/pi.ts"
import { loadSettings } from "../src/core/settings.ts"

const arg = (name: string) => {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : undefined
}
const emit = (x: unknown) => process.stdout.write(JSON.stringify(x) + "\n")
const url = process.env.ATTACHE_URL,
  file = process.env.ATTACHE_DEVICE_FILE
if (!url || !file || arg("--mode") !== "rpc") {
  process.stderr.write("Use attache-pi --mode rpc with ATTACHE_URL and ATTACHE_DEVICE_FILE.\n")
  process.exit(2)
}
try {
  const api = new Http(url, bearer(fileSecrets({ device: file }), "device"))
  const pi = new Pi(new RemoteJobs(api), emit, {
    directory: process.env.ATTACHE_SESSIONS ?? join(homedir(), ".local", "state", "attache-pi"),
    session: arg("--session"),
    models: loadSettings().models,
  })
  let buffer = ""
  process.stdin.setEncoding("utf8")
  for await (const block of process.stdin) {
    buffer += block
    if (buffer.length > 52_000_000) throw new Error("Frame too large")
    let end
    while ((end = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, end)
      buffer = buffer.slice(end + 1)
      let data: unknown
      try {
        data = JSON.parse(line)
      } catch {
        data = null
      }
      void pi.handle(data).catch(() => process.stderr.write("RPC delivery failed.\n"))
    }
  }
} catch {
  process.stderr.write("RPC initialization or transport failed.\n")
  process.exitCode = 1
}
