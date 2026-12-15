import { readFileSync } from "node:fs"
import { Mutex, requireThat, sha } from "../core/util.ts"
import { desktopCatalog, currentSelection, subscriptionJson, type Selection, type TokenUse } from "./codex.ts"

export async function subscriptionProfile(catalog = desktopCatalog) {
  const selected = await currentSelection(undefined, undefined, catalog)
  const source = (file: string) => sha(readFileSync(new URL(file, import.meta.url)))
  const runner = sha(source("./catalog.ts") + source("./codex.ts") + source("./subscription.ts"))
  return { ...selected, runner, digest: sha(JSON.stringify(["codex-chatgpt", selected, runner])) }
}

// Only the opaque, per-request JSON crosses the boundary. Each request uses
// a new ephemeral context. No file paths, session handles or tool definitions
// are exposed to the CLI. Tools in simulations are described as plain data.
export async function openModel(
  policy: string,
  profile?: Awaited<ReturnType<typeof subscriptionProfile>>,
  catalog = desktopCatalog,
) {
  const ready = profile ?? (await subscriptionProfile(catalog))
  const stats = { calls: 0, incomplete: 0, input: 0, output: 0, cached: 0 }
  const stop = new AbortController(),
    serial = new Mutex()
  const run = async (
    visible: unknown,
    schema: Record<string, unknown>,
    signal?: AbortSignal,
    maxTokens?: number,
    chosen?: Selection,
    meter?: (usage: TokenUse) => void,
  ) => {
    const active = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal
    return serial.with("codex", async () => {
      active.throwIfAborted()
      stats.calls++
      try {
        const { data, tokens, model } = await subscriptionJson(
          policy,
          visible,
          schema,
          chosen ?? ready,
          active,
          maxTokens,
          undefined,
          catalog,
        )
        stats.input += tokens.input
        stats.output += tokens.output
        stats.cached += tokens.cached
        meter?.({ ...tokens, selected: model })
        return data
      } catch (error) {
        stats.incomplete++
        throw error
      }
    })
  }
  const rank = async (query: string, documents: string[], signal?: AbortSignal) => {
    if (!documents.length) return []
    requireThat(documents.length <= 64)
    const result = (await run(
      {
        task: "Score the relevance of each document to the query, independently and in the supplied order. Use integer scores from 0 for unrelated to 100 for directly useful evidence. Return one score per document.",
        query,
        documents,
      },
      {
        type: "object",
        properties: {
          scores: {
            type: "array",
            items: { type: "integer", minimum: 0, maximum: 100 },
            minItems: documents.length,
            maxItems: documents.length,
          },
        },
      },
      signal,
      420,
    )) as { scores: number[] }
    return result.scores.map((n) => n / 100)
  }
  return {
    profile: ready,
    run,
    rank,
    stats,
    close: async () => {
      stop.abort()
    },
  }
}
