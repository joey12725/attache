import { createHash } from "node:crypto"
import { request } from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { once } from "node:events"
import { serve } from "../core/server.ts"
import { ManualClock, requireThat, token } from "../core/util.ts"
import { ReportLinks } from "../reports/links.ts"
import { fixture } from "./app.ts"

export async function phoneLab() {
  const clock = new ManualClock(Date.parse("2026-12-14T12:00:00Z"))
  const root = mkdtempSync(join(tmpdir(), "attache-mobile-"))
  const lab = fixture(root, { clock, persist: false })
  const morning = lab.install.morning!,
    { report } = await morning.run()
  const host = "morning.invalid",
    origin = "https://" + host
  const links = new ReportLinks(lab.store, origin)
  const item = (n: number) => new URL(links.issue(report, report.items[n - 1])).pathname
  const identity = {
    account: "123",
    service: "ok",
    scope: "identify",
    calls: 0,
    ownerReads: 0,
    active: true,
    challenge: "",
    onRead: (): void | Promise<void> => {},
  }
  const authorization = token(),
    access = token()
  links.enablePhone({
    application: "112",
    owner: "123",
    assertReady: () => requireThat(identity.active, "expired"),
    fetcher: async (url, init) => {
      requireThat(url.origin === "https://discord.com" && !url.search && init.redirect === "error")
      if (url.pathname === "/api/oauth2/token") {
        identity.calls++
        requireThat(init.method === "POST" && init.body instanceof URLSearchParams)
        const p = init.body
        requireThat(
          p.get("client_id") === "112" &&
            p.get("redirect_uri") === origin + "/m/auth/discord" &&
            p.get("code") === authorization &&
            p.get("grant_type") === "authorization_code" &&
            createHash("sha256")
              .update(p.get("code_verifier") ?? "")
              .digest("base64url") === identity.challenge,
        )
        if (identity.service === "down") return new Response(null, { status: 503 })
        return Response.json({
          access_token: access,
          token_type: "Bearer",
          scope: identity.scope,
          expires_in: 300,
        })
      }
      identity.ownerReads++
      requireThat(
        url.pathname === "/api/v10/users/@me" &&
          init.method === "GET" &&
          new Headers(init.headers).get("authorization") === "Bearer " + access,
      )
      await identity.onRead()
      return Response.json({ id: identity.account })
    },
  })
  const server = serve({
    jobs: lab.install.jobs,
    clients: [],
    credentials: async () => {
      throw Error("Unexpected API credential lookup")
    },
    page: links.page,
    readiness: () => ({ ok: true, mode: "fixture", gaps: [] }),
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const addr = server.address()
  requireThat(addr && typeof addr !== "string")
  const port = addr.port
  function visit(path: string, options: { method?: string; headers?: Record<string, string> } = {}) {
    return new Promise<{ status: number; body: string; headers: import("node:http").IncomingHttpHeaders }>(
      (resolve, reject) => {
        const req = request(
          {
            host: "127.0.0.1",
            port,
            method: options.method ?? "GET",
            path,
            headers: { host, ...options.headers },
          },
          (res) => {
            const body: Buffer[] = []
            res.on("data", (b) => body.push(b))
            res.once("end", () =>
              resolve({
                status: res.statusCode!,
                headers: res.headers,
                body: Buffer.concat(body).toString(),
              }),
            )
            res.once("error", reject)
          },
        )
        req.once("error", reject)
        req.end()
      },
    )
  }
  function callback(location: string) {
    const dest = new URL(location),
      p = dest.searchParams
    requireThat(
      dest.origin === "https://discord.com" &&
        dest.pathname === "/oauth2/authorize" &&
        p.get("scope") === "identify" &&
        p.get("client_id") === "112" &&
        p.get("response_type") === "code" &&
        p.get("code_challenge_method") === "S256" &&
        p.get("redirect_uri") === origin + "/m/auth/discord" &&
        p.get("state")?.length === 32 &&
        p.get("code_challenge")?.length === 43,
    )
    identity.challenge = p.get("code_challenge")!
    return (
      "/m/auth/discord?" +
      new URLSearchParams({ code: authorization, state: p.get("state")!, iss: dest.origin })
    )
  }
  return {
    visit,
    callback,
    origin,
    report,
    links,
    item,
    clock,
    identity,
    lab,
    close() {
      server.close()
      server.closeAllConnections()
      lab.close()
      rmSync(root, { recursive: true, force: true })
    },
  }
}
