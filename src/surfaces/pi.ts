import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync } from "node:fs"
import { join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { z } from "zod"
import { bounded, failure, key, Mutex, requireThat, token } from "../core/util.ts"
import type { Model } from "../core/settings.ts"
import { transcript, type Event, type Submission, type Transcript } from "./jobs.ts"
import { terminal } from "../core/types.ts"
import { Http } from "../adapters/http.ts"

export type PiEvent = Record<string, unknown>
export type PiRemote = {
  submit: (request: Submission, signal: AbortSignal) => Promise<string>
  status: (
    id: string,
    after: number,
    signal: AbortSignal,
  ) => Promise<{ state: string; events: Event[]; text?: string; progress: string }>
  cancel: (id: string) => Promise<void>
  history?: (session: string, signal: AbortSignal) => Promise<Transcript>
}
const event = z.object({
  type: z.enum(["tool-start", "tool-end", "text", "checkpoint"]),
  ref: z.string().optional(),
  text: z.string(),
  seq: z.int(),
})
export class RemoteJobs implements PiRemote {
  client: Http
  constructor(client: Http) {
    this.client = client
  }
  async submit(request: Submission, signal: AbortSignal) {
    return (await this.client.json("v1/jobs", { body: request, signal }, z.object({ id: z.string() }))).id
  }
  history(session: string, signal: AbortSignal) {
    return this.client.json("v1/session/history", { body: { session }, signal }, transcript)
  }
  status(id: string, after: number, signal: AbortSignal) {
    return this.client.json(
      "v1/jobs/" + encodeURIComponent(id) + "?after=" + after,
      { signal },
      z.object({
        state: z.string(),
        events: z.array(event),
        text: z.string().optional(),
        progress: z.string(),
      }),
    )
  }
  async cancel(id: string) {
    const r = await this.client.request("v1/jobs/" + encodeURIComponent(id) + "/cancel", {
      method: "POST",
      signal: AbortSignal.timeout(5000),
    })
    await r.body?.cancel()
  }
}
const request = z.object({ type: z.string(), id: z.string().max(200).optional() }).passthrough()
const image = z.object({
  type: z.literal("image"),
  mimeType: z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]),
  data: z.string(),
})
const pending = z.object({ job: z.string(), cursor: z.int().nonnegative(), command: z.string() })
const checkpoint = z.object({
  id: z.string(),
  file: z.string(),
  model: z.enum(["astra", "sol", "luna", "fallback"]).optional(),
  thinking: z.string(),
  count: z.int(),
  last: z.string().optional(),
  pending: pending.optional(),
  queue: z.array(pending).max(32).default([]),
  seen: z.record(z.string(), z.string()),
})
type State = z.infer<typeof checkpoint>
const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}
const inventory = (models: Record<string, string>) =>
  Object.entries(models)
    .filter(([id, name]) => id !== "fallback" && name !== "disabled")
    .map(([id, name]) => ({
      id,
      provider: "attache",
      name,
      api: "openai-completions",
      baseUrl: "",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 150000,
      maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }))
export class Pi {
  remote: PiRemote
  emit: (event: PiEvent) => void
  models: ReturnType<typeof inventory>
  root: string
  state: State
  active?: AbortController
  activeJob?: string
  dispatch = new Mutex()
  constructor(
    remote: PiRemote,
    emit: Pi["emit"],
    options: { directory: string; session?: string; models: Record<string, string> },
  ) {
    this.remote = remote
    this.emit = emit
    this.models = inventory(options.models)
    this.root = resolve(options.directory)
    mkdirSync(this.root, { mode: 0o700, recursive: true })
    this.state = this.open(options.session)
  }
  open(file?: string): State {
    if (file) {
      const location = resolve(file)
      requireThat(
        location.startsWith(this.root + "/") &&
          /^[a-f0-9]{32}\.jsonl$/.test(location.slice(this.root.length + 1)),
        "auth",
      )
      const saved = checkpoint.parse(JSON.parse(readFileSync(location, "utf8")))
      requireThat(saved.file === location && location === join(this.root, saved.id + ".jsonl"), "conflict")
      return saved
    }
    const id = key(token()),
      location = join(this.root, id + ".jsonl")
    return { id, file: location, thinking: "medium", count: 0, queue: [], seen: {} }
  }
  save() {
    const path = this.state.file,
      tmp = path + "." + token() + ".tmp"
    writeFileSync(tmp, JSON.stringify(this.state) + "\n", { flag: "wx", mode: 0o600 })
    renameSync(tmp, path)
  }
  model() {
    return this.models.find((x) => x.id === this.state.model) ?? this.models[0]
  }
  assistant(text: string, reason: "stop" | "aborted" | "error") {
    return {
      role: "assistant",
      content: [{ type: "text", text }],
      timestamp: Date.now(),
      provider: "attache",
      api: "openai-completions",
      model: this.model().id,
      usage,
      stopReason: reason,
      ...(reason === "error" ? { errorMessage: text } : {}),
    }
  }
  async handle(raw: unknown) {
    const parsed = request.safeParse(raw)
    if (!parsed.success) {
      this.emit({ type: "response", command: "parse", success: false, error: "Invalid RPC record" })
      return
    }
    const q = parsed.data,
      s = this.state
    const answer = (data?: unknown) =>
      this.emit({ id: q.id, type: "response", command: q.type, success: true, data })
    try {
      switch (q.type) {
        case "get_state":
        case "initialize":
          if (!existsSync(s.file)) this.save()
          return answer({
            model: this.model(),
            thinkingLevel: s.thinking,
            isStreaming: !!this.active,
            isCompacting: false,
            steeringMode: "all",
            followUpMode: "all",
            sessionFile: s.file,
            sessionId: s.id,
            autoCompactionEnabled: true,
            messageCount: s.count,
            pendingMessageCount: s.queue.length + (s.pending ? 1 : 0),
          })
        case "get_commands":
          return answer({
            commands: ["progress", "stop", "reset", "status", "queue", "bg", "model", "models"].map(
              (name) => ({
                name,
                description: name,
                source: "extension",
              }),
            ),
          })
        case "get_available_models":
          return answer({ models: this.models })
        case "get_messages":
        case "get_last_assistant_text": {
          requireThat(this.remote.history, "missing-capability")
          const records = await bounded(5000, (signal) => this.remote.history!(s.id, signal))
          requireThat(this.state === s, "conflict")
          if (q.type === "get_last_assistant_text")
            return answer({ text: records.findLast((x) => x.role === "assistant")?.text ?? null })
          return answer({
            messages: records.map((x) =>
              x.role === "user"
                ? { role: x.role, content: x.text, timestamp: x.at }
                : { ...this.assistant(x.text, "stop"), timestamp: x.at },
            ),
          })
        }
        case "set_model": {
          const model = this.models.find((m) => m.id === q.modelId && m.provider === q.provider)
          requireThat(model, "missing-capability")
          s.model = model.id as Model
          this.save()
          return answer(model)
        }
        case "set_thinking_level":
          s.thinking = z.enum(["off", "minimal", "low", "medium", "high", "xhigh"]).parse(q.level)
          this.save()
          return answer()
        case "new_session":
        case "switch_session": {
          requireThat(!this.active && !this.dispatch.tails.size, "conflict")
          this.state = this.open(q.type === "new_session" ? undefined : z.string().parse(q.sessionPath))
          this.save()
          return answer({ cancelled: false })
        }
        case "abort": {
          return await this.dispatch.with("send", async () => {
            requireThat(s === this.state, "conflict")
            const outstanding = [...s.queue].reverse()
            if (s.pending) outstanding.push(s.pending)
            for (const p of outstanding) await this.remote.cancel(p.job)
            s.queue = []
            this.active?.abort()
            if (!this.active) delete s.pending
            this.save()
            answer()
          })
        }
        case "prompt":
        case "steer":
        case "follow_up": {
          const message = z.string().max(90_000).parse(q.message)
          const images = z.array(image).max(4).optional().parse(q.images)
          requireThat(message.trim() || images?.length, "bad-input")
          const command = q.id ?? token(),
            digest = key(message, images)
          const mode = q.type === "prompt" ? q.streamingBehavior : q.type
          let execution: Promise<void> | undefined
          await this.dispatch.with("send", async () => {
            requireThat(this.state === s && command !== "__proto__", "conflict")
            if (Object.hasOwn(s.seen, command)) {
              requireThat(s.seen[command] === digest, "conflict")
              if (s.pending && !this.active) execution = this.begin()
              return answer({ disposition: "handled" })
            }
            const steer = mode === "steer"
            requireThat(!s.pending || steer || mode === "follow_up" || mode === "followUp", "conflict")
            requireThat(s.queue.length < 32, "conflict")
            const target = steer ? s.pending : (s.queue.at(-1) ?? s.pending)
            const continuation: Submission["continuation"] = target
              ? { mode: steer ? "steer" : "follow_up", job: target.job }
              : undefined
            const body = { id: command, session: s.id, text: message, images, model: s.model, continuation }
            const job = await bounded(12_000, (signal) => this.remote.submit(body, signal))
            s.seen = Object.fromEntries([...Object.entries(s.seen), [command, digest]].slice(-200))
            const entry = { command, job, cursor: 0 }
            if (s.pending) {
              if (steer) s.queue.unshift(entry)
              else s.queue.push(entry)
            } else s.pending = entry
            this.save()
            answer({ disposition: target ? "queued" : "started" })
            if (!this.active) execution = this.begin()
          })
          await execution
          return
        }
        case "resume": {
          requireThat(s.pending && !this.active && !this.dispatch.tails.size, "conflict")
          answer({ disposition: "started" })
          await this.begin()
          return
        }
        default:
          throw new Error("Unsupported command")
      }
    } catch (err) {
      this.emit({
        id: q.id,
        type: "response",
        command: q.type,
        success: false,
        error: failure(err, "bad-input"),
      })
    }
  }
  async begin() {
    const state = this.state
    while (state === this.state && state.pending) {
      this.active = new AbortController()
      this.activeJob = state.pending.job
      if (!(await this.run(this.active))) return
    }
  }
  async run(control: AbortController) {
    const s = this.state,
      p = s.pending!,
      signal = control.signal
    let text = "",
      stop: "stop" | "aborted" | "error" = "stop",
      clear = false
    const tools = new Map<string, string>()
    this.emit({ type: "agent_start" })
    this.emit({ type: "turn_start" })
    this.emit({ type: "message_start", message: this.assistant("", "stop") })
    const delta = (value: string) => {
      text += value
      for (const part of value.match(/[\s\S]{1,160}/gu) ?? [])
        this.emit({
          type: "message_update",
          usage,
          assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: part },
        })
    }
    try {
      let misses = 0
      while (!signal.aborted) {
        let result
        try {
          result = await this.remote.status(
            p.job,
            p.cursor,
            AbortSignal.any([signal, AbortSignal.timeout(8000)]),
          )
          misses = 0
        } catch (err) {
          if (++misses > 3 || signal.aborted) throw err
          await delay(250 * misses, undefined, { signal })
          continue
        }
        for (const e of result.events) {
          if (e.seq <= p.cursor) continue
          if (e.type === "text") delta(e.text)
          if (e.type === "tool-start") {
            tools.set(e.ref!, e.text)
            this.emit({ type: "tool_execution_start", toolCallId: e.ref, toolName: e.text, args: {} })
          }
          if (e.type === "tool-end")
            this.emit({
              type: "tool_execution_end",
              toolCallId: e.ref,
              toolName: tools.get(e.ref!) ?? "tool",
              result: { content: [{ type: "text", text: e.text }] },
              isError: !["success", "empty"].includes(e.text),
            })
          p.cursor = e.seq
          this.save()
        }
        if (terminal.has(result.state) || result.state === "needs-owner") {
          if (!text && result.state !== "cancelled" && !p.cursor) delta(result.text ?? result.progress)
          if (result.text && signal.aborted === false) text = result.text
          stop = result.state === "cancelled" ? "aborted" : result.state === "failed" ? "error" : "stop"
          clear = true
          break
        }
        await delay(150, undefined, { signal })
      }
    } catch {
      if (!signal.aborted) {
        stop = "error"
        if (!text) delta("Connection interrupted. The request is saved.")
      }
    }
    if (signal.aborted) {
      stop = "aborted"
      clear = true
    }
    const message = this.assistant(text, stop)
    if (clear) {
      if (stop !== "aborted") s.count += 2
      s.last = p.job
      s.pending = s.queue.shift()
    }
    this.save()
    this.active = undefined
    this.activeJob = undefined
    this.emit({ type: "message_end", message })
    this.emit({ type: "turn_end", message, toolResults: [] })
    this.emit({ type: "agent_end", messages: [message], willRetry: false })
    this.emit({ type: "agent_settled", aborted: stop === "aborted" })
    return clear
  }
}
