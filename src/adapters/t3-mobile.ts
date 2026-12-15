import { randomUUID } from "node:crypto"
import { Fault, redact, requireThat } from "../core/util.ts"

// T3 Code's authenticated mobile API, as the T3 bridge speaks it: REST
// for session, projects, thread shells and bounded thread reads, and a
// ticketed WebSocket for RPCs such as launching a thread. This client never
// renews or re-pairs a credential (that writes the vault); an expiring
// session is reported instead. Reads are free; a launch starts real work in
// the named project only.
export type TokenSource = (signal: AbortSignal) => Promise<string>
const secretKey = /(token|credential|password|secret|authorization|cookie|privateKey|ticket)$/i
export function scrubT3(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrubT3)
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, secretKey.test(k) ? "<redacted>" : scrubT3(v)]),
    )
  return typeof value === "string" ? redact(value) : value
}
type Thread = Record<string, unknown>
export class T3Mobile {
  base: URL
  token: TokenSource
  constructor(base: string, token: TokenSource) {
    const u = new URL(base)
    requireThat(
      (u.protocol === "https:" || ["localhost", "127.0.0.1"].includes(u.hostname)) &&
        !u.username &&
        !u.password,
      "bad-input",
      "Use HTTPS for remote T3 access",
    )
    this.base = new URL(u.origin + "/")
    this.token = token
  }
  async http(path: string, signal: AbortSignal, method = "GET", body?: unknown) {
    requireThat(/^\/(?:api\/|\.well-known\/)/.test(path), "auth")
    const url = new URL(path.slice(1), this.base)
    requireThat(url.origin === this.base.origin, "auth")
    const r = await fetch(url, {
      method,
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      headers: {
        Authorization: "Bearer " + (await this.token(signal)),
        "x-t3-orchestration-protocol": "2",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await r.text()
    if (!r.ok)
      throw new Fault(
        r.status === 401 || r.status === 403
          ? "auth"
          : r.status === 404
            ? "missing-capability"
            : "unavailable",
        "T3 HTTP " + r.status,
      )
    try {
      return JSON.parse(text) as unknown
    } catch {
      throw new Fault("partial", "T3 returned non-JSON")
    }
  }
  async session(signal: AbortSignal) {
    const s = (await this.http("/api/auth/session", signal)) as {
      authenticated?: boolean
      expiresAt?: string
      scopes?: string[]
    }
    return {
      authenticated: !!s.authenticated,
      expiresAt: s.expiresAt,
      daysLeft: s.expiresAt ? Math.round((Date.parse(s.expiresAt) - Date.now()) / 864e5) : undefined,
      scopes: s.scopes,
    }
  }
  async projects(signal: AbortSignal) {
    const raw = (await this.http("/api/projects", signal)) as unknown
    const list = (Array.isArray(raw) ? raw : ((raw as { projects?: unknown[] }).projects ?? [])) as Record<
      string,
      unknown
    >[]
    return list.map((p) => ({
      id: String(p.id ?? p.projectId ?? ""),
      name: String(p.name ?? p.title ?? ""),
      path:
        typeof p.path === "string"
          ? p.path
          : typeof p.workspaceRoot === "string"
            ? p.workspaceRoot
            : undefined,
    }))
  }
  // Thread shells: title, project and run state, newest activity first.
  async threads(signal: AbortSignal, filter: { project?: string; query?: string; limit?: number } = {}) {
    const shell = (await this.http("/api/orchestration/shell", signal)) as {
      threads?: Thread[]
      projects?: Thread[]
    }
    const q = filter.query?.toLowerCase()
    const rows = (shell.threads ?? [])
      .filter(
        (t) =>
          (!filter.project || t.projectId === filter.project) &&
          (!q ||
            String(t.title ?? "")
              .toLowerCase()
              .includes(q)),
      )
      .map((t) => summary(t))
      .sort((a, b) => String(b.activity ?? "").localeCompare(String(a.activity ?? "")))
    return { total: rows.length, threads: rows.slice(0, Math.max(1, Math.min(filter.limit ?? 15, 50))) }
  }
  async thread(id: string, signal: AbortSignal) {
    requireThat(/^[\w:.-]{6,200}$/.test(id), "bad-input")
    const raw = (await this.http(
      `/api/orchestration/threads/${encodeURIComponent(id)}/bounded`,
      signal,
    )) as Record<string, unknown>
    return scrubT3(compact(raw))
  }
  async rpc(method: string, payload: unknown, signal: AbortSignal, timeoutMs = 45_000) {
    requireThat(/^[a-zA-Z]+(?:\.[a-zA-Z-]+)+$/.test(method), "bad-input")
    const { ticket } = (await this.http("/api/auth/websocket-ticket", signal, "POST")) as { ticket: string }
    requireThat(typeof ticket === "string" && ticket, "auth")
    const u = new URL("ws", this.base)
    u.protocol = u.protocol === "https:" ? "wss:" : "ws:"
    u.search = new URLSearchParams({ orchestrationProtocol: "2", wsTicket: ticket }).toString()
    return new Promise<unknown>((resolve, reject) => {
      const ws = new WebSocket(u)
      let done = false
      const end = (err?: Error, value?: unknown) => {
        if (done) return
        done = true
        clearTimeout(timer)
        signal.removeEventListener("abort", abort)
        try {
          ws.close()
        } catch {
          /* closed */
        }
        if (err) reject(err)
        else resolve(value)
      }
      const timer = setTimeout(
        () => end(new Fault("unknown", "T3 RPC timed out; inspect state before retrying")),
        Math.max(1000, Math.min(timeoutMs, 300_000)),
      )
      const abort = () => end(new Fault("cancelled"))
      signal.addEventListener("abort", abort, { once: true })
      ws.onopen = () =>
        ws.send(JSON.stringify({ _tag: "Request", id: "1", tag: method, payload, headers: [] }))
      ws.onerror = () => end(new Fault("unavailable", "T3 WebSocket failed"))
      ws.onclose = () => end(new Fault("unknown", "T3 closed the connection before completion"))
      ws.onmessage = (e: MessageEvent) => {
        try {
          const msgs = JSON.parse(String(e.data))
          for (const x of Array.isArray(msgs) ? msgs : [msgs]) {
            if (x._tag === "Ping") ws.send(JSON.stringify({ _tag: "Pong" }))
            else if (x._tag === "Chunk" && x.requestId === "1") {
              ws.send(JSON.stringify({ _tag: "Ack", requestId: "1" }))
              end(undefined, { streamSample: x.values })
            } else if (x._tag === "Exit" && x.requestId === "1")
              x.exit?._tag === "Success"
                ? end(undefined, x.exit.value ?? { ok: true })
                : end(
                    new Fault(
                      "conflict",
                      "T3 refused: " + JSON.stringify(scrubT3(x.exit?.cause)).slice(0, 400),
                    ),
                  )
            else if (x._tag === "Defect") end(new Fault("unavailable", "T3 defect"))
          }
        } catch (err) {
          end(err as Error)
        }
      }
    })
  }
  async models(signal: AbortSignal) {
    const c = (await this.rpc("server.getConfig", {}, signal)) as {
      providers?: {
        instanceId: string
        driver: string
        enabled?: boolean
        installed?: boolean
        status?: unknown
        models?: { slug: string; name?: string }[]
      }[]
      scratchWorkspaceRoot?: string
    }
    return {
      scratch: c.scratchWorkspaceRoot,
      providers: (c.providers ?? []).map((p) => ({
        instanceId: p.instanceId,
        driver: p.driver,
        enabled: p.enabled,
        installed: p.installed,
        status: p.status,
        models: (p.models ?? []).map((m) => m.slug),
      })),
    }
  }
  // A new top-level thread in one project, at its root checkout, edits auto-accepted.
  async launch(
    input: {
      projectId: string
      title: string
      text: string
      model: { instanceId: string; model: string; provider?: string }
    },
    signal: AbortSignal,
  ) {
    const commandId = randomUUID()
    const r = await this.rpc(
      "orchestration.launchThread",
      {
        commandId,
        creationSource: "mcp",
        projectId: input.projectId,
        title: input.title,
        modelSelection: {
          instanceId: input.model.instanceId,
          model: input.model.model,
          ...(input.model.provider ? { provider: input.model.provider } : {}),
        },
        runtimeMode: "auto-accept-edits",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        initialMessage: { text: input.text, attachments: [] },
      },
      signal,
      90_000,
    )
    return { commandId, result: scrubT3(r) }
  }
}
function summary(t: Thread) {
  return {
    id: String(t.id ?? t.threadId ?? ""),
    title: String(t.title ?? ""),
    project: t.projectId as string | undefined,
    status: (t.activityRunStatus ?? t.status) as string | undefined,
    running: t.activeRunId ? true : undefined,
    activity: (t.latestRunCompletedAt ??
      t.latestRunStartedAt ??
      t.latestUserMessageAt ??
      t.updatedAt ??
      t.createdAt) as string | undefined,
    error: (t.lastErrorClass ?? undefined) as string | undefined,
    pending: t.pendingRuntimeRequest ? true : undefined,
    archived: t.archivedAt ? true : undefined,
  }
}
// Keep a bounded thread read small: titles, states and the last messages' text.
function compact(raw: Record<string, unknown>) {
  const p = (raw.projection ?? raw) as Record<string, unknown>
  const messages = (Array.isArray(p.messages) ? p.messages : []) as Record<string, unknown>[]
  const runs = (Array.isArray(p.runs) ? p.runs : []) as Record<string, unknown>[]
  const last = runs.at(-1)
  return {
    thread: {
      ...summary((p.thread ?? p) as Thread),
      status: (last?.status ?? last?.state) as string | undefined,
    },
    runs: runs.slice(-3).map((r) => ({
      id: r.id,
      status: r.status ?? r.state,
      startedAt: r.startedAt,
      completedAt: r.completedAt,
    })),
    messages: messages.slice(-8).map((m) => ({
      role: m.role,
      at: m.createdAt,
      text: typeof m.text === "string" ? m.text.slice(0, 1500) : undefined,
    })),
    pending: Array.isArray(p.runtimeRequests) ? p.runtimeRequests.length : undefined,
  }
}
