import { iso } from "../../src/core/util.ts"
import type { Family } from "../../src/adapters/lenses.ts"

export function lensRow(name: string, family: Family, value: unknown, at: number, i = 0, source = 301) {
  const subject = "fixture-" + i
  const record = { schema: family + ".v1", value }
  return {
    id: i + 1,
    version: 7,
    table_name: name,
    row_status: "active",
    superseded_by: null,
    generated: true,
    unsupported: false,
    confidence: 1,
    source_message_ids: [source],
    created_at: iso(at),
    updated_at: iso(at),
    subject,
    record,
    data: { subject, record },
  }
}
