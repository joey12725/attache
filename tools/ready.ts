// Container readiness must match the configured port, installation mode
// and live admission status. Never follow a redirect or log the body.
import { resolve } from "node:path"
import { readPrivate } from "../src/core/files.ts"
import { requireThat } from "../src/core/util.ts"

try {
  const file = process.env.ATTACHE_SITE_FILE
  const mode = file ? "live" : "fixture"
  const port = file
    ? ((readPrivate(resolve(file)) as { port?: number }).port ?? 7437)
    : Number(process.env.ATTACHE_PORT ?? 7437)
  requireThat(Number.isInteger(port) && port >= 1024 && port <= 65535)
  const response = await fetch("http://127.0.0.1:" + port + "/ready", {
    redirect: "error",
    signal: AbortSignal.timeout(2000),
  })
  requireThat(response.status === 200 && response.headers.get("content-type")?.startsWith("application/json"))
  const result = (await response.json()) as { ok: boolean; mode: string; accepting: boolean; gaps: string[] }
  requireThat(
    result.ok === true &&
      result.accepting === true &&
      result.mode === mode &&
      Array.isArray(result.gaps) &&
      result.gaps.length === 0,
  )
} catch {
  process.exitCode = 1
}
