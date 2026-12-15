import { z } from "zod"
import { iso, requireThat } from "../core/util.ts"
import type { T3Port } from "./t3.ts"
import type { T3Thread } from "../work/proactive.ts"

// Recent T3 Code threads, used to avoid proactive work the owner is already doing
// in T3. Only titles, projects and times are read, never thread content.
export interface T3History {
  recent(since: number, until: number, signal: AbortSignal): Promise<T3Thread[]>
}

const listed = z.object({
  threads: z
    .array(
      z
        .object({
          id: z.string().optional(),
          threadId: z.string().optional(),
          title: z.string().nullish(),
          projectId: z.string().nullish(),
          createdAt: z.string().nullish(),
          updatedAt: z.string().nullish(),
          archivedAt: z.string().nullish(),
          deletedAt: z.string().nullish(),
        })
        .passthrough(),
    )
    .max(5000),
})
/** Through the installed t3-bridge. The read-model method is configurable
 * because it must match the bridge revision actually installed. */
export function bridgeHistory(port: T3Port, device: string, method = "orchestration.getSnapshot"): T3History {
  return {
    async recent(since, until, signal) {
      const raw = await port.call("t3_call", { machine: device, method, payload: {} }, signal)
      const data = listed.parse(raw && typeof raw === "object" && "snapshot" in raw ? raw.snapshot : raw)
      return data.threads
        .filter((t) => t.title && !t.deletedAt)
        .map((t) => ({
          id: t.threadId ?? t.id ?? "",
          title: t.title!,
          project: t.projectId ?? undefined,
          at: Date.parse(t.updatedAt ?? t.createdAt ?? ""), // last activity, so a long-running thread still counts
        }))
        .filter((t) => t.id && Number.isFinite(t.at) && t.at >= since && t.at <= until)
    },
  }
}

type Sql = { sql(statement: string, signal: AbortSignal): Promise<Record<string, unknown>[]> }
/** Through the memory store's copy of T3 thread metadata (channel t3code.threads).
 * Owner-started threads only. Constant query shape with formatted instants. */
export function memoryHistory(memory: Sql): T3History {
  return {
    async recent(since, until, signal) {
      requireThat(since < until && until - since <= 400 * 86_400_000, "bad-input")
      const out: T3Thread[] = []
      let after = 0
      for (let page = 0; page < 40; page++) {
        const rows = await memory.sql(
          `SELECT id, external_id, happened_at, fields->>'title' AS title, fields->>'project' AS project FROM api.messages WHERE channel='t3code.threads' AND happened_at >= '${iso(since)}' AND happened_at <= '${iso(until)}' AND coalesce(fields->>'is_subagent','false') <> 'true' AND coalesce(fields->>'deleted','false') <> 'true' AND id > ${after} ORDER BY id LIMIT 100`,
          signal,
        )
        for (const r of rows) {
          const at = Date.parse(String(r.happened_at))
          if (typeof r.title === "string" && r.title && Number.isFinite(at))
            out.push({
              id: String(r.external_id),
              title: r.title,
              at,
              project: typeof r.project === "string" ? r.project : undefined,
            })
        }
        if (rows.length < 100) break
        after = Number(rows.at(-1)!.id)
        requireThat(Number.isSafeInteger(after) && after > 0, "partial")
      }
      return out
    },
  }
}
