import { createHash, randomBytes } from "node:crypto"
import type { IncomingMessage, ServerResponse } from "node:http"
import { z } from "zod"
import { readBytes, type Fetcher } from "../adapters/http.ts"
import { pocket } from "./pocket.ts"
import { bounded, matches, minute, requireThat, sha, token } from "../core/util.ts"
import type { ReportLinks, Access } from "./links.ts"
import { assistantName } from "../core/names.ts"

const discord = "https://discord.com",
  callback = "/m/auth/discord",
  unavailable = "/m/auth/unavailable",
  signout = "/m/sign-out"
const stateCookie = "__Host-attache-login",
  readCookie = "__Host-attache-edition"
const challengeAge = 5 * minute,
  readAge = 30 * minute
type Challenge = {
  claimed?: boolean
  expires: number
  browser: string
  report: string
  n: number
  pathHash: string
}
type Reading = { expires: number; report: string; revision: number }
export type IdentityBinding = {
  application: string
  owner: string
  fetcher?: Fetcher
  assertReady?: () => void
}
const digest = (value: string) => createHash("sha256").update(value).digest("base64url")
function cookie(req: IncomingMessage, name: string) {
  const values = req.headers.cookie?.split(/;\s*/).filter((s) => s.startsWith(name + "=")) ?? []
  if (values.length !== 1) return
  const value = values[0].slice(name.length + 1)
  return /^[A-Za-z0-9_-]{32,64}$/.test(value) ? value : undefined
}
function setCookie(name: string, value: string, age: number) {
  return (
    name + "=" + value + "; Path=/; Max-Age=" + Math.floor(age / 1000) + "; Secure; HttpOnly; SameSite=Lax"
  )
}
function redirect(res: ServerResponse, to: string, cookies: string[]) {
  res.writeHead(303, { location: to, "set-cookie": cookies })
  res.end()
}
function note(res: ServerResponse, status: number, title: string, detail: string, login = false) {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8" })
  res.end(pocket({ title, detail, login }))
}

// These short-lived sessions belong to this process only. Losing them on
// restart is intentional. Neither a Discord credential nor a browser cookie
// is an API client credential, a grant, or an input to an agent.
export class MorningPhone {
  links: ReportLinks
  binding: IdentityBinding
  pending = new Map<string, Challenge>()
  sessions = new Map<string, Reading>()
  constructor(links: ReportLinks, binding: IdentityBinding) {
    this.links = links
    this.binding = binding
    requireThat(
      links.base.startsWith("https://") &&
        /^\d{1,21}$/.test(binding.application) &&
        /^\d{1,21}$/.test(binding.owner),
      "auth",
    )
  }
  now() {
    return this.links.store.clock.now()
  }
  private async identify(code: string, verifier: string, signal: AbortSignal) {
    const request = this.binding.fetcher ?? fetch
    const body = new URLSearchParams({
      client_id: this.binding.application,
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: this.links.base + callback,
    })
    const response = await request(new URL("/api/oauth2/token", discord), {
      method: "POST",
      body,
      signal,
      redirect: "error",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    })
    if (!response.ok) {
      await response.body?.cancel()
      return false
    }
    const auth = z
      .object({
        access_token: z.string().regex(/^[^\s]{12,4096}$/),
        token_type: z.string().regex(/^Bearer$/i),
        scope: z.literal("identify"),
        expires_in: z.int().positive(),
      })
      .parse(JSON.parse((await readBytes(response, 32_768)).toString()))
    signal.throwIfAborted()
    const user = await request(new URL("/api/v10/users/@me", discord), {
      method: "GET",
      signal,
      redirect: "error",
      headers: { Authorization: "Bearer " + auth.access_token, accept: "application/json" },
    })
    if (!user.ok) {
      await user.body?.cancel()
      return false
    }
    return z
      .object({
        id: z.literal(this.binding.owner),
        bot: z.literal(false).optional(),
        system: z.literal(false).optional(),
      })
      .safeParse(JSON.parse((await readBytes(user, 32_768)).toString())).success
  }
  private clearChallenge(req: IncomingMessage) {
    const prior = cookie(req, stateCookie)
    if (prior) for (const [id, p] of this.pending) if (matches(p.browser, sha(prior))) this.pending.delete(id)
  }
  private begin(req: IncomingMessage, res: ServerResponse, path: string) {
    const item = this.links.access(path, true)
    requireThat(item, "auth")
    this.clearChallenge(req)
    requireThat(this.pending.size < 64, "auth")
    const verifier = randomBytes(32).toString("base64url"),
      state = token()
    this.pending.set(sha(state), {
      expires: this.now() + challengeAge,
      browser: sha(verifier),
      report: item.id,
      n: item.item.n,
      pathHash: sha(path),
    })
    const params = new URLSearchParams({
      client_id: this.binding.application,
      response_type: "code",
      scope: "identify",
      state,
      redirect_uri: this.links.base + callback,
      code_challenge: digest(verifier),
      code_challenge_method: "S256",
    })
    redirect(res, discord + "/oauth2/authorize?" + params, [setCookie(stateCookie, verifier, challengeAge)])
  }
  private async complete(req: IncomingMessage, res: ServerResponse, url: URL) {
    const q = url.searchParams,
      state = q.get("state"),
      code = q.get("code"),
      verifier = cookie(req, stateCookie)
    requireThat(verifier && state && /^[\w-]{32}$/.test(state) && q.getAll("state").length === 1, "auth")
    const id = sha(state),
      pending = this.pending.get(id)
    requireThat(
      pending && !pending.claimed && pending.expires > this.now() && matches(pending.browser, sha(verifier)),
      "auth",
    )
    pending.claimed = true
    try {
      requireThat(
        !q.has("error") &&
          code &&
          /^[\w.~+-]{1,1024}$/.test(code) &&
          q.getAll("code").length === 1 &&
          q.get("iss") === discord &&
          q.getAll("iss").length === 1,
        "auth",
      )
      const current = () => {
        const item = this.links.item(pending.report, pending.n)
        requireThat(
          this.pending.get(id) === pending &&
            item &&
            matches(sha(new URL(item.path).pathname), pending.pathHash) &&
            pending.expires > this.now(),
          "expired",
        )
        return item
      }
      current()
      requireThat(await bounded(8000, (s) => this.identify(code, verifier, s)), "auth")
      this.binding.assertReady?.()
      const item = current(),
        session = token()
      this.clearSession(req)
      requireThat(this.sessions.size < 32, "auth")
      this.sessions.set(sha(session), {
        expires: this.now() + readAge,
        report: pending.report,
        revision: item.report.revision,
      })
      redirect(res, item.path, [setCookie(stateCookie, "", 0), setCookie(readCookie, session, readAge)])
    } finally {
      this.pending.delete(id)
    }
  }
  private clearSession(req: IncomingMessage) {
    const session = cookie(req, readCookie)
    if (session) this.sessions.delete(sha(session))
  }
  owns(req: IncomingMessage, access: Access) {
    if (req.headers.host !== new URL(this.links.base).host) return false
    const value = cookie(req, readCookie),
      session = value && this.sessions.get(sha(value))
    return !!(
      session &&
      session.report === access.id &&
      session.revision === access.revision &&
      session.expires > this.now() &&
      this.links.item(access.id, access.item.n)
    )
  }
  async handle(req: IncomingMessage, res: ServerResponse, url: URL) {
    for (const map of [this.pending, this.sessions])
      for (const [id, value] of map) if (value.expires <= this.now()) map.delete(id)
    try {
      requireThat(
        req.headers.host === new URL(this.links.base).host &&
          url.origin === this.links.base &&
          req.url === url.pathname + url.search,
        "auth",
      )
      if (req.method === "POST") {
        requireThat(
          req.headers.origin === this.links.base &&
            !url.search &&
            !req.headers["transfer-encoding"] &&
            Number(req.headers["content-length"] ?? 0) === 0,
          "auth",
        )
        if (url.pathname === signout) {
          this.clearSession(req)
          this.clearChallenge(req)
          res.setHeader("set-cookie", [setCookie(readCookie, "", 0), setCookie(stateCookie, "", 0)])
          note(res, 200, "Signed out", "This browser no longer has access to your private morning items.")
        } else this.begin(req, res, url.pathname)
        return
      }
      if (url.pathname === callback) {
        res.setHeader("referrer-policy", "no-referrer")
        try {
          await this.complete(req, res, url)
        } catch {
          // Replace the authorization response in the address bar even on
          // denial, an expired state, or an unavailable identity service.
          if (!res.headersSent) {
            res.writeHead(303, { location: unavailable })
            res.end()
          }
        }
        return
      }
      if (url.search) return
      if (url.pathname === unavailable) {
        note(
          res,
          403,
          "Couldn’t open this item",
          "Scan the code again and sign in with the Discord account linked to " + assistantName() + ".",
        )
        return
      }
      const item = this.links.access(url.pathname, true)
      if (!item) return
      if (this.owns(req, item)) return item
      note(
        res,
        200,
        "This item is private.",
        "Use the Discord account linked to " +
          assistantName() +
          ". This browser can read private links from this edition for 30 minutes.",
        true,
      )
    } catch {
      if (!res.headersSent)
        note(
          res,
          403,
          "Couldn’t open this item",
          "Scan the code again and sign in with the Discord account linked to " + assistantName() + ".",
        )
    }
  }
}
