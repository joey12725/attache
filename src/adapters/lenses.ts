import { z } from "zod"
import { key, requireThat } from "../core/util.ts"
import type { MemoryStore } from "./memory-store.ts"

const stamp = z.iso.datetime({ offset: true }).transform((s) => Date.parse(s))
const id = z.int().positive()
const subject = z.string().trim().min(1).max(240)
const record = z.object({ schema: z.string(), value: z.record(z.string(), z.unknown()) }).strict()
const projection = z.object({
  id,
  table_name: z.string(),
  version: id,
  row_status: z.literal("active"),
  superseded_by: z.null(),
  generated: z.literal(true),
  unsupported: z.literal(false),
  confidence: z.number().min(0).max(1),
  source_message_ids: z.array(id).min(1).max(500),
  created_at: stamp,
  updated_at: stamp,
  subject,
  record,
  data: z.object({ subject, record }).strict(),
})
export type Family = "wave" | "contact" | "guest" | "hours" | "list"

// The memory store reserves id, version, confidence and several other column
// names. Keep the application's record in a JSON column. Validate the
// current projection against its stored data before using any field.
export function projectRow(name: string, family: Family, raw: unknown) {
  const r = projection.parse(raw)
  requireThat(
    r.table_name === name &&
      r.record.schema === family + ".v1" &&
      r.subject === r.data.subject &&
      key(r.record) === key(r.data.record) &&
      r.created_at <= r.updated_at &&
      new Set(r.source_message_ids).size === r.source_message_ids.length &&
      (family === "wave" || r.confidence >= 0.9),
    "partial",
  )
  return {
    id: r.id,
    version: r.version,
    subject: r.subject,
    available: r.updated_at,
    confidence: r.confidence,
    sources: r.source_message_ids,
    value: r.record.value,
  }
}
export async function readProjection(
  tl: Pick<MemoryStore, "lens">,
  name: string,
  family: Family,
  signal: AbortSignal,
) {
  const page = await tl.lens(name, 100, signal)
  requireThat(page.row_count === page.rows.length && page.rows.length <= 100, "partial")
  const rows = page.rows.map((row) => projectRow(name, family, row))
  requireThat(
    new Set(rows.map((r) => r.id)).size === rows.length &&
      new Set(rows.map((r) => r.subject)).size === rows.length,
    "partial",
  )
  return rows
}
