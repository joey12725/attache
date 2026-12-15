import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { z } from "zod"
import { BuilderReleaseChanged } from "../work/workers.ts"
import { modelRequest } from "../providers/attribution.ts"
import { identity, modelInfo, projectionFields, projectThread } from "./t3-projection.ts"
import { parseRelease } from "../providers/catalog.ts"
import type { Artifact, Child, Run, Runner, WorkerBrief } from "../core/types.ts"
import { Fault, key, redact, requireThat, sensitive, token } from "../core/util.ts"
import type { Store } from "../core/store.ts"

// An existing t3-bridge 'serve' is a stdio MCP client for the controller. Keep it
// outside the model tool set. Only the runner can choose a machine or method.
export interface T3Port {
  call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>
}
const reply = z.object({
  id: z.union([z.string(), z.number()]),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
})
export class McpProcess implements T3Port {
  executable: string
  child?: ChildProcessWithoutNullStreams
  pending = new Map<string, { resolve: (value: unknown) => void; reject: (reason: unknown) => void }>()
  ready?: Promise<void>
  // The bridge must be an absolute path whose file name is `bridgeName`
  // (default "t3-bridge", or ATTACHE_T3_BRIDGE_NAME).
  constructor(executable: string, bridgeName = process.env.ATTACHE_T3_BRIDGE_NAME ?? "t3-bridge") {
    requireThat(/^[A-Za-z0-9._-]{1,64}$/.test(bridgeName), "bad-input")
    requireThat(executable.startsWith("/") && executable.split("/").at(-1) === bridgeName, "auth")
    this.executable = executable
  }
  private connect(signal: AbortSignal) {
    const child = spawn(this.executable, ["serve"], {
      stdio: "pipe",
      shell: false,
      env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: process.env.HOME },
    })
    this.child = child
    let buffer = ""
    child.stdout.setEncoding("utf8")
    child.stderr.resume()
    const fail = () => {
      if (this.child !== child) return
      this.child = undefined
      this.ready = undefined
      for (const p of this.pending.values()) p.reject(new Fault("unavailable"))
      this.pending.clear()
    }
    child.on("close", fail)
    child.on("error", fail)
    child.stdin.on("error", fail)
    child.stdout.on("data", (s: string) => {
      buffer += s
      if (buffer.length > 4_000_000) {
        child.kill()
        return
      }
      let i
      while ((i = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, i)
        buffer = buffer.slice(i + 1)
        try {
          const r = reply.parse(JSON.parse(line)),
            p = this.pending.get(String(r.id))
          if (!p) continue
          if (r.error) p.reject(new Fault("unavailable"))
          else p.resolve(r.result)
        } catch {
          child.kill()
          return
        }
      }
    })
    return this.rpc(
      "initialize",
      { protocolVersion: "2024-11-05", clientInfo: { name: "attache", version: "1" }, capabilities: {} },
      signal,
    )
      .then(() => {
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n")
      })
      .catch((e) => {
        child.kill()
        throw e
      })
  }
  private async rpc(method: string, params: unknown, signal: AbortSignal) {
    const id = token()
    let onAbort: () => void = () => {}
    try {
      return await new Promise<unknown>((resolve, reject) => {
        onAbort = () => reject(new Fault("cancelled"))
        if (signal.aborted || !this.child) return onAbort()
        this.pending.set(id, { resolve, reject })
        signal.addEventListener("abort", onAbort, { once: true })
        this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
      })
    } finally {
      this.pending.delete(id)
      signal.removeEventListener("abort", onAbort)
    }
  }
  async call(name: string, args: Record<string, unknown>, signal: AbortSignal) {
    this.ready ??= this.connect(signal)
    await this.ready
    const result = z
      .object({
        isError: z.boolean().optional(),
        content: z.array(z.object({ type: z.literal("text"), text: z.string() })).min(1),
      })
      .parse(await this.rpc("tools/call", { name, arguments: args }, signal))
    requireThat(!result.isError, "unavailable")
    return JSON.parse(result.content[0].text) as unknown
  }
  close() {
    this.child?.kill()
  }
}
const artifact = z
  .object({
    url: z.string(),
    kind: z.enum(["page", "build", "file"]),
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    summary: z.string().max(500),
    revision: z.int().positive(),
  })
  .strict()
const observed = modelInfo.extend({
  modelConflict: z.boolean().optional(),
  userMessageId: z.string().optional(),
  attemptId: z.string().optional(),
  providerTurnId: z.string().optional(),
})
const snapshot = observed.extend({
  threadId: z.string(),
  projectId: z.string(),
  branch: z.string(),
  activeRunId: z.string().nullish(),
  settledAt: z.string().nullish(),
  state: z.enum(["running", "complete", "failed", "cancelled", "question", "settled"]),
  progress: z.string(),
  updatedAt: z.string(),
  question: z.string().optional(),
  requestId: z.string().optional(),
  questionId: z.string().optional(),
  artifact: artifact.optional(),
})
export type Snapshot = z.infer<typeof snapshot>
export type Machine = { device: string; project: string; branch: string; provider: string; models: string[] }
type Handle = {
  owner: string
  machine: Machine
  threadId: string
  revision: number
  launched: boolean
  requested?: string
  effort?: WorkerBrief["effort"]
  userMessageId?: string
  reportedTurn?: string
  held?: boolean
  pending?: { userMessageId: string; requested: string; previousRun: string }
  last?: { state: Snapshot["state"]; at: string }
}
// Only a structured milestone is suitable for display. A thread's other
// assistant messages may contain drafts, history or operational details.
function lastCheckpoint(messages: { role: string; text: string }[]) {
  const schema = z.object({ checkpoint: z.string().trim().min(1).max(260) }).strict()
  for (const message of messages.slice(-32).reverse()) {
    if (message.role !== "assistant" || message.text.length > 600) continue
    try {
      const parsed = schema.safeParse(JSON.parse(message.text.replace(/^```(?:json)?\s*|\s*```$/g, "")))
      if (parsed.success && !sensitive(parsed.data.checkpoint)) return parsed.data.checkpoint
    } catch {
      /* Ordinary assistant prose is never a checkpoint. */
    }
  }
}
export function threadSnapshot(raw: unknown): Snapshot {
  if (raw && typeof raw === "object" && ("projection" in raw || "runs" in raw)) raw = projectThread(raw)
  const direct = snapshot.safeParse(raw)
  if (direct.success) {
    const model = identity(direct.data)
    return { ...direct.data, ...model, modelConflict: direct.data.modelConflict || model.modelConflict }
  }
  const data = z
    .object({
      thread: modelInfo.extend({
        id: z.string(),
        projectId: z.string(),
        branch: z.string(),
        updatedAt: z.string(),
        settledAt: z.string().nullish(),
        latestTurn: observed.extend({ runId: z.string(), state: z.string() }).nullish(),
        messages: z.array(
          z.object({
            role: z.string(),
            text: z.string(),
            runId: z.string().nullish(),
            streaming: z.boolean().optional(),
          }),
        ),
        pendingRequest: z
          .object({ requestId: z.string(), questionId: z.string(), question: z.string() })
          .nullish(),
      }),
    })
    .parse(raw).thread
  const turn = data.latestTurn,
    model = identity(data, turn),
    messages = data.messages.filter(
      (m) => !m.streaming && (m.runId === undefined || m.runId === turn?.runId),
    ),
    last = messages.findLast((x) => x.role === "assistant")
  const state = data.settledAt
    ? "settled"
    : data.pendingRequest
      ? "question"
      : turn?.state === "completed"
        ? "complete"
        : turn?.state === "failed"
          ? "failed"
          : turn && ["interrupted", "cancelled", "rolled_back"].includes(turn.state)
            ? "cancelled"
            : "running"
  let result: Artifact | undefined
  if (state === "complete" && last)
    try {
      const parsed = artifact.safeParse(JSON.parse(last.text.replace(/^```(?:json)?\s*|\s*```$/g, "")))
      if (parsed.success) result = parsed.data
    } catch {
      /* Non-structured output cannot be delivered as a verified artifact. */
    }
  return {
    threadId: data.id,
    projectId: data.projectId,
    branch: data.branch,
    activeRunId: turn?.runId,
    userMessageId: turn?.userMessageId,
    attemptId: turn?.attemptId,
    providerTurnId: turn?.providerTurnId,
    ...model,
    modelConflict: model.modelConflict || turn?.modelConflict,
    state,
    progress:
      state === "complete"
        ? "Review pending"
        : ((state === "running" ? lastCheckpoint(messages) : undefined) ?? "Worker " + state),
    updatedAt: data.updatedAt,
    ...data.pendingRequest,
    artifact: result,
  }
}
const observedInstance = (s: Snapshot) =>
  key(
    s.threadId,
    s.projectId,
    s.branch,
    s.activeRunId,
    s.attemptId,
    s.providerTurnId,
    s.userMessageId,
    s.provider,
    s.selected,
    s.reported,
    s.state,
    s.requestId,
    s.questionId,
    s.question,
    s.artifact,
  )
export class T3Runner implements Runner {
  resolveModel?: Runner["resolveModel"]
  projection = false
  guidance?: (model: string, signal: AbortSignal) => Promise<string[]>
  store: Store
  port: T3Port
  machine: Machine
  review: Runner["review"]
  decode: (raw: unknown) => Snapshot
  constructor(
    store: Store,
    port: T3Port,
    machine: Machine,
    review: Runner["review"],
    decode = threadSnapshot,
  ) {
    this.store = store
    this.port = port
    this.machine = machine
    this.review = review
    this.decode = decode
  }
  private call(method: string, payload: Record<string, unknown>, signal: AbortSignal) {
    return this.port.call("t3_call", { machine: this.machine.device, method, payload }, signal)
  }
  async start(id: string, b: WorkerBrief & { request: string }, signal: AbortSignal) {
    const machine = this.machine,
      threadId = key("owned-thread", id)
    requireThat(
      machine.project === b.project &&
        machine.device === b.device &&
        machine.models.includes(this.resolveModel ? (parseRelease(b.model)?.family ?? "") : b.model) &&
        machine.branch &&
        !sensitive(JSON.stringify(b)),
      "auth",
    )
    const old = this.store.get<Handle>("t3", id)
    if (old) {
      requireThat(old.owner === b.request && old.revision === b.revision, "conflict")
      return
    }
    if (this.resolveModel) {
      const family = parseRelease(b.model)!.family
      const latest = await this.resolveModel(family, b.effort, signal, true)
      signal.throwIfAborted()
      if (latest !== b.model) throw new BuilderReleaseChanged()
    }
    const handle: Handle = {
      owner: b.request,
      machine,
      threadId,
      revision: b.revision,
      launched: false,
      requested: this.resolveModel ? b.model : undefined,
      effort: b.effort,
      userMessageId: key(id, "message"),
    }
    if (!this.store.add("t3", id, handle, { group: b.request })) {
      const current = this.store.get<Handle>("t3", id)
      requireThat(current?.owner === b.request && current.revision === b.revision, "conflict")
      return
    }
    const { returnTo: _, ...brief } = b
    const text =
      JSON.stringify(brief) +
      "\nReturn one JSON object with url, kind (page, build or file), digest (SHA-256), revision and summary. Never publish."
    const ack = await this.call(
      "orchestration.launchThread",
      {
        threadId,
        commandId: key(id, "start"),
        projectId: machine.project,
        title: b.ownerGoal.slice(0, 72),
        generateTitle: false,
        modelSelection: {
          provider: machine.provider,
          model: b.model,
          options: { reasoningEffort: b.effort },
        },
        interactionMode: "default",
        runtimeMode: "approval-required",
        workspaceStrategy: { type: "root", branch: machine.branch },
        initialMessage: { messageId: handle.userMessageId, text, attachments: [] },
      },
      signal,
    )
    handle.launched = true
    this.store.tx(() => {
      this.store.put("t3", id, handle, { group: b.request })
      if (this.resolveModel) modelRequest(this.store, b.request, b.revision, "builder", b.model)
    })
    if (ack && typeof ack === "object" && "threadId" in ack)
      requireThat(ack.threadId === handle.threadId, "conflict")
    // A launch reply can already contain the provider's choice. A subsequent
    // sparse read must never erase contrary evidence from the acknowledgment.
    if (ack && typeof ack === "object" && "projection" in ack) this.observe(id, handle, ack, false, true)
  }
  private async snapshot(id: string, signal: AbortSignal, stopping = false) {
    const handle = this.store.get<Handle>("t3", id)
    requireThat(handle && key(handle.machine) === key(this.machine), "auth")
    const raw = this.projection
      ? await this.call(
          "orchestration.getThreadProjection",
          { threadId: handle.threadId, fields: projectionFields },
          signal,
        )
      : await this.port.call("t3_thread", { machine: this.machine.device, threadId: handle.threadId }, signal)
    signal.throwIfAborted()
    return this.observe(id, handle, raw, stopping)
  }
  private observe(id: string, handle: Handle, raw: unknown, stopping: boolean, launch = false) {
    const s = snapshot.parse(this.decode(raw))
    requireThat(
      s.threadId === handle.threadId &&
        s.projectId === this.machine.project &&
        s.branch === this.machine.branch &&
        Number.isFinite(Date.parse(s.updatedAt)),
      "conflict",
    )
    if (this.projection && !launch)
      requireThat(s.userMessageId && s.activeRunId && s.selected && s.provider, "partial")
    const original = key(handle)
    requireThat(!handle.last || Date.parse(s.updatedAt) >= Date.parse(handle.last.at), "unavailable")
    // A repair is a new run in the same private thread. Never treat the
    // previous run as its result, even after an ambiguous dispatch response.
    const pending = handle.pending
    const repair = pending && s.activeRunId && s.activeRunId !== pending.previousRun
    if (pending && !repair && !stopping) throw new Fault("unavailable")
    if (pending && repair) {
      handle.userMessageId = pending.userMessageId
      handle.requested = pending.requested
      handle.reportedTurn = undefined
      handle.pending = undefined
    }
    if (s.userMessageId) requireThat(s.userMessageId === handle.userMessageId, "conflict")
    // Cancellation is still available to a verified owner on model drift.
    // This path never returns untrusted output or records it as a success.
    if (stopping) return { s, handle }
    if (this.resolveModel) requireThat(handle.requested && handle.effort, "model-changed")
    const requested = handle.requested
    requireThat(!handle.held, "model-changed")
    const mismatch = !!(
      requested &&
      (s.modelConflict ||
        (s.provider && s.provider !== this.machine.provider) ||
        (s.selected && s.selected !== requested) ||
        (s.reported && s.reported !== requested))
    )
    this.store.tx(() => {
      requireThat(key(this.store.get("t3", id)) === original, "unavailable")
      const turn = key(s.activeRunId, s.attemptId, s.providerTurnId)
      if (
        requested &&
        (mismatch ||
          repair ||
          !handle.launched ||
          (s.reported && handle.reportedTurn !== turn) ||
          (handle.reportedTurn && handle.reportedTurn !== turn))
      ) {
        modelRequest(this.store, handle.owner, handle.revision, "builder", requested, s.reported, mismatch)
        handle.reportedTurn = s.reported ? turn : undefined
        if (mismatch) handle.held = true
      }
      handle.last = { state: s.state, at: s.updatedAt }
      handle.launched = true
      this.store.put("t3", id, handle, { group: handle.owner })
    })
    requireThat(!mismatch, "model-changed", "The builder reported a different Codex release or provider.")
    return { s, handle }
  }
  async read(id: string, signal: AbortSignal, purpose?: "cancel") {
    if (!this.store.get("t3", id)) return "absent" as const
    const { s, handle } = await this.snapshot(id, signal, purpose === "cancel")
    const child: Child = {
      id: s.threadId,
      key: id,
      owner: handle.owner,
      instance: observedInstance(s),
      state: s.state,
      at: Date.parse(s.updatedAt),
      progress: purpose ? "Checking cancellation" : redact(s.progress),
      question: !purpose && s.question ? redact(s.question) : undefined,
      artifact: purpose ? undefined : s.artifact,
    }
    return child
  }
  async control(
    id: string,
    op: "cancel" | "settle" | "answer" | "revise",
    signal: AbortSignal,
    detail?: string,
    expected?: string,
  ) {
    const { s, handle } = await this.snapshot(id, signal, op === "cancel")
    if (expected) requireThat(expected === observedInstance(s), "conflict")
    const commandId = key(id, op, s.requestId, s.questionId, detail)
    let patch: Record<string, unknown>
    if (op === "settle") {
      if (s.state === "settled") return
      requireThat(s.state === "complete", "conflict")
      patch = { type: "thread.settle" }
    } else if (op === "cancel") {
      if (s.state === "cancelled" || s.state === "settled") return
      if (s.state === "complete") patch = { type: "thread.settle" }
      else {
        requireThat(s.activeRunId, "conflict")
        patch = { type: "run.interrupt", runId: s.activeRunId }
      }
    } else {
      requireThat(detail && !sensitive(detail), "auth")
      if (op === "answer") {
        requireThat(s.state === "question" && s.requestId && s.questionId, "conflict")
        patch = {
          type: "runtime-request.respond",
          requestId: s.requestId,
          answers: { [s.questionId]: detail },
        }
      } else {
        const steer = s.state === "running" && s.activeRunId
        requireThat(steer || ["failed", "cancelled", "complete"].includes(s.state), "conflict")
        const messageId = key(commandId, "message")
        let selection
        if (!steer && this.resolveModel) {
          const { requested, effort } = handle
          const family = requested && parseRelease(requested)?.family
          requireThat(
            s.activeRunId && requested && family && effort && this.machine.models.includes(family),
            "model-changed",
          )
          const release = await this.resolveModel(family, effort, signal, true)
          requireThat(parseRelease(release)?.family === family, "model-changed")
          if (release !== requested) {
            const guidance = (await this.guidance?.(release, signal)) ?? []
            if (this.guidance)
              requireThat(
                (await this.resolveModel(family, effort, signal, true)) === release,
                "model-changed",
              )
            detail = [
              detail,
              "Ignore prior release-specific builder guidance. The current release is " + release + ".",
              ...guidance,
            ].join("\n")
            requireThat(!sensitive(detail), "auth")
          }
          // Checking the catalog can take time. Re-check the run before
          // reserving a fresh dispatch. Reconcile it by its message ID.
          const latest = await this.snapshot(id, signal)
          requireThat(observedInstance(s) === observedInstance(latest.s), "conflict")
          signal.throwIfAborted()
          selection = {
            provider: this.machine.provider,
            model: release,
            options: { reasoningEffort: effort },
          }
          this.store.put(
            "t3",
            id,
            {
              ...latest.handle,
              pending: { userMessageId: messageId, requested: release, previousRun: s.activeRunId },
            },
            { group: handle.owner },
          )
        }
        patch = {
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "mcp",
          messageId,
          text: detail,
          attachments: [],
          ...(selection ? { modelSelection: selection } : {}),
          dispatchMode: steer
            ? { type: "steer_active", targetRunId: s.activeRunId }
            : { type: "start_immediately" },
        }
      }
    }
    await this.call(
      "orchestration.dispatchCommand",
      { command: { ...patch, commandId, threadId: s.threadId } },
      signal,
    )
  }
}
export function reviewByReadback(
  fetchArtifact: (
    url: string,
    signal: AbortSignal,
  ) => Promise<{ digest: string; visual: boolean; checks: string[] }>,
): Runner["review"] {
  return async (a: Artifact, r: Run, signal: AbortSignal) => {
    const independent = await fetchArtifact(a.url, signal)
    const ok =
      independent.digest === a.digest &&
      a.revision === r.revision &&
      independent.checks.length > 0 &&
      (a.kind !== "page" || independent.visual)
    return {
      ok,
      proof: ok ? key(independent, r.current) : "",
      defect: ok ? undefined : "The returned artifact failed its independent checks.",
    }
  }
}
