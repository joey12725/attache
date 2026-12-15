import { z } from "zod"
import { dateAt, day, iso, key, requireThat, sensitive, type Clock } from "../core/util.ts"
import { amount, currency, minor } from "./funds.ts"
import type { Http } from "./http.ts"

const at = z.iso
  .datetime({ offset: true })
  .transform((x) => Date.parse(x))
  .pipe(z.int().positive())
const source = z.object({
  id: z.int().positive(),
  external_id: z.string().min(1),
  version: z.int().positive(),
  ingested_at: at,
  happened_at: at,
  account: z.string().min(1),
  currency,
  state: z.enum(["posted", "pending", "dropped"]),
  payee: z.string().max(300).nullable(),
  amount,
  posted: at.nullable(),
  time_source: z.enum(["transacted_at", "posted", "balance_date"]),
})
export type Entry = {
  ref: string
  account: string
  payee?: string
  currency: string
  minor: number
  state: "posted" | "pending"
  date: number
  posted?: number
  known: number
  approximate: boolean
}
export type Activity = { rows: Entry[]; from: number; through: number; partial: boolean }
export type ActivityPort = (signal: AbortSignal) => Promise<Activity>
function merchant(raw: string | null) {
  if (!raw || sensitive(raw) || /[\p{Cc}\p{Cf}<>@#]|https?:|www\.|[\[\]*_`~|\\]/iu.test(raw)) return
  const name = raw.normalize("NFC").trim().replace(/\s+/g, " ")
  if (!name || name.length > 90 || /\d{4,}/.test(name)) return
  return name
}

// SimpleFIN pending rows may be posted or withdrawn under a newer revision.
// Never count both versions. Omit raw descriptions, balances, accounts and
// memos from the private result. No statement can be supplied by a model.
export function activity(reader: Http, clock: Clock): ActivityPort {
  return async (signal) => {
    const through = clock.now(),
      from = through - 120 * day,
      asOf = iso(through)
    const statement = `SELECT id,external_id,version,ingested_at,happened_at,thread_external_id AS account,
      fields->>'currency' AS currency,fields->>'state' AS state,fields->>'payee' AS payee,
      fields->>'amount' AS amount,fields->>'posted_at' AS posted,fields->>'time_source' AS time_source
      FROM api.message_versions AS v WHERE channel='simplefin.transactions'
      AND happened_at>='${iso(from)}' AND happened_at<='${asOf}' AND ingested_at<='${asOf}'
      AND NOT EXISTS (SELECT 1 FROM api.message_versions AS m WHERE m.channel=v.channel
        AND m.external_id=v.external_id AND m.version>v.version AND m.ingested_at<='${asOf}')
      ORDER BY happened_at DESC,ingested_at DESC,id DESC LIMIT 2001`
    const data = await reader.json(
      "v1/sql",
      { signal, body: { statement, row_cap: 2001 } },
      z.object({ rows: z.array(z.unknown()).max(2001), truncated: z.boolean().optional() }),
    )
    const ids = new Set<string>(),
      rows: Entry[] = []
    let partial = !!data.truncated || data.rows.length > 2000
    for (const item of data.rows.slice(0, 2000)) {
      const parsed = source.safeParse(item)
      if (!parsed.success) {
        partial = true
        continue
      }
      const r = parsed.data
      requireThat(
        !ids.has(r.external_id) &&
          r.happened_at <= through &&
          r.happened_at >= from &&
          r.ingested_at <= through,
        "partial",
      )
      ids.add(r.external_id)
      if (r.state === "dropped") continue
      if (r.state === "posted" && (!r.posted || r.posted > through || r.time_source === "balance_date")) {
        partial = true
        continue
      }
      let units: number
      try {
        units = minor(r.amount, r.currency)
      } catch {
        partial = true
        continue
      }
      rows.push({
        ref: key("simplefin.transactions", r.external_id, r.version),
        account: key(r.account),
        state: r.state,
        currency: r.currency,
        minor: units,
        payee: merchant(r.payee),
        date: r.happened_at,
        known: r.ingested_at,
        posted: r.state === "posted" ? r.posted! : undefined,
        approximate: r.time_source === "balance_date",
      })
    }
    return { rows: rows.sort((a, b) => b.date - a.date), through, from, partial }
  }
}

export type Recurring = {
  interval: "weekly" | "monthly"
  entries: Entry[]
  latest: Entry
  prior: number
  change: number
}
export function recurring(report: Activity, zone: string): Recurring[] {
  requireThat(!report.partial, "partial")
  const groups = new Map<string, Entry[]>(),
    seen = new Set<string>()
  for (const r of report.rows) {
    requireThat(
      !seen.has(r.ref) && r.date >= report.from && r.date <= report.through && r.known <= report.through,
      "partial",
    )
    seen.add(r.ref)
    if (
      !r.payee ||
      r.approximate ||
      r.state !== "posted" ||
      !r.posted ||
      r.posted > report.through ||
      r.minor === 0
    )
      continue
    const id = key(r.account, r.payee.toLowerCase(), r.currency)
    const bucket = groups.get(id) ?? []
    bucket.push(r)
    groups.set(id, bucket)
  }
  const matches: Recurring[] = []
  const localDay = (e: Entry) => Date.parse(dateAt(e.posted!, zone)) / day
  for (const rows of groups.values()) {
    rows.sort((a, b) => b.posted! - a.posted!)
    const [latest, previous] = rows
    if (rows.length < 3 || latest.minor >= 0 || previous.minor >= 0) continue
    for (const interval of ["monthly", "weekly"] as const) {
      const [low, high, count] = interval === "weekly" ? [6, 8, 4] : [26, 35, 3]
      if (report.through - latest.posted! > (high + 3) * day) continue
      const entries = [latest]
      for (let i = 1; i < rows.length; i++) {
        const gap = localDay(rows[i - 1]) - localDay(rows[i])
        if (gap < low || gap > high || rows[i].minor !== previous.minor) break
        entries.push(rows[i])
      }
      if (entries.length < count) continue
      matches.push({
        interval,
        entries,
        latest,
        prior: -previous.minor,
        change: previous.minor - latest.minor,
      })
      break
    }
  }
  return matches.sort(
    (a, b) => Number(!!b.change) - Number(!!a.change) || b.latest.posted! - a.latest.posted!,
  )
}
