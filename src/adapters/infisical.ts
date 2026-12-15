import { constants } from "node:fs"
import { open } from "node:fs/promises"
import { z } from "zod"
import { Fault, failure, requireThat } from "../core/util.ts"
import { Http, Infisical, type Fetcher, type SecretSource } from "./http.ts"

// Universal-auth machine identity for Infisical. The client secret and the
// access token stay in this closure. Neither is logged, returned to a caller
// or included in an error message.
export type LoginSource = (signal: AbortSignal) => Promise<{ clientId: string; clientSecret: string }>

const loginReply = z.object({
  accessToken: z.string().min(16),
  expiresIn: z.number().int().positive(),
  tokenType: z.string().optional(),
})

// A one-line KEY=value file, mode 0600 or stricter. Quotes are removed.
export async function readEnvFile(file: string, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW).catch(
    () => {
      throw new Fault("auth", "Private settings file is missing")
    },
  )
  try {
    const stat = await handle.stat()
    requireThat(stat.isFile() && stat.size <= 65536 && !(stat.mode & 0o077), "auth", "Use a private file")
    const values: Record<string, string> = {}
    for (const line of (await handle.readFile({ encoding: "utf8" })).split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?([A-Za-z_][\w]*)\s*=\s*(.*?)\s*$/.exec(line)
      if (m && !line.trimStart().startsWith("#")) values[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2")
    }
    return values
  } finally {
    await handle.close()
  }
}
export function envLogin(file: string): LoginSource {
  return async (signal) => {
    const env = await readEnvFile(file, signal)
    const clientId = env.INFISICAL_CLIENT_ID,
      clientSecret = env.INFISICAL_CLIENT_SECRET
    requireThat(clientId && clientSecret, "auth", "The login file lacks a client identity")
    return { clientId, clientSecret }
  }
}

// Explain a refused connection without echoing the request or credentials.
export function reachable(fetcher: Fetcher, origin: string): Fetcher {
  const wrapped: Fetcher = async (input, init) => {
    try {
      return await fetcher(input, init)
    } catch (err) {
      if (init.signal?.aborted) throw err
      throw new Fault(
        "unavailable",
        "Infisical is unreachable at " +
          origin +
          ". Start the SSH port forward to the vault (see docs/lab.md) and try again.",
      )
    }
  }
  if (fetcher.assertReady) wrapped.assertReady = () => fetcher.assertReady!()
  return wrapped
}

// Logs in on first use, reuses the token until shortly before expiry and
// shares one login among concurrent callers. A rejected token is dropped so
// the next request logs in again.
export class VaultSession {
  base: string
  login: LoginSource
  fetcher: Fetcher
  now: () => number
  logins = 0
  private token?: { value: string; until: number }
  private pending?: Promise<string>
  constructor(base: string, login: LoginSource, fetcher: Fetcher = fetch, now: () => number = Date.now) {
    this.base = base
    this.login = login
    this.fetcher = fetcher
    this.now = now
  }
  invalidate() {
    this.token = undefined
  }
  async access(signal: AbortSignal) {
    if (this.token && this.now() < this.token.until) return this.token.value
    this.pending ??= this.exchange(signal).finally(() => {
      this.pending = undefined
    })
    return this.pending
  }
  private async exchange(signal: AbortSignal) {
    const credentials = await this.login(signal)
    const api = new Http(this.base, undefined, this.fetcher)
    this.logins++
    const reply = await api
      .json("api/v1/auth/universal-auth/login", { signal, method: "POST", body: credentials }, loginReply)
      .catch((err: unknown) => {
        if (err instanceof Fault && err.code === "unavailable" && /unreachable/.test(err.message)) throw err
        throw new Fault(failure(err) === "auth" ? "auth" : failure(err), "Infisical login failed")
      })
    const lifetime = reply.expiresIn * 1000
    // Renew at 90% of the lifetime, and at least a minute early when possible.
    const margin = Math.min(60_000, lifetime / 10)
    this.token = { value: reply.accessToken, until: this.now() + lifetime - margin }
    return reply.accessToken
  }
  headers = async (signal: AbortSignal) => ({ Authorization: "Bearer " + (await this.access(signal)) })
}

export type VaultHandles = Record<string, { name: string; path?: string }>
// Resolves a named handle from its own folder, or from each search folder in
// order. A missing entry moves to the next folder. A permission or service
// failure stops the search so a lower-priority copy cannot shadow it.
export class SearchingVault extends Infisical {
  paths: string[]
  session?: VaultSession
  constructor(
    api: Http,
    projectId: string,
    environment: string,
    handles: VaultHandles,
    paths: string[],
    session?: VaultSession,
  ) {
    for (const p of paths)
      requireThat(/^\/[\w./-]*$/.test(p) && !p.includes(".."), "bad-input", "Invalid folder")
    super(
      api,
      projectId,
      environment,
      Object.fromEntries(Object.entries(handles).map(([k, h]) => [k, { name: h.name, path: h.path ?? "" }])),
    )
    this.paths = paths
    this.session = session
  }
  folders(ref: string) {
    const h = this.handles[ref]
    requireThat(Object.hasOwn(this.handles, ref), "auth")
    return h.path ? [h.path] : this.paths
  }
  private async attempt(ref: string, path: string, signal: AbortSignal) {
    const h = this.locate(ref)
    const query = new URLSearchParams({ ...h.query, secretPath: path })
    const r = await this.api.json(
      h.path + "?" + query,
      { signal },
      z.object({ secret: z.object({ secretKey: z.string(), secretValue: z.string().min(1) }) }),
    )
    requireThat(r.secret.secretKey === h.name, "auth")
    return r.secret.secretValue
  }
  // Returns the folder that holds the entry, without revealing its value.
  async where(ref: string, signal: AbortSignal) {
    for (const path of this.folders(ref)) {
      try {
        await this.withRetry((s) => this.attempt(ref, path, s), signal)
        return path
      } catch (err) {
        if (failure(err) !== "missing-capability") throw err
      }
    }
    return undefined
  }
  resolve: SecretSource = async (ref, signal) => {
    for (const path of this.folders(ref)) {
      try {
        return await this.withRetry((s) => this.attempt(ref, path, s), signal)
      } catch (err) {
        if (failure(err) !== "missing-capability") throw err
      }
    }
    throw new Fault("missing-capability", "No vault entry for " + ref)
  }
  // Writes go only to the folder that already holds the entry.
  async update(ref: string, value: string, signal: AbortSignal, eligible?: () => boolean) {
    const folder = await this.where(ref, signal)
    requireThat(folder, "missing-capability")
    const h = this.locate(ref)
    const result = await this.withRetry(
      (s) =>
        this.api.request(h.path, {
          method: "PATCH",
          body: { ...h.query, secretPath: folder, secretValue: value },
          signal: s,
          eligible,
        }),
      signal,
    )
    await result.body?.cancel()
    requireThat((await this.resolve(ref, signal)) === value, "unknown")
  }
  private async withRetry<T>(fn: (s: AbortSignal) => Promise<T>, signal: AbortSignal) {
    try {
      return await fn(signal)
    } catch (err) {
      // An expired or revoked token gets exactly one fresh login.
      if (!this.session || failure(err) !== "auth" || (err instanceof Fault && err.message !== "auth"))
        throw err
      this.session.invalidate()
      return fn(signal)
    }
  }
}

export function openVault(options: {
  base: string
  login: LoginSource
  projectId: string
  environment: string
  handles: VaultHandles
  paths: string[]
  fetcher?: Fetcher
  now?: () => number
}) {
  const fetcher = reachable(options.fetcher ?? fetch, new URL(options.base).origin)
  const session = new VaultSession(options.base, options.login, fetcher, options.now)
  const api = new Http(options.base, session.headers, fetcher)
  return new SearchingVault(
    api,
    options.projectId,
    options.environment,
    options.handles,
    options.paths,
    session,
  )
}
