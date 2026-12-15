import { statSync } from "node:fs"
import { join, resolve } from "node:path"
import { setTimeout as pause } from "node:timers/promises"
import { chromium } from "playwright-core"
import { z } from "zod"
import { bearer, fileSecrets, Http } from "../src/adapters/http.ts"
import { delivery } from "../src/surfaces/display.ts"
import { showCard } from "../src/surfaces/receiver.ts"
import { failure, requireThat } from "../src/core/util.ts"

process.umask(0o077)
async function run() {
  const id = process.env.ATTACHE_DISPLAY_CLIENT ?? "desktop"
  const api = process.env.ATTACHE_URL ?? "http://127.0.0.1:7437"
  const file = resolve(
    process.env.ATTACHE_DISPLAY_FILE ?? join(process.env.ATTACHE_HOME ?? ".state/local", "display"),
  )
  const stat = statSync(file)
  requireThat(
    stat.isFile() && !(stat.mode & 0o077) && stat.size >= 16 && /^[A-Za-z][\w.-]{0,98}$/.test(id),
    "auth",
  )
  const client = new Http(api, bearer(fileSecrets({ display: file }), "display"))
  const request = <T>(name: string, data: unknown, shape: z.ZodType<T>) =>
    client.json(
      "v1/device/" + name,
      { headers: { "x-attache-client": id }, body: data, signal: AbortSignal.timeout(2100) },
      shape,
    )
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH ?? "/usr/bin/chromium",
    headless: false,
  })
  const context = await browser.newContext({
    viewport: { width: 670, height: 510 },
    acceptDownloads: false,
    javaScriptEnabled: false,
    serviceWorkers: "block",
  })
  const done = new AbortController()
  for (const s of ["SIGTERM", "SIGINT"] as const) process.once(s, () => done.abort())
  browser.on("disconnected", () => done.abort())
  let offline = false
  process.stderr.write("Waiting for private handoffs. Press Ctrl-C to stop.\n")
  try {
    while (!done.signal.aborted) {
      try {
        const { item } = await request("next", {}, z.object({ item: delivery.nullable() }).strict())
        if (offline) {
          process.stderr.write("Display reconnected.\n")
          offline = false
        }
        if (item && item.expires > Date.now() && !done.signal.aborted) {
          const page = await context.newPage()
          try {
            const proof = await showCard(page, item)
            const confirm = () =>
              request("rendered", proof, z.object({ confirmed: z.literal(true) }).strict())
            await confirm().catch(() => confirm())
          } catch (e) {
            await page.close().catch(() => {})
            process.stderr.write("Could not verify a handoff (" + failure(e) + ").\n")
          }
        }
      } catch (error) {
        if (failure(error) === "auth") throw error
        if (!offline) process.stderr.write("Display disconnected. Retrying.\n")
        offline = true
      }
      await pause(offline ? 3000 : 450, undefined, { signal: done.signal }).catch(() => {})
    }
  } finally {
    await browser.close()
  }
}
run().catch((error) => {
  process.stderr.write("Could not start the private display (" + failure(error) + ").\n")
  process.exitCode = 1
})
