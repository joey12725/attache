// Hermes-compatible HTTP facade. A client written for a Hermes-agent API server keeps its
// request and response shapes when its base URL points at Attaché instead: scheduled operations
// and a Plane worker (/v1/runs create, poll, steer, stop), a home-arrival hook (/v1/runs with an
// Idempotency-Key), a glasses or chat client (/api/sessions and chat/stream) and a Home Assistant
// assistant_voice integration (ha-voice.ts). Runs execute through Attaché's own Jobs and Runtime.
// Shapes follow Hermes's gateway/platforms/api_server*.py.
import type { IncomingMessage, ServerResponse } from "node:http"
import { randomUUID, randomBytes } from "node:crypto"
import { z } from "zod"
import type { SecretSource } from "../adapters/http.ts"
import { readRequest } from "../core/server.ts"
import { bounded, day, failure, key, matches } from "../core/util.ts"
import type { Client, Jobs } from "./jobs.ts"

export type Scope = "runs" | "sessions" | "voice"
// One caller of the old API. Callers often share one API_SERVER_KEY, so several callers
// may name one credential handle. Ownership of runs and sessions follows the credential, as in
// Hermes. A caller with its own credential handle sees only its own runs.
export type Caller = {
  id: string
  credential: string
  scopes: Scope[]
  client: Client
  agent?: RegExp
}
export type Handler = (req: IncomingMessage, res: ServerResponse, path: string) => Promise<boolean>
export type Authorized = { caller: Caller; scope: string }

const TERMINAL = new Set(["completed", "failed", "cancelled", "interrupted"])
const MODELS = ["astra", "sol", "luna"] as const
const now = () => Date.now() / 1000

export function openaiError(message: string, code: string | null = null, type = "invalid_request_error") {
  return { error: { message, type, param: null, code } }
}
export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) {
  if (res.headersSent) return
  const data = JSON.stringify(body)
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(data),
    ...headers,
  })
  res.end(data)
}
export const authFailed = (res: ServerResponse) =>
  sendJson(res, 401, {
    error: {
      message: "Invalid gateway API key (API_SERVER_KEY)",
      type: "gateway_auth_error",
      code: "gateway_auth_failed",
    },
  })

// Bearer check against every caller's credential. The User-Agent picks among callers that share
// one credential; otherwise the first matching caller answers.
export function authorizer(callers: Caller[], credentials: SecretSource) {
  return async (req: IncomingMessage, scope: Scope): Promise<Authorized | undefined> => {
    const bearer = req.headers.authorization?.match(/^Bearer (\S{1,4096})\s*$/)?.[1]
    if (!bearer) return
    const eligible = callers.filter((c) => c.scopes.includes(scope))
    const handles = [...new Set(eligible.map((c) => c.credential))]
    const ok = await Promise.all(
      handles.map(async (h) =>
        matches(bearer, await bounded(1500, (s) => credentials(h, s)).catch(() => "")) ? h : "",
      ),
    )
    const handle = ok.find(Boolean)
    if (!handle) return
    const agent = String(req.headers["user-agent"] ?? "")
    const same = eligible.filter((c) => c.credential === handle)
    const caller = same.find((c) => c.agent?.test(agent)) ?? same.find((c) => !c.agent) ?? same[0]
    return { caller, scope: "credential:" + handle }
  }
}

type RunRecord = {
  run_id: string
  scope: string
  caller: string
  job: string
  created_at: number
  session_id: string
  model?: string
  stopping?: boolean
  idempotency?: string
}
type SessionRecord = {
  id: string
  scope: string
  caller: string
  source: string
  title: string | null
  started_at: number
  system_prompt: boolean
  turns: number
}
const content = (value: unknown): string => {
  if (typeof value === "string") return value
  if (Array.isArray(value))
    return value
      .map((p) =>
        typeof p === "string"
          ? p
          : p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string"
            ? (p as { text: string }).text
            : "",
      )
      .filter(Boolean)
      .join(" ")
  return ""
}
const family = (model: unknown) => {
  if (typeof model !== "string") return undefined
  const m = model.toLowerCase().match(/(?:^|[^a-z])(astra|sol|luna)(?:[^a-z]|$)/)
  return m ? (m[1] as (typeof MODELS)[number]) : undefined
}
// Hermes passes instructions as an ephemeral system prompt and history as prior turns. Attaché's
// job interface takes one request text, so both are carried as labeled sections in front of it.
export function composeText(p: {
  input: string
  instructions?: string
  history?: { role: string; content: string }[]
  context?: string
}) {
  const parts: string[] = []
  if (p.instructions?.trim()) parts.push("[Caller instructions]\n" + p.instructions.trim())
  if (p.context?.trim()) parts.push("[Live context]\n" + p.context.trim())
  if (p.history?.length)
    parts.push("[Earlier conversation]\n" + p.history.map((h) => h.role + ": " + h.content).join("\n"))
  parts.push(parts.length ? "[Request]\n" + p.input : p.input)
  return parts.join("\n\n")
}
const runState = (state: string) =>
  state === "done"
    ? "completed"
    : state === "failed"
      ? "failed"
      : state === "cancelled"
        ? "cancelled"
        : state === "backlog"
          ? "queued"
          : "running"

export class HermesRuns {
  jobs: Jobs
  callers: Map<string, Caller>
  maxConcurrent: number
  active = new Set<string>()
  constructor(jobs: Jobs, callers: Caller[], maxConcurrent = 8) {
    this.jobs = jobs
    this.callers = new Map(callers.map((c) => [c.id, c]))
    this.maxConcurrent = maxConcurrent
  }
  get store() {
    return this.jobs.app.store
  }
  record(scope: string, id: string) {
    const r = this.store.get<RunRecord>("hermes-run", id)
    return r && r.scope === scope ? r : undefined
  }
  // The Hermes status object for one run: object, run_id, status, timestamps, session and model,
  // then the terminal fields Hermes adds (completed, partial, interrupted, output or error).
  status(r: RunRecord) {
    const caller = this.callers.get(r.caller)!
    let s: ReturnType<Jobs["status"]>
    try {
      s = this.jobs.status(caller.client, r.job)
    } catch {
      return {
        object: "hermes.run",
        run_id: r.run_id,
        status: "interrupted",
        updated_at: now(),
        created_at: r.created_at,
        session_id: r.session_id,
        model: r.model ?? "attache",
        error: "The run is no longer available.",
        last_event: "run.interrupted",
      }
    }
    const status =
      r.stopping && !["done", "failed", "cancelled"].includes(s.state) ? "stopping" : runState(s.state)
    const body: Record<string, unknown> = {
      object: "hermes.run",
      run_id: r.run_id,
      status,
      updated_at: now(),
      created_at: r.created_at,
      session_id: r.session_id,
      model: r.model ?? "attache",
    }
    if (TERMINAL.has(status)) {
      this.active.delete(r.run_id)
      body.last_event = "run." + status
      body.completed = status === "completed"
      body.partial = false
      body.interrupted = status === "cancelled"
      if (status === "completed") body.output = s.text ?? ""
      else body.error = status === "cancelled" ? "Run was cancelled." : (s.progress ?? "agent run failed")
    } else body.last_event = status === "queued" ? "run.queued" : "run.started"
    return body
  }
  busy() {
    for (const id of this.active) {
      const r = this.store.get<RunRecord>("hermes-run", id)
      if (!r || TERMINAL.has(String(this.status(r).status))) this.active.delete(id)
    }
    return this.active.size >= this.maxConcurrent
  }
  start(a: Authorized, p: { text: string; session: string; model?: string; idempotency?: string }) {
    const run_id = "run_" + randomUUID().replaceAll("-", "")
    // Hermes falls back to the run id as the session.
    const session = p.session || run_id
    const job = this.jobs.submit(a.caller.client, {
      id: run_id,
      text: p.text,
      session,
      model: family(p.model),
      target: "thread",
    })
    const r: RunRecord = {
      run_id,
      scope: a.scope,
      caller: a.caller.id,
      job: job.id,
      created_at: now(),
      session_id: session,
      model: p.model,
      idempotency: p.idempotency,
    }
    this.store.put("hermes-run", run_id, r, { group: a.scope, due: this.store.clock.now() + 14 * day })
    this.active.add(run_id)
    this.store.metric(run_id, "hermes-compat-run", { caller: a.caller.id })
    return r
  }
  steer(r: RunRecord, text: string) {
    const caller = this.callers.get(r.caller)!
    const job = this.jobs.submit(caller.client, {
      id: "steer_" + randomBytes(8).toString("hex"),
      text,
      session: r.session_id,
      target: "thread",
      continuation: { mode: "steer", job: r.job },
    })
    this.store.put(
      "hermes-run",
      r.run_id,
      { ...r, job: job.id },
      { group: r.scope, due: this.store.clock.now() + 14 * day },
    )
  }
  stop(r: RunRecord) {
    this.jobs.cancel(this.callers.get(r.caller)!.client, r.job)
    this.store.put(
      "hermes-run",
      r.run_id,
      { ...r, stopping: true },
      { group: r.scope, due: this.store.clock.now() + 14 * day },
    )
  }
}

const runsBody = z
  .object({
    input: z.union([z.string(), z.array(z.object({ role: z.string(), content: z.unknown() }).loose())]),
    instructions: z.string().nullish(),
    session_id: z.string().max(256).nullish(),
    model: z.string().max(200).nullish(),
    conversation_history: z.array(z.object({ role: z.string(), content: z.unknown() }).loose()).nullish(),
  })
  .loose()

async function json(req: IncomingMessage, max = 4_000_000): Promise<unknown> {
  const raw = await readRequest(req, max)
  try {
    return JSON.parse(raw.toString() || "null")
  } catch {
    return undefined
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export function hermesCompat(options: {
  jobs: Jobs
  callers: Caller[]
  credentials: SecretSource
  voice?: Handler
  maxConcurrent?: number
  pollMs?: number
  keepaliveMs?: number
}): Handler {
  const auth = authorizer(options.callers, options.credentials)
  const runs = new HermesRuns(options.jobs, options.callers, options.maxConcurrent)
  const store = options.jobs.app.store
  const poll = options.pollMs ?? 250
  const tooLarge = (res: ServerResponse) =>
    sendJson(
      res,
      400,
      openaiError("Request text exceeds Attaché's 90,000 character job limit", "input_too_large"),
    )
  const sessions = {
    get: (scope: string, id: string) => {
      const s = store.get<SessionRecord>("hermes-session", key(scope, id))
      return s && s.scope === scope ? s : undefined
    },
    put: (s: SessionRecord) =>
      store.put("hermes-session", key(s.scope, s.id), s, {
        group: s.scope,
        due: store.clock.now() + 30 * day,
      }),
    view: (s: SessionRecord) => ({
      id: s.id,
      source: s.source,
      user_id: null,
      model: null,
      title: s.title,
      started_at: s.started_at,
      ended_at: null,
      end_reason: null,
      message_count: s.turns * 2,
      tool_call_count: 0,
      parent_session_id: null,
      pinned: false,
      archived: false,
      hidden: false,
      has_system_prompt: s.system_prompt,
      has_model_config: false,
    }),
  }

  async function handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
    const method = req.method ?? "GET"
    if (path.startsWith("/v1/voice/") && path !== "/v1/voice/speakers/call")
      return options.voice ? options.voice(req, res, path) : false
    const runPath = path.match(/^\/v1\/runs(?:\/([^/]{1,256})(?:\/(steer|stop|events|approval))?)?$/)
    const sessionPath = path.match(/^\/api\/sessions(?:\/([^/]{1,256})(?:\/(chat|chat\/stream))?)?$/)
    if (!runPath && !sessionPath) return false
    const a = await auth(req, runPath ? "runs" : "sessions")
    if (!a) {
      authFailed(res)
      return true
    }
    try {
      if (runPath) await runRoutes(req, res, a, method, runPath[1], runPath[2])
      else await sessionRoutes(req, res, a, method, sessionPath![1], sessionPath![2])
    } catch (error) {
      const code = error instanceof z.ZodError ? "bad-input" : failure(error)
      if (code === "bad-input") sendJson(res, 400, openaiError("Invalid request body", "invalid_request"))
      else if (code === "conflict") sendJson(res, 409, openaiError("Conflicting request", "conflict"))
      else if (code === "auth") sendJson(res, 403, openaiError("Not permitted", "forbidden"))
      else sendJson(res, 503, openaiError("Attaché is unavailable: " + code, "unavailable", "server_error"))
    }
    return true
  }

  async function runRoutes(
    req: IncomingMessage,
    res: ServerResponse,
    a: Authorized,
    method: string,
    id?: string,
    action?: string,
  ) {
    if (!id) {
      if (method !== "POST") {
        res.writeHead(405, { "content-type": "text/plain; charset=utf-8", allow: "POST" })
        res.end("405: Method Not Allowed")
        return
      }
      const raw = await json(req)
      if (raw === undefined) return sendJson(res, 400, openaiError("Invalid JSON"))
      const body = runsBody.safeParse(raw)
      if (!body.success || !body.data.input) return sendJson(res, 400, openaiError("Missing 'input' field"))
      const b = body.data
      const input = typeof b.input === "string" ? b.input : content(b.input.at(-1)?.content)
      if (!input.trim()) return sendJson(res, 400, openaiError("No user message found in input"))
      const idem = String(req.headers["idempotency-key"] ?? "").trim()
      if (idem.length > 255 || [...idem].some((c) => c.charCodeAt(0) < 33 || c.charCodeAt(0) > 126))
        return sendJson(
          res,
          400,
          openaiError("Idempotency-Key must be 1-255 visible ASCII characters", "invalid_idempotency_key"),
        )
      const sessionKey = String(req.headers["x-hermes-session-key"] ?? "").trim() || undefined
      const headers: Record<string, string> = sessionKey ? { "X-Hermes-Session-Key": sessionKey } : {}
      const fingerprint = key({ raw, sessionKey: sessionKey ?? "" })
      if (idem) {
        const prior = store.get<{ run_id: string; fingerprint: string }>(
          "hermes-idempotency",
          key(a.scope, idem),
        )
        if (prior && prior.fingerprint !== fingerprint)
          return sendJson(
            res,
            409,
            openaiError(
              "Idempotency-Key was already used with a different request payload",
              "idempotency_key_conflict",
            ),
          )
        const r = prior && runs.record(a.scope, prior.run_id)
        if (r)
          return sendJson(
            res,
            202,
            { run_id: r.run_id, status: runs.status(r).status, replayed: true },
            { ...headers, "Idempotency-Replayed": "true" },
          )
      }
      if (runs.busy())
        return sendJson(
          res,
          429,
          openaiError(
            `Too many concurrent runs (max ${runs.maxConcurrent})`,
            "rate_limit_exceeded",
            "rate_limit_error",
          ),
          { "Retry-After": "1" },
        )
      const history = (b.conversation_history ?? (Array.isArray(b.input) ? b.input.slice(0, -1) : []))
        .map((m) => ({ role: String(m.role), content: content(m.content) }))
        .filter((m) => m.content)
      const text = composeText({ input, instructions: b.instructions ?? undefined, history })
      if (text.length > 90_000) return tooLarge(res)
      const r = runs.start(a, {
        text,
        session: b.session_id || sessionKey || "",
        model: b.model ?? undefined,
        idempotency: idem || undefined,
      })
      if (idem)
        store.put(
          "hermes-idempotency",
          key(a.scope, idem),
          { run_id: r.run_id, fingerprint },
          { due: store.clock.now() + day },
        )
      return sendJson(res, 202, { run_id: r.run_id, status: "started", replayed: false }, headers)
    }
    const r = runs.record(a.scope, id)
    const missing = () => sendJson(res, 404, openaiError(`Run not found: ${id}`, "run_not_found"))
    if (!action && method === "GET") return r ? sendJson(res, 200, runs.status(r)) : missing()
    if (action === "stop" && method === "POST") {
      if (!r) return missing()
      const s = runs.status(r)
      if (TERMINAL.has(String(s.status))) return sendJson(res, 200, s)
      runs.stop(r)
      return sendJson(res, 200, { run_id: r.run_id, status: "stopping" })
    }
    if (action === "steer" && method === "POST") {
      if (!r) return missing()
      // Hermes steers only a running turn; Attaché can also fold guidance into a queued one.
      if (!["running", "queued"].includes(String(runs.status(r).status)))
        return sendJson(
          res,
          409,
          openaiError(`Run is not currently accepting steer input: ${id}`, "run_not_accepting_steer"),
        )
      const body = ((await json(req, 200_000)) ?? {}) as Record<string, unknown>
      const text = content(body.input || body.message || body.text).trim()
      if (!text)
        return sendJson(
          res,
          400,
          openaiError(
            "Missing non-empty steer text; expected 'input', 'message', or 'text'.",
            "invalid_steer_input",
          ),
        )
      runs.steer(r, text)
      return sendJson(res, 200, { object: "hermes.run.steer", run_id: r.run_id, accepted: true })
    }
    if (!r) return missing()
    sendJson(res, 404, openaiError("Not supported by Attaché's Hermes facade", "not_supported"))
  }

  // Wait for one run to settle while reporting text as it appears.
  async function follow(
    r: RunRecord,
    onText: (delta: string) => void | Promise<void>,
    signal: AbortSignal,
    keepalive?: () => void,
  ) {
    let sent = 0,
      last = Date.now()
    for (;;) {
      const s = runs.status(r)
      const text = typeof s.output === "string" ? s.output : ""
      if (text.length > sent) {
        await onText(text.slice(sent))
        sent = text.length
      }
      if (TERMINAL.has(String(s.status)) || signal.aborted) return s
      if (keepalive && Date.now() - last > (options.keepaliveMs ?? 10_000)) {
        keepalive()
        last = Date.now()
      }
      await sleep(poll)
      r = runs.record(r.scope, r.run_id) ?? r
    }
  }

  async function sessionRoutes(
    req: IncomingMessage,
    res: ServerResponse,
    a: Authorized,
    method: string,
    id?: string,
    action?: string,
  ) {
    if (!id) {
      if (method !== "POST")
        return sendJson(res, 404, openaiError("Not supported by Attaché's Hermes facade", "not_supported"))
      const raw = await json(req, 64_000)
      if (raw === undefined || typeof raw !== "object" || raw === null || Array.isArray(raw))
        return sendJson(res, 400, openaiError("Invalid JSON"))
      const b = raw as Record<string, unknown>
      const want = b.id ?? b.session_id
      const sid = want ? String(want).trim() : `api_${Math.floor(now())}_${randomBytes(4).toString("hex")}`
      if (!sid || /[\r\n\0/\\]|\.\./.test(sid) || sid.length > 256)
        return sendJson(res, 400, openaiError("Invalid session ID", "invalid_session_id"))
      if (b.system_prompt !== undefined && b.system_prompt !== null && typeof b.system_prompt !== "string")
        return sendJson(res, 400, openaiError("system_prompt must be a string", "invalid_system_prompt"))
      if (sessions.get(a.scope, sid))
        return sendJson(res, 409, openaiError(`Session already exists: ${sid}`, "session_exists"))
      const s: SessionRecord = {
        id: sid,
        scope: a.scope,
        caller: a.caller.id,
        source: typeof b.source === "string" && /^[a-z0-9_-]{1,40}$/.test(b.source) ? b.source : "api_server",
        title: typeof b.title === "string" ? b.title.slice(0, 200) : null,
        started_at: now(),
        system_prompt: typeof b.system_prompt === "string" && !!b.system_prompt,
        turns: 0,
      }
      sessions.put(s)
      return sendJson(res, 201, { object: "hermes.session", session: sessions.view(s) })
    }
    const s = sessions.get(a.scope, id)
    if (!s) return sendJson(res, 404, openaiError(`Session not found: ${id}`, "session_not_found"))
    if (!action && method === "GET")
      return sendJson(res, 200, { object: "hermes.session", session: sessions.view(s) })
    if (!action || method !== "POST")
      return sendJson(res, 404, openaiError("Not supported by Attaché's Hermes facade", "not_supported"))
    const raw = await json(req, 4_000_000)
    if (raw === undefined || typeof raw !== "object" || raw === null)
      return sendJson(res, 400, openaiError("Invalid JSON"))
    const b = raw as Record<string, unknown>
    const message = content(b.message ?? b.input).trim()
    if (!message) return sendJson(res, 400, openaiError("Missing 'message' field", "missing_message"))
    const system = b.system_message ?? b.instructions
    if (system !== undefined && system !== null && typeof system !== "string")
      return sendJson(res, 400, openaiError("system_message must be a string", "invalid_system_message"))
    const text = composeText({ input: message, context: system ?? undefined })
    if (text.length > 90_000) return tooLarge(res)
    if (runs.busy())
      return sendJson(
        res,
        429,
        openaiError(
          `Too many concurrent runs (max ${runs.maxConcurrent})`,
          "rate_limit_exceeded",
          "rate_limit_error",
        ),
        { "Retry-After": "1" },
      )
    const r = runs.start(a, { text, session: s.id, model: typeof b.model === "string" ? b.model : undefined })
    sessions.put({ ...s, turns: s.turns + 1 })
    const control = new AbortController()
    res.on("close", () => {
      if (!res.writableFinished) control.abort()
    })
    if (action === "chat") {
      const done = await follow(r, () => {}, AbortSignal.any([control.signal, AbortSignal.timeout(900_000)]))
      if (done.status !== "completed")
        return sendJson(
          res,
          502,
          openaiError(String(done.error ?? "agent run failed"), "run_" + done.status, "server_error"),
        )
      return sendJson(
        res,
        200,
        {
          object: "hermes.session.chat.completion",
          session_id: s.id,
          message: { role: "assistant", content: done.output },
          usage: {},
          runtime: { provider: "attache", model: r.model ?? "attache", route_source: "global" },
        },
        { "X-Hermes-Session-Id": s.id },
      )
    }
    // chat/stream: Hermes's SSE event sequence. Each payload carries session_id, run_id, seq and ts.
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      "x-accel-buffering": "no",
      "x-hermes-session-id": s.id,
    })
    let seq = 0
    const message_id = "msg_" + randomUUID().replaceAll("-", "")
    const runtime = { provider: "attache", model: r.model ?? "attache", route_source: "global" }
    const emit = (event: string, payload: Record<string, unknown>) => {
      seq += 1
      const data = { ...payload }
      data.session_id ??= s.id
      data.run_id ??= r.run_id
      data.seq ??= seq
      data.ts ??= now()
      if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    }
    emit("run.started", { user_message: { role: "user", content: message }, runtime })
    emit("message.started", { message: { id: message_id, role: "assistant" } })
    const done = await follow(
      r,
      (delta) => emit("assistant.delta", { message_id, delta }),
      control.signal,
      () => {
        if (!res.writableEnded) res.write(": keepalive\n\n")
      },
    )
    const status = String(done.status)
    const fields = {
      completed: status === "completed",
      partial: false,
      interrupted: status === "cancelled" || status === "interrupted",
    }
    if (status === "completed") {
      const reply = String(done.output ?? "")
      emit("assistant.completed", { session_id: s.id, message_id, content: reply, ...fields, runtime })
      emit("run.completed", {
        session_id: s.id,
        message_id,
        ...fields,
        messages: [
          { role: "user", content: message },
          { role: "assistant", content: reply },
        ],
        usage: {},
        runtime,
      })
    } else if (status === "cancelled")
      emit("run.cancelled", { session_id: s.id, message_id, ...fields, runtime })
    else emit("error", { message: String(done.error ?? "agent run failed") })
    emit("done", {})
    res.end()
  }
  return handle
}
