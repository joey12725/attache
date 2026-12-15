import type { Coverage } from "../reports/output.ts"
import type { Story } from "../reports/compiler.ts"
import { dateAt, hour, instant, key, offsetDate, requireThat } from "../core/util.ts"
import type { PersonalRecords, Series } from "./personal.ts"

export const wellnessInputs: Series[] = ["readiness", "sleep", "weight"]
export const wellnessID = "personal-health"
export function hasWellness(sources: Series[]) {
  return wellnessInputs.every((x) => sources.includes(x))
}

// One local calendar week. Compare the latest reading of the first
// calendar day with the last reading. Never fill gaps or combine units.
export async function wellness(
  records: PersonalRecords,
  q: Coverage,
  zone: string,
  signal: AbortSignal,
): Promise<Story> {
  requireThat(hasWellness(records.config.sources), "missing-capability")
  const fromDate = offsetDate(q.date, -6)
  const start = instant(fromDate, "00:00", zone)
  const [daily, sessions, weights] = await Promise.all(
    wellnessInputs.map((source) =>
      records.read(
        {
          source,
          from: source === "weight" ? start : q.through - 36 * hour,
          knownBy: q.through,
          limit: 50,
        },
        signal,
      ),
    ),
  )
  requireThat(
    [daily, sessions, weights].every((x) => x.state === "fresh"),
    "partial",
  )
  const today = daily.rows.filter((x) => x.values.day === q.date)
  const main = sessions.rows.filter(
    (x) => x.values.day === q.date && x.values.main_sleep === true && x.values.sleep_type !== "deleted",
  )
  requireThat(today.length === 1 && main.length === 1, "partial")
  const readiness = today[0],
    sleep = main[0]
  const readings = weights.rows.toSorted((a, b) => b.observed - a.observed)
  const latest = readings[0],
    first = readings.find((r) => dateAt(r.observed, zone) === fromDate)
  requireThat(
    first && latest && latest.ageMs <= 36 * hour && first.values.weight_unit === latest.values.weight_unit,
    "partial",
  )
  const rows = [first, latest, sleep, readiness]
  requireThat(
    rows.every((x) => x.observed <= x.known && x.known <= q.through),
    "partial",
  )
  const seconds = sleep.values.total_sleep_s,
    score = readiness.values.readiness_score
  requireThat(
    typeof score === "number" && typeof seconds === "number" && seconds > 0 && seconds <= 86400,
    "partial",
  )
  const minutes = Math.round(seconds / 60)
  const unit = String(latest.values.weight_unit)
  const delta = Number((Number(latest.values.weight) - Number(first.values.weight)).toFixed(1))
  const trend = delta === 0 ? "unchanged" : (delta > 0 ? "up " : "down ") + Math.abs(delta) + " " + unit
  const card =
    "Sleep " +
    Math.floor(minutes / 60) +
    "h " +
    (minutes % 60) +
    "m. Readiness " +
    score +
    "/100. Weight " +
    trend +
    " across the last seven days."
  return {
    ref: key(...rows.map((r) => r.ref)),
    source: wellnessID,
    section: "today",
    subject: "daily-health-" + q.date,
    card,
    facts: { minutes, score, delta, unit },
    priority: 58,
    kind: "health",
    observed: Math.max(...rows.map((r) => r.observed)),
    known: Math.max(...rows.map((r) => r.known)),
    rev: Math.max(...rows.map((r) => r.version)),
    health: {
      sleepAt: sleep.observed,
      readinessAt: readiness.observed,
      latestWeight: latest.observed,
      trendDays: 7,
    },
  }
}
