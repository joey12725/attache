import { constants } from "node:fs"
import { open } from "node:fs/promises"
import { z } from "zod"
import { Fault, requireThat, safeURL } from "../core/util.ts"

export type SecretSource = (ref: string, signal: AbortSignal) => Promise<string>
export type RequestOptions = {
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE"
  body?: unknown
  headers?: Record<string, string>
  signal: AbortSignal
  eligible?: () => boolean
  beforeDispatch?: (signal: AbortSignal) => Promise<void>
  onModel?: (model: string) => void
}
export type Fetcher = ((input: URL, init: RequestInit) => Promise<Response>) & { assertReady?: () => void }
export class Http {
  base: URL
  auth?: (signal: AbortSignal) => Promise<Record<string, string>>
  fetcher: Fetcher
  constructor(base: string, auth?: Http["auth"], fetcher: Fetcher = fetch) {
    requireThat(
      safeURL(base, true) && !/[?#]/.test(base),
      "bad-input",
      "Use a clean HTTPS endpoint or loopback",
    )
    this.base = new URL(base.replace(/\/?$/, "/"))
    this.auth = auth
    this.fetcher = fetcher
  }
  async request(path: string, opts: RequestOptions) {
    const url = new URL(path.replace(/^\//, ""), this.base)
    requireThat(
      url.origin === this.base.origin &&
        url.pathname.startsWith(this.base.pathname) &&
        !url.username &&
        !url.password,
      "auth",
    )
    // A held service cannot spend a credential lookup or run dispatch hooks.
    this.fetcher.assertReady?.()
    const headers = await this.auth?.(opts.signal)
    const form = opts.body instanceof FormData
    const body = form
      ? (opts.body as FormData)
      : opts.body === undefined
        ? undefined
        : JSON.stringify(opts.body)
    if (opts.beforeDispatch) {
      opts.signal.throwIfAborted()
      await opts.beforeDispatch(opts.signal)
    }
    // Do not reserve a write when the route lease already lapsed during login.
    this.fetcher.assertReady?.()
    requireThat(!opts.signal.aborted && opts.eligible?.() !== false, "expired")
    const r = await this.fetcher(url, {
      signal: opts.signal,
      redirect: "error",
      method: opts.method ?? (body ? "POST" : "GET"),
      body,
      headers: {
        accept: "application/json",
        ...(!form && body ? { "content-type": "application/json" } : {}),
        ...opts.headers,
        ...headers,
      },
    })
    if (!r.ok) {
      await r.body?.cancel()
      throw new Fault(
        (
          {
            401: "auth",
            403: "auth",
            404: "missing-capability",
            409: "conflict",
            422: "bad-input",
            400: "bad-input",
            429: "quota",
          } as const
        )[r.status as 401] ?? "unavailable",
      )
    }
    return r
  }
  async json<T>(path: string, opts: RequestOptions, schema: z.ZodType<T>): Promise<T> {
    const r = await this.request(path, opts)
    const result = schema.safeParse(JSON.parse((await readBytes(r, 4_000_000)).toString("utf8")))
    requireThat(result.success, "partial", "Invalid service response")
    return result.data
  }
}
export async function readBytes(r: Response, limit: number) {
  requireThat(Number(r.headers.get("content-length") ?? 0) <= limit && r.body, "partial")
  const reader = r.body.getReader(),
    parts: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      requireThat(size <= limit, "partial")
      parts.push(value)
    }
  } finally {
    await reader.cancel()
  }
  return Buffer.concat(parts)
}
export const bearer = (resolve: SecretSource, name: string) => async (signal: AbortSignal) => ({
  Authorization: "Bearer " + (await resolve(name, signal)),
})
export function fileSecrets(files: Record<string, string>): SecretSource {
  return async (ref, signal) => {
    requireThat(Object.hasOwn(files, ref) && files[ref], "auth")
    signal.throwIfAborted()
    const file = await open(files[ref], constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
    try {
      const stat = await file.stat()
      requireThat(stat.isFile() && stat.size > 0 && stat.size <= 65536 && !(stat.mode & 0o077), "auth")
      const secret = (await file.readFile({ encoding: "utf8", signal })).trim()
      requireThat(secret && !/[\r\n\x00]/.test(secret), "auth")
      return secret
    } finally {
      await file.close()
    }
  }
}
export class Infisical {
  api: Http
  projectId: string
  environment: string
  handles: Record<string, { name: string; path: string }>
  constructor(api: Http, projectId: string, environment: string, handles: Infisical["handles"]) {
    this.api = api
    this.projectId = projectId
    this.environment = environment
    this.handles = handles
  }
  locate(ref: string) {
    const h = this.handles[ref]
    requireThat(
      Object.hasOwn(this.handles, ref) && /^[\w.-]+$/.test(h.name) && !h.path.includes(".."),
      "auth",
    )
    const query = { projectId: this.projectId, environment: this.environment, secretPath: h.path }
    return { name: h.name, path: "api/v4/secrets/" + encodeURIComponent(h.name), query }
  }
  resolve: SecretSource = async (ref, signal) => {
    const h = this.locate(ref)
    const r = await this.api.json(
      h.path + "?" + new URLSearchParams(h.query),
      { signal },
      z.object({ secret: z.object({ secretKey: z.string(), secretValue: z.string().min(1) }) }),
    )
    requireThat(r.secret.secretKey === h.name, "auth")
    return r.secret.secretValue
  }
  async update(ref: string, value: string, signal: AbortSignal, eligible?: () => boolean) {
    const h = this.locate(ref)
    const result = await this.api.request(h.path, {
      method: "PATCH",
      body: { ...h.query, secretValue: value },
      signal,
      eligible,
    })
    await result.body?.cancel()
    requireThat((await this.resolve(ref, signal)) === value, "unknown")
  }
}
