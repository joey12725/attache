import { z } from "zod"
import { Fault, requireThat } from "../../core/util.ts"
import { Http, type SecretSource } from "../../adapters/http.ts"
import { McpClient } from "../../adapters/mcp.ts"

// Composio Connect over MCP, read-only, for the morning report. The consumer
// key goes in the x-consumer-api-key header. Every call names its connected
// account, so a missing account can never fall through to a default one.
// Only allowlisted read tools can be executed from here.
export const readTools = new Set([
  "GOOGLECALENDAR_LIST_CALENDARS",
  "GOOGLECALENDAR_EVENTS_LIST",
  "GMAIL_FETCH_EMAILS",
  "SPOTIFY_GET_USER_S_TOP_ARTISTS",
  "SPOTIFY_GET_RECENTLY_PLAYED_TRACKS",
])
export type Call = { tool: string; account: string; args: Record<string, unknown> }
export type Outcome = { ok: true; data: Record<string, unknown> } | { ok: false; error: string }
const reply = z.object({
  successful: z.boolean(),
  data: z
    .object({
      results: z
        .array(
          z
            .object({
              response: z
                .object({
                  successful: z.boolean(),
                  data: z.unknown().optional(),
                  error: z.unknown().optional(),
                })
                .passthrough(),
            })
            .passthrough(),
        )
        .optional(),
    })
    .passthrough()
    .nullish(),
  error: z.unknown().optional(),
})

// Results come back in request order. A failed tool is an outcome, not a throw,
// so one dark account never hides the others.
export function outcomes(text: string, expected: number): Outcome[] {
  const parsed = reply.safeParse(JSON.parse(text))
  requireThat(parsed.success, "partial", "Unexpected Composio reply")
  const results = parsed.data.data?.results ?? []
  requireThat(parsed.data.successful || results.length, "unavailable", "Composio call failed")
  requireThat(results.length === expected, "partial", "Composio result count mismatch")
  return results.map((r): Outcome => {
    const data = r.response.data
    // A large result comes back only as a lossy preview. Callers page smaller instead.
    if (!data && r.response.data_preview !== undefined) return { ok: false, error: "preview only" }
    if (!r.response.successful || !data || typeof data !== "object" || Array.isArray(data))
      return { ok: false, error: String(r.response.error ?? "tool failed").slice(0, 160) }
    return { ok: true, data: data as Record<string, unknown> }
  })
}

export class ComposioConnect {
  client: McpClient
  constructor(key: SecretSource, base = "https://connect.composio.dev/mcp", fetcher?: typeof fetch) {
    this.client = new McpClient(
      new Http(base, async (signal) => ({ "x-consumer-api-key": await key("composio", signal) }), fetcher),
    )
  }
  async run(calls: Call[], signal: AbortSignal): Promise<Outcome[]> {
    requireThat(calls.length > 0 && calls.length <= 50, "bad-input")
    for (const c of calls)
      if (!readTools.has(c.tool) || !c.account) throw new Fault("auth", "Not a morning read: " + c.tool)
    const r = await this.client.call(
      "COMPOSIO_MULTI_EXECUTE_TOOL",
      {
        // Large lists come back inline. Never park them in the remote workbench.
        sync_response_to_workbench: false,
        thought: "Read-only morning report collection.",
        tools: calls.map((c) => ({ tool_slug: c.tool, account: c.account, arguments: c.args })),
      },
      signal,
      3_500_000,
    )
    return outcomes(r.text, calls.length)
  }
}
