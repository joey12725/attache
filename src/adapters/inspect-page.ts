import { spawn } from "node:child_process"
import { existsSync, realpathSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { z } from "zod"
import { Fault, bounded, requireThat, safeURL, sensitive, sha } from "../core/util.ts"

const tree = resolve(fileURLToPath(new URL("../../", import.meta.url)))
const script = "src/adapters/review-page.mjs"
const shot = z
  .string()
  .min(80)
  .max(2_500_000)
  .regex(/^\/9j\/[a-zA-Z0-9+/]+=*$/)
const view = z
  .object({
    width: z.int(),
    height: z.int().min(600).max(1200),
    buttons: z.int().min(0).max(6),
    links: z.int().min(1).max(400),
    downloads: z.int().min(0).max(24),
    before: shot.optional(),
    after: shot.optional(),
  })
  .strict()
const receipt = z.union([
  z
    .object({
      status: z.enum([
        "overflow",
        "semantics",
        "media",
        "target",
        "work",
        "link",
        "action",
        "script",
        "private",
        "unsupported",
        "unavailable",
      ]),
    })
    .strict(),
  z
    .object({
      status: z.literal("checked"),
      digest: z.string().regex(/^[a-f0-9]{64}$/),
      views: z.array(view).length(4),
    })
    .strict(),
])
export type Inspection = z.output<typeof receipt>
export type PageInput = {
  html: string
  url: string
  plane: string
  zone: string
  headers: Record<string, string>
}
export type RenderPage = (input: PageInput, signal: AbortSignal) => Promise<Inspection>
export function isolation() {
  const files = [
    "node_modules/playwright-core",
    "node_modules/@js-temporal/polyfill",
    "node_modules/jsbi",
    script,
    "src/core/util.ts",
  ].flatMap((file) => {
    const src = join(tree, file)
    requireThat(realpathSync(src) === src, "auth")
    return ["--ro-bind", src, "/work/" + file]
  })
  const library = realpathSync("/lib").slice(1),
    library64 = realpathSync("/lib64").slice(1)
  requireThat(library.startsWith("usr/") && library64.startsWith("usr/"), "missing-capability")
  return [
    "--die-with-parent",
    "--unshare-all",
    "--new-session",
    "--cap-drop",
    "ALL",
    "--ro-bind",
    "/usr",
    "/usr",
    "--ro-bind",
    "/etc/fonts",
    "/etc/fonts",
    "--symlink",
    library,
    "/lib",
    "--symlink",
    library64,
    "/lib64",
    "--symlink",
    "usr/bin",
    "/bin",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--size",
    "268435456",
    "--tmpfs",
    "/tmp",
    "--dir",
    "/work",
    "--chdir",
    "/work",
    "--ro-bind",
    realpathSync(process.execPath),
    "/node",
    ...files,
    "--clearenv",
    "--setenv",
    "HOME",
    "/tmp",
    "--setenv",
    "PATH",
    "/usr/bin",
    "--setenv",
    "LANG",
    "C.UTF-8",
    "--setenv",
    "ATTACHE_REVIEW",
    "isolated",
    "--",
    "/node",
    script,
  ]
}
export const renderPage: RenderPage = async (input, signal) => {
  signal.throwIfAborted()
  requireThat(
    process.platform === "linux" && process.getuid?.() !== 0 && existsSync("/usr/bin/bwrap"),
    "missing-capability",
  )
  const browser = ["/usr/lib/chromium/chromium", "/usr/bin/chromium"].find((p) => existsSync(p))
  requireThat(browser, "missing-capability")
  requireThat(
    safeURL(input.url) &&
      safeURL(input.plane) &&
      !sensitive(input.html) &&
      Buffer.byteLength(input.html) <= 2_000_000,
    "auth",
  )
  const args = isolation()
  const bytes = Buffer.from(JSON.stringify({ ...input, browser }))
  return bounded(
    15_000,
    async (sig) =>
      new Promise<Inspection>((resolve, reject) => {
        const child = spawn("/usr/bin/bwrap", args, {
          stdio: ["pipe", "pipe", "ignore"],
          env: {},
          signal: sig,
          killSignal: "SIGKILL",
        })
        const chunks: Buffer[] = []
        let size = 0
        const fail = () => {
          child.kill("SIGKILL")
          reject(new Fault("unavailable"))
        }
        child.on("error", fail)
        child.stdin.on("error", fail)
        child.stdout.on("error", fail)
        child.stdout.on("data", (chunk: Buffer) => {
          size += chunk.length
          if (size > 10_000_000) return fail()
          chunks.push(chunk)
        })
        child.on("close", (code) => {
          if (code !== 0 || sig.aborted) return fail()
          try {
            const result = receipt.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")))
            if (result.status === "checked") {
              requireThat(result.digest === sha(input.html), "partial")
              for (const [index, w] of [390, 1440, 320, 820].entries()) {
                const v = result.views[index]
                requireThat(
                  v.width === w && !!v.before === index < 2 && !!v.after === (index < 2 && v.buttons > 0),
                  "partial",
                )
              }
            }
            resolve(result)
          } catch {
            fail()
          }
        })
        child.stdin.end(bytes)
      }),
    signal,
  )
}
