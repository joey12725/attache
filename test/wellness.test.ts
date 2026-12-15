import { test } from "node:test"
import assert from "node:assert/strict"
import { PersonalRecords, type Series } from "../src/adapters/personal.ts"
import { wellness, wellnessID, wellnessInputs } from "../src/adapters/wellness.ts"
import { Http } from "../src/adapters/http.ts"
import { MemoryStore } from "../src/adapters/memory-store.ts"
import { BriefSources } from "../src/adapters/briefs.ts"
import type { Composio } from "../src/adapters/communication.ts"
import { ManualClock, hour, instant, iso, day, offsetDate, minute } from "../src/core/util.ts"
import { parseSite } from "../src/ops/site.ts"
import { exampleSite } from "../src/fixture/site.ts"

const zone = "America/Menominee"
function example(date = "2026-12-14") {
  const clock = new ManualClock(instant(date, "06:00", zone)),
    now = clock.now()
  const q = { from: now - day, through: now, date, windows: {} },
    signal = new AbortController().signal
  const sample = (name: string, happened: number, values: Record<string, unknown>) => ({
    external_id: name,
    version: 1,
    ingested_at: iso(now - minute),
    happened_at: iso(happened),
    fields: values,
  })
  const input: Record<string, ReturnType<typeof sample>[]> = {
    "health.oura.daily": [sample("score", now - 6 * hour, { day: date, readiness_score: 79 })],
    "health.oura.sleep": [
      sample("nap", now - hour, { day: date, total_sleep_s: 1800, main_sleep: false }),
      sample("night", now - 9 * hour, {
        day: date,
        total_sleep_s: 27000,
        main_sleep: true,
        sleep_type: "long_sleep",
      }),
    ],
    "health.weight": [
      sample("latest", now - hour, { weight: 155.6, weight_unit: "lb" }),
      sample("early", instant(offsetDate(date, -6), "00:01", zone), { weight: 156.1, weight_unit: "lb" }),
    ],
  }
  const db = new Http("https://fixture.invalid", undefined, async (_url, opts) => {
    const { statement } = JSON.parse(String(opts.body))
    const channel = statement.match(/channel='([^']+)'/)![1]
    return Response.json({ rows: input[channel].map((row) => ({ ...row, channel })) })
  })
  const records = new PersonalRecords({ sources: wellnessInputs }, db, db, clock)
  const calendar = {
    clock,
    calendar: async () => ({ complete: true, checked: now, events: [] }),
  } as unknown as Composio
  const sources = new BriefSources(new MemoryStore(db, db), calendar, zone, { inputs: [], health: records })
  return { records, input, q, sources, signal, now, read: () => wellness(records, q, zone, signal) }
}

test("the owner can enable one concise line from the main sleep, readiness and a measured local week, including DST", async () => {
  for (const date of ["2026-12-14", "2027-03-16", "2027-11-09"]) {
    const { read, q, sources, signal } = example(date)
    const card = await read()
    assert.equal(card.card, "Sleep 7h 30m. Readiness 79/100. Weight down 0.5 lb across the last seven days.")
    assert.equal(card.shared, undefined)
    const result = await sources.gather(q, signal)
    assert.equal(result.entries.filter((e) => e.kind === "health").length, 1)
    assert.equal(result.feeds.find((f) => f.id === wellnessID)?.state, "fresh")
  }
})

test("only main sleep counts, no mixed units, misleading past dates, partial data or duplicate sessions", async () => {
  for (const defect of [
    "only nap",
    "mixed",
    "old date",
    "missing score",
    "two nights",
    "stale",
    "missing start",
    "future",
  ]) {
    const { q, sources, input, signal, now } = example()
    const weights = input["health.weight"],
      sleep = input["health.oura.sleep"],
      daily = input["health.oura.daily"]
    if (defect === "only nap") sleep.pop()
    if (defect === "mixed") weights[0].fields.weight_unit = "kg"
    if (defect === "old date") daily[0].fields.day = offsetDate(q.date, -1)
    if (defect === "missing score") delete daily[0].fields.readiness_score
    if (defect === "two nights") sleep.push({ ...sleep[1], external_id: "other" })
    if (defect === "stale") weights[0].happened_at = iso(now - 37 * hour)
    if (defect === "missing start") weights.pop()
    if (defect === "future") weights[0].ingested_at = iso(now + hour)
    const result = await sources.gather(q, signal)
    assert.ok(!result.entries.some((x) => x.kind === "health"), defect)
    assert.equal(result.feeds.find((f) => f.id === wellnessID)?.state, "unavailable", defect)
  }
})

test("the optional morning health summary is independent from authorization for interactive questions", () => {
  const config = exampleSite()
  const site = (sources: Series[], health?: boolean) =>
    parseSite({ ...config, personal: { sources }, reports: { ...config.reports, health } })
  assert.equal(site(wellnessInputs).reports.health, undefined)
  assert.throws(() => site(["sleep", "weight"], true), /missing-capability/)
  assert.equal(site(wellnessInputs, true).reports.health, true)
})
