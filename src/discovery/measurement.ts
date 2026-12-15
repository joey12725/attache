import type { DatabaseSync } from "node:sqlite"
import { day, requireThat } from "../core/util.ts"

type Row = {
  id: string
  anchor: string
  at: number
  kind: string
  sample?: string
  slot?: number
  budget?: number
  wait?: number
  until?: number
  lead?: number
  cost?: string
}
const percentile = (samples: number[], p: number) =>
  samples.length ? [...samples].sort((a, b) => a - b)[Math.ceil(samples.length * p) - 1] : null
const duration = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0
const sample = (row: Row) => row.slot === 0 || row.slot === 1
function counts() {
  return {
    ready: 0,
    lookups: 0,
    freshWhenAsked: 0,
    delivered: 0,
    staleAtUse: 0,
    expiredUnused: 0,
    inWindow: 0,
    unverified: 0,
  }
}

// Read one consistent snapshot. The SELECT cannot return a question, source
// identity, answer, session or message. Only aggregates leave this module.
export function forecastReport(db: DatabaseSync, now: number, days = 7) {
  requireThat(Number.isSafeInteger(now) && now > 0 && Number.isInteger(days) && days >= 1 && days <= 14)
  const since = now - days * day
  const records = db
    .prepare(
      `SELECT id,scope AS anchor,coalesce(json_extract(data,'$.measured'),updated) AS at,
    json_extract(data,'$.name') AS kind,json_extract(data,'$.sample') AS sample,
    json_extract(data,'$.slot') AS slot,json_extract(data,'$.budget') AS budget,
    json_extract(data,'$.waitMs') AS wait,json_extract(data,'$.until') AS until,
    json_extract(data,'$.leadMs') AS lead,json_extract(data,'$.cost') AS cost
    FROM checkpoint WHERE bucket='metric' AND updated>=? AND updated<=?
    AND json_extract(data,'$.name') IN ('forecast-origin','forecast-ready','forecast-hit',
      'forecast-stale','forecast-used','forecast-dropped') ORDER BY seq`,
    )
    .all(since, now) as Row[]
  const origins = new Map<string, Row>(),
    lookups = new Map<string, Row>(),
    deliveries = new Map<string, Row>()
  const ambiguous = new Set<string>(),
    ready = new Map<string, Row>()
  const events = (table: Map<string, Row>, r: Row) => {
    if (!r.sample || !sample(r)) return
    if (table.has(r.sample)) ambiguous.add(r.sample)
    else table.set(r.sample, r)
  }
  for (const r of records) {
    if (r.kind === "forecast-origin" && [0, 1, 2].includes(r.budget!) && duration(r.wait))
      origins.set(r.anchor, r)
    if (
      r.kind === "forecast-ready" &&
      sample(r) &&
      duration(r.until) &&
      r.until > r.at &&
      ["cache", "lookup"].includes(r.cost!)
    )
      ready.set(r.id, r)
    if (["forecast-stale", "forecast-hit"].includes(r.kind)) events(lookups, r)
    if (r.kind === "forecast-used") events(deliveries, r)
  }
  const tally = (limit: number) => {
    const subset = new Map([...origins].filter(([, r]) => r.budget === limit))
    if (!subset.size) return
    const started = new Set<string>(),
      first = counts(),
      second = counts()
    const waits = Array.from(subset.values(), (v) => v.wait!),
      leads: number[] = []
    let invalid = 0
    const dropped = records.filter((r) => r.kind === "forecast-dropped" && subset.has(r.anchor)).length
    for (const r of ready.values()) {
      const origin = subset.get(r.anchor)
      if (!origin) continue
      const seen = lookups.get(r.id),
        used = deliveries.get(r.id)
      if (
        ambiguous.has(r.id) ||
        origin.at > r.at ||
        r.slot! >= limit ||
        (seen && (seen.at < r.at || seen.slot !== r.slot)) ||
        (used &&
          (used.slot !== r.slot ||
            !duration(used.lead) ||
            !seen ||
            seen.kind !== "forecast-hit" ||
            used.at < seen.at ||
            used.lead > seen.at - r.at)) ||
        (seen?.kind === "forecast-hit" && seen.at >= r.until!)
      ) {
        invalid++
        continue
      }
      const t = r.slot ? second : first
      started.add(r.anchor)
      t.ready++
      if (r.cost === "lookup") t.lookups++
      if (seen?.kind === "forecast-stale") t.staleAtUse++
      else if (seen) {
        t.freshWhenAsked++
        if (used) {
          t.delivered++
          leads.push(used.lead!)
        } else t.unverified++
      } else if (r.until! <= now) t.expiredUnused++
      else t.inWindow++
    }
    const delivered = first.delivered + second.delivered
    return {
      budget: limit,
      ownerTurns: subset.size,
      originsWithReadyAnswers: started.size,
      first,
      second,
      dropped,
      invalid,
      verifiedPer100Turns: Math.round((delivered * 10000) / subset.size) / 100,
      medianLeadMs: percentile(leads, 0.5),
      medianTurnMs: percentile(waits, 0.5),
      p95TurnMs: percentile(waits, 0.95),
    }
  }
  return {
    days,
    ownerTurns: origins.size,
    byBudget: [0, 1, 2].flatMap((n) => {
      const row = tally(n)
      return row ? [row] : []
    }),
  }
}
