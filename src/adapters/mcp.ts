import { z } from "zod"
import { excerpt, Fault, redact, requireThat } from "../core/util.ts"
import { readBytes, type Http } from "./http.ts"

// A minimal client for an MCP server over streamable HTTP (JSON-RPC 2.0).
// It handles both a plain JSON reply and a single-event SSE reply, and keeps
// the session id when the server issues one. Only tools/list and tools/call.
const rpc = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.number(), z.string()]).nullish(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string() }).passthrough().optional(),
})
export const mcpTool = z
  .object({
    name: z.string(),
    description: z.string().optional(),
    inputSchema: z.record(z.string(), z.unknown()).optional(),
    annotations: z
      .object({ readOnlyHint: z.boolean().optional(), destructiveHint: z.boolean().optional() })
      .passthrough()
      .optional(),
  })
  .passthrough()
export type McpTool = z.infer<typeof mcpTool>
const callResult = z
  .object({
    content: z.array(z.object({ type: z.string(), text: z.string().optional() }).passthrough()).default([]),
    isError: z.boolean().optional(),
    structuredContent: z.unknown().optional(),
  })
  .passthrough()
export class McpClient {
  api: Http
  path: string
  session?: string
  ready?: Promise<void>
  seq = 0
  constructor(api: Http, path = "") {
    this.api = api
    this.path = path
  }
  private async send(method: string, params: unknown, signal: AbortSignal, notify = false) {
    const r = await this.api.request(this.path, {
      method: "POST",
      signal,
      body: { jsonrpc: "2.0", ...(notify ? {} : { id: ++this.seq }), method, params },
      headers: {
        accept: "application/json, text/event-stream",
        ...(this.session ? { "mcp-session-id": this.session } : {}),
      },
    })
    this.session = r.headers.get("mcp-session-id") ?? this.session
    const body = (await readBytes(r, 4_000_000)).toString("utf8")
    if (notify) return undefined
    const type = r.headers.get("content-type") ?? ""
    const text = type.includes("text/event-stream")
      ? body
          .split(/\r?\n/)
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trim())
          .filter(Boolean)
          .at(-1)
      : body
    requireThat(text, "partial", "Empty MCP reply")
    const parsed = rpc.safeParse(JSON.parse(text))
    requireThat(parsed.success, "partial", "Invalid MCP reply")
    if (parsed.data.error) throw new Fault("unavailable", excerpt(redact(parsed.data.error.message), 200))
    return parsed.data.result
  }
  initialize(signal: AbortSignal) {
    this.ready ??= (async () => {
      await this.send(
        "initialize",
        {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "attache-lab", version: "1" },
        },
        signal,
      )
      await this.send("notifications/initialized", {}, signal, true)
    })().catch((err) => {
      this.ready = undefined
      throw err
    })
    return this.ready
  }
  async tools(signal: AbortSignal): Promise<McpTool[]> {
    await this.initialize(signal)
    const r = z
      .object({ tools: z.array(mcpTool).max(500) })
      .safeParse(await this.send("tools/list", {}, signal))
    requireThat(r.success, "partial")
    return r.data.tools
  }
  // `limit` bounds the returned text in bytes. Large read results (a calendar
  // page, a mailbox page) can raise it; the reply itself is capped at 4 MB.
  async call(name: string, args: Record<string, unknown>, signal: AbortSignal, limit = 12_000) {
    await this.initialize(signal)
    const r = callResult.safeParse(await this.send("tools/call", { name, arguments: args }, signal))
    requireThat(r.success, "partial")
    const text = r.data.content
      .map((c) => c.text ?? "")
      .join("\n")
      .trim()
    if (r.data.isError) throw new Fault("unavailable", excerpt(redact(text), 200) || "Tool error")
    return { text: excerpt(redact(text), limit), structured: r.data.structuredContent }
  }
}
