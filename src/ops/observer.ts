import { createServer } from "node:http"
import { z } from "zod"
import { bounded, failure, matches, requireThat, safeURL } from "../core/util.ts"
import { readRequest } from "../core/server.ts"
import { bearer, Http, type SecretSource } from "../adapters/http.ts"
import { beat, sign, Sentinel, coreBeats, safeguards } from "./sentinel.ts"

const destination = z.string().refine((x) => safeURL(x) && !/[?#]/.test(x))
export const observerConfig = z
  .object({
    tokens: z.record(
      z.string(),
      z
        .string()
        .startsWith("/")
        .max(1024)
        .refine((s) => !s.includes("..") && !/[\r\n\0]/.test(s)),
    ),
    guards: z.array(z.enum(safeguards)).default([]),
    alert: destination.optional(),
    maintenance: destination.optional(),
    port: z.int().min(1024).max(65535).default(7451),
  })
  .strict()
  .refine((v) => {
    const refs = [
      ...coreBeats,
      ...v.guards,
      "status",
      ...(v.alert ? ["alert"] : []),
      ...(v.maintenance ? ["maintenance"] : []),
    ]
    return (
      new Set(refs).size === refs.length &&
      Object.keys(v.tokens).length === refs.length &&
      refs.every((n) => Object.hasOwn(v.tokens, n)) &&
      new Set(Object.values(v.tokens)).size === refs.length &&
      (!v.maintenance || v.maintenance !== v.alert)
    )
  })
export type Pager = (id: string, cause: string, signal: AbortSignal) => Promise<string>

// A separate process can reach an approved notification service accepting an
// idempotency key. An HTTP success alone never stops retries.
export function alertRoute(base: string, secrets: SecretSource, reference = "alert"): Pager {
  const http = new Http(base, bearer(secrets, reference))
  return async (id, cause, signal) => {
    const readback = z.object({ id: z.literal(id), delivered: z.literal(true) })
    const receipt = await http.json(
      "",
      { signal, headers: { "Idempotency-Key": id }, body: { id, cause } },
      readback,
    )
    return receipt.id
  }
}

export function observer(sentinel: Sentinel, secrets: SecretSource) {
  return createServer({ requestTimeout: 8000, headersTimeout: 5000 }, async (req, res) => {
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" })
      res.end(JSON.stringify(body))
    }
    try {
      if (req.method === "GET" && req.url === "/health") return reply(200, { alive: true })
      const token = req.headers.authorization?.match(/^Bearer ([^\s]{16,4096})$/)?.[1]
      requireThat(token, "auth")
      const authenticate = async (kind: string) => {
        const secret = await bounded(1000, (s) => secrets(kind, s))
        requireThat(matches(token, secret), "auth")
        return secret
      }
      if (req.method === "GET" && req.url === "/ready") {
        await authenticate("status")
        const state = sentinel.readiness()
        return reply(state.ok ? 200 : 503, state)
      }
      if (req.method === "GET" && req.url === "/status") {
        await authenticate("status")
        return reply(200, sentinel.status())
      }
      if (req.method !== "POST" || req.url !== "/heartbeat") return reply(404, { ok: false })
      let data: unknown
      try {
        data = JSON.parse((await readRequest(req, 256)).toString())
      } catch {
        return reply(400, { ok: false })
      }
      const b = beat.parse(data)
      requireThat(sentinel.monitored().includes(b.kind), "auth")
      const secret = await authenticate(b.kind)
      const accepted = sentinel.receive(b, sign(b, token), secret)
      return reply(
        200,
        req.headers["x-attache-receipt"] === "v1"
          ? { accepted, kind: b.kind, at: b.at, ok: b.ok }
          : { accepted },
      )
    } catch (error) {
      return reply(error instanceof z.ZodError ? 400 : failure(error) === "auth" ? 403 : 503, { ok: false })
    }
  })
}
export async function checkObserverCredentials(secrets: SecretSource, additional: string[] = []) {
  const names = [...coreBeats, "status", ...additional]
  const values = await bounded(3000, (s) => Promise.all(names.map((k) => secrets(k, s))))
  requireThat(
    new Set(values).size === names.length && values.every((v) => /^\S{16,4096}$/.test(v)),
    "auth",
    "Use distinct liveness credentials",
  )
}
