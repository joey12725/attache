import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { z } from "zod"
import { bounded, failure, matches, requireThat } from "./util.ts"
import type { Jobs, Client } from "../surfaces/jobs.ts"
import type { SecretSource } from "../adapters/http.ts"
import type { Peers } from "../work/peer.ts"
import type { Wakes } from "../ops/wakes.ts"

export type Endpoint = {
  jobs: Jobs
  clients: Client[]
  credentials: SecretSource
  peers?: Peers
  wakes?: Wakes
  admit?: (path: string) => void
  readiness: () => { ok: boolean; gaps: string[]; mode: string; accepting?: boolean }
  page?: (req: IncomingMessage, res: ServerResponse, viewer: Client | undefined) => Promise<boolean>
  service?: (path: string, body: unknown, c: Client) => Promise<unknown>
  // Hermes-compatible routes (src/surfaces/hermes-compat.ts) with their own caller auth.
  compat?: (req: IncomingMessage, res: ServerResponse, path: string) => Promise<boolean>
}
export async function readRequest(req: IncomingMessage, max = 2_000_000) {
  requireThat(Number(req.headers["content-length"] ?? 0) <= max, "bad-input")
  const parts: Buffer[] = []
  let bytes = 0
  for await (const part of req) {
    bytes += part.length
    requireThat(bytes <= max, "bad-input")
    parts.push(part)
  }
  return Buffer.concat(parts)
}
const parse = (body: Buffer) => {
  try {
    return JSON.parse(body.toString()) as unknown
  } catch {
    return undefined
  }
}
export function serve(endpoint: Endpoint) {
  const { jobs } = endpoint
  requireThat(new Set(endpoint.clients.map((c) => c.id)).size === endpoint.clients.length)
  const app = createServer({ requestTimeout: 20_000, headersTimeout: 10_000 }, async (req, res) => {
    const json = (status: number, body: unknown) => {
      if (res.headersSent) return
      res.writeHead(status, {
        "content-type": "application/json",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      })
      res.end(JSON.stringify(body))
    }
    try {
      const u = new URL(req.url ?? "/", "http://127.0.0.1"),
        path = u.pathname
      if (req.method === "GET" && path === "/health") return json(200, { alive: true })
      if (req.method === "GET" && path === "/ready") {
        const r = endpoint.readiness()
        const accepting = (r.accepting ?? r.ok) && jobs.app.open
        const ready = r.ok && accepting
        return json(ready ? 200 : 503, { ...r, ok: ready, accepting })
      }
      endpoint.admit?.(path)
      if (endpoint.compat && (await endpoint.compat(req, res, path))) return
      if (path.startsWith("/v1/hooks/") && req.method === "POST" && endpoint.wakes) {
        const source = z
          .string()
          .regex(/^[a-z0-9_.-]+$/)
          .parse(path.slice("/v1/hooks/".length))
        const signing = await bounded(2000, (s) => endpoint.credentials("hook." + source, s))
        const body = await readRequest(req, 128_000)
        const n = endpoint.wakes.webhook(
          source,
          body,
          String(req.headers["x-attache-signature"] ?? ""),
          Number(req.headers["x-attache-time"]),
          signing,
        )
        return json(202, { wakes: n })
      }
      const auth = req.headers.authorization?.match(/^Bearer ([^\s]{1,4096})$/)?.[1]
      let client: Client | undefined
      if (auth) {
        const requested = req.headers["x-attache-client"]
        const eligible = endpoint.clients.filter((c) => !requested || c.id === requested)
        const checks = await Promise.all(
          eligible.map(async (c) => {
            const expected = await bounded(1500, (s) => endpoint.credentials(c.id, s)).catch(() => "")
            return matches(auth, expected)
          }),
        )
        if (checks.filter(Boolean).length === 1) client = eligible[checks.indexOf(true)]
      }
      if (
        (req.method === "GET" || (req.method === "POST" && path.startsWith("/m/"))) &&
        endpoint.page &&
        (await endpoint.page(req, res, client))
      )
        return
      requireThat(client, "auth")
      if (path === "/v1/session/history" && req.method === "POST") {
        const q = z
          .object({ session: z.string().min(1).max(256) })
          .strict()
          .parse(parse(await readRequest(req, 2048)))
        return json(200, jobs.history(client, q.session))
      }
      if (path === "/v1/peers" && req.method === "POST" && client.role === "peer" && endpoint.peers)
        return json(
          200,
          await endpoint.peers.receive(client.id, auth!, parse(await readRequest(req, 16_000))),
        )
      if (path === "/v1/jobs" && req.method === "POST") {
        requireThat(client.role === "owner" || client.role === "device" || client.role === "job", "auth")
        const q = parse(await readRequest(req, 50_000_000))
        const job = jobs.submit(client, q as Parameters<Jobs["submit"]>[1])
        return json(202, { id: job.id, revision: job.revision })
      }
      const m = path.match(/^\/v1\/jobs\/([a-f0-9]{32})(?:\/(cancel|events))?$/)
      if (m && req.method === "GET" && m[2] !== "cancel") {
        const after = z.coerce
          .number()
          .int()
          .nonnegative()
          .parse(u.searchParams.get("after") ?? 0)
        return json(200, jobs.status(client, m[1], after))
      }
      if (m && req.method === "POST" && m[2] === "cancel")
        return json(200, { result: jobs.cancel(client, m[1]) })
      if (endpoint.service && req.method === "POST" && path.startsWith("/v1/"))
        return json(200, await endpoint.service(path, parse(await readRequest(req)), client))
      return json(404, { error: "unavailable" })
    } catch (error) {
      const code = error instanceof z.ZodError ? "bad-input" : failure(error)
      json(
        code === "auth"
          ? 403
          : code === "bad-input"
            ? 400
            : code === "conflict"
              ? 409
              : code === "expired"
                ? 410
                : 503,
        { error: code },
      )
    }
  })
  return app
}
