import { z } from "zod"
import { checkAttribution, CodexProxy, type CodexCatalog } from "./catalog.ts"
import { Http } from "../adapters/http.ts"
import { Fault, requireThat } from "../core/util.ts"
import type { Route } from "./routing.ts"
import type { ToolSchema } from "./context.ts"
export type Call = { id: string; type: "function"; function: { name: string; arguments: string } }
export type ChatMessage = {
  role: "system" | "user" | "assistant" | "tool"
  content: string
  tool_calls?: Call[]
  tool_call_id?: string
}
export type Request = {
  model: string
  route: Route
  messages: ChatMessage[]
  tools: ToolSchema[]
  maxOutput?: number
}
export type Delta =
  | { type: "text"; value: string }
  | { type: "call"; call: Call }
  | { type: "usage"; input: number; output: number; upstream?: string; selected?: string; priority?: string }
  | { type: "stop"; selected?: string; upstream?: string }
export interface Provider {
  catalog?: Pick<CodexCatalog, "resolve" | "list">
  stream(req: Request, signal: AbortSignal): AsyncIterable<Delta>
}
export type Capabilities = {
  tools: boolean
  effort: boolean
  priority: boolean
  usage: boolean
  completionTokens: boolean
}

export async function* sse(body: ReadableStream<Uint8Array>, signal: AbortSignal) {
  const decoder = new TextDecoder(),
    reader = body.getReader()
  let buffer = "",
    pending: string[] = []
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (signal.aborted) throw new Fault("cancelled")
      buffer += decoder.decode(value, { stream: !done })
      requireThat(buffer.length < 2_000_000, "partial")
      if (done) buffer += "\n\n"
      let i
      while ((i = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, i).replace(/\r$/, "")
        buffer = buffer.slice(i + 1)
        if (line.startsWith("data:")) pending.push(line.slice(5).replace(/^ /, ""))
        else if (!line && pending.length) {
          yield pending.join("\n")
          pending = []
        }
      }
      if (done) return
    }
  } finally {
    await reader.cancel()
  }
}
const fragment = z.object({
  model: z.string().optional(),
  service_tier: z.string().nullable().optional(),
  usage: z.object({ prompt_tokens: z.int(), completion_tokens: z.int() }).nullable().optional(),
  choices: z.array(
    z.object({
      index: z.int().optional(),
      finish_reason: z.string().nullable().optional(),
      delta: z.object({
        content: z.string().nullable().optional(),
        tool_calls: z
          .array(
            z.object({
              index: z.int().nonnegative(),
              id: z.string().optional(),
              function: z
                .object({ name: z.string().optional(), arguments: z.string().optional() })
                .optional(),
            }),
          )
          .optional(),
      }),
    }),
  ),
})
export class Compatible implements Provider {
  client: Http
  catalog?: Pick<CodexCatalog, "resolve" | "list">
  capabilities: Capabilities
  constructor(
    client: Http,
    capabilities: Capabilities = {
      tools: true,
      effort: false,
      priority: false,
      usage: true,
      completionTokens: false,
    },
  ) {
    this.client = client
    if (client instanceof CodexProxy) this.catalog = client.catalog
    this.capabilities = capabilities
  }
  async *stream(req: Request, signal: AbortSignal): AsyncGenerator<Delta> {
    const caps = this.capabilities
    const body = {
      model: req.model,
      messages: req.messages,
      stream: true,
      tools: caps.tools && req.tools.length ? req.tools : undefined,
      reasoning_effort: caps.effort ? req.route.effort : undefined,
      service_tier: caps.priority && req.route.priority ? "priority" : undefined,
      stream_options: caps.usage ? { include_usage: true } : undefined,
      [caps.completionTokens ? "max_completion_tokens" : "max_tokens"]: req.maxOutput,
    }
    let selected: string | undefined
    const response = await this.client.request("chat/completions", {
      onModel: (model) => {
        selected = model
      },
      signal,
      body,
      headers: { accept: "text/event-stream" },
    })
    requireThat(
      response.body && response.headers.get("content-type")?.includes("text/event-stream"),
      "partial",
    )
    const calls = new Map<number, Call>()
    let finish: string | undefined,
      ended = false,
      chars = 0,
      upstream: string | undefined
    for await (const data of sse(response.body, signal)) {
      if (data === "[DONE]") {
        ended = true
        break
      }
      const parsed = fragment.safeParse(JSON.parse(data))
      requireThat(parsed.success, "partial")
      const chunk = parsed.data
      if (selected && this.client instanceof CodexProxy)
        checkAttribution(selected, chunk.model, this.client.catalog)
      upstream = chunk.model ?? upstream
      if (chunk.usage)
        yield {
          type: "usage",
          input: chunk.usage.prompt_tokens,
          output: chunk.usage.completion_tokens,
          upstream,
          ...(selected ? { selected } : {}),
          priority: chunk.service_tier ?? undefined,
        }
      for (const choice of chunk.choices) {
        if (choice.index && choice.index !== 0) continue
        const { delta } = choice
        chars += JSON.stringify(delta).length
        requireThat(chars <= 4_000_000 && !finish, "partial")
        if (delta.content) yield { type: "text", value: delta.content }
        for (const part of delta.tool_calls ?? []) {
          const c: Call = calls.get(part.index) ?? {
            id: "",
            type: "function",
            function: { name: "", arguments: "" },
          }
          if (part.id) c.id += part.id
          if (part.function?.name) c.function.name += part.function.name
          if (part.function?.arguments) c.function.arguments += part.function.arguments
          calls.set(part.index, c)
        }
        if (choice.finish_reason) finish = choice.finish_reason
      }
    }
    requireThat(
      ended && finish === (calls.size ? "tool_calls" : "stop"),
      "partial",
      "Provider stream ended early",
    )
    for (const [, c] of [...calls.entries()].sort((a, b) => a[0] - b[0])) {
      requireThat(c.id && c.function.name && c.function.arguments.length <= 100_000, "partial")
      yield { type: "call", call: c }
    }
    yield { type: "stop", ...(selected ? { selected, upstream } : {}) }
  }
}
export class Deterministic implements Provider {
  respond: (r: Request) => Delta[] | Promise<Delta[]>
  calls = 0
  constructor(respond: Deterministic["respond"]) {
    this.respond = respond
  }
  async *stream(r: Request, s: AbortSignal) {
    this.calls++
    for (const event of await this.respond(r)) {
      if (s.aborted) throw new Fault("cancelled")
      yield event
    }
  }
}
