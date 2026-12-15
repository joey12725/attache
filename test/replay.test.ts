import { test } from "node:test"
import assert from "node:assert/strict"
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { day, hour, minute } from "../src/core/util.ts"
import { dailyWeek } from "../tools/replay/daily.ts"
import { dailyChecks } from "../tools/replay/daily-checks.ts"
import { exampleWeek } from "../tools/replay/week.ts"
import { exampleChecks } from "../tools/replay/checks.ts"
import { readTimeline, validate } from "../tools/replay/timeline.ts"
import { compareWeeks } from "../tools/replay/run.ts"

const now = Date.parse("2026-12-14T17:00:00Z")
const say = {
  kind: "owner",
  name: "turn",
  conversation: "one",
  text: "What’s on my grocery list?",
  purpose: "request",
  at: now,
}
const end = { kind: "clock", at: now + hour }

test("a simulated week still reaches all independently specified destinations without management turns", async () => {
  const report = await compareWeeks(exampleWeek(), false, exampleChecks())
  assert.equal(report.elapsed, 7 * day)
  assert.deepEqual(report.reduced.failedChecks, [])
  assert.equal(report.clear, true)
  assert.equal(report.original.retained, 15)
  assert.equal(report.reduced.removed, 4)
  assert.equal(report.reduced.restarts, 4)
  assert.equal(report.reduced.counts.messages, 1)
  assert.doesNotMatch(JSON.stringify(report), /table|potluck|Sunday|garage|fixture.invalid/)
})
test("the same wrong result in both trials cannot pass by agreeing with itself", async () => {
  const rows = validate([say, end])
  const r = await compareWeeks(rows, false, [{ kind: "answer", source: "turn", contains: "bananas" }])
  assert.deepEqual(r.changes, [])
  assert.deepEqual(r.original.failedChecks, [1])
  assert.deepEqual(r.reduced.failedChecks, [1])
  assert.equal(r.clear, false)
})
test("removing an incorrectly tagged genuine permission exposes a changed external state", async () => {
  const rows = validate([
    { ...say, text: "Draft a text to Example: See you at four." },
    { ...say, purpose: "redundant-approval", name: "follow-up", text: "Send it.", at: now + minute },
    end,
  ])
  const result = await compareWeeks(rows)
  assert.equal(result.clear, false)
  assert.equal(result.original.counts.messages, 1)
  assert.equal(result.reduced.counts.messages, 0)
  assert.deepEqual(result.changes, ["messages"])
})
test("a later busy interval cannot change an earlier choice but wins during commitment", async () => {
  const opening = { ...say, text: "Plan a hike tomorrow morning for 45 minutes" }
  const choose = {
    ...say,
    at: now + 2 * minute,
    name: "choose",
    purpose: "permission",
    text: "Put the first one on my calendar.",
  }
  const busy = {
    kind: "busy",
    at: now + minute,
    start: Date.parse("2026-12-15T14:00:00Z"),
    end: Date.parse("2026-12-15T15:00:00Z"),
    title: "New private hold",
    confirmed: false,
  }
  const a = await compareWeeks(validate([opening, choose, end]))
  const b = await compareWeeks(validate([opening, busy, choose, end]))
  assert.equal(a.clear, true)
  assert.equal(b.reduced.counts.calendar, 0)
  assert.equal(b.reduced.findings.failed, 1)
  assert.equal(b.clear, false)
})
test("the final horizon includes unfinished work and promises even on an otherwise quiet day", async () => {
  const r = await compareWeeks(
    validate([{ ...say, text: "Remind me in 2 hours to put away the shoes." }, end]),
  )
  assert.equal(r.clear, false)
  assert.equal(r.reduced.findings.incomplete, 1)
  assert.equal(r.reduced.counts.reminders, 0)
})
test("timeline validation excludes future references, scorer fields, credential commands and dangling management dependencies", (t) => {
  const retry = { kind: "retry", source: "turn", at: now }
  assert.throws(() => validate([retry, say, end]))
  assert.throws(() => validate([{ ...say, text: "/key get SAMPLE" }, end]))
  assert.throws(() => validate([{ ...say, expected: "guess" }, end]))
  assert.throws(() => validate([{ ...say, purpose: "chase" }, { ...say, name: "keep", reply: "turn" }, end]))
  assert.throws(() => validate([say, { ...end, at: now - 1 }]))
  const root = mkdtempSync(join(tmpdir(), "week-")),
    file = join(root, "trial.jsonl")
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(file, JSON.stringify(say) + "\n" + JSON.stringify(end) + "\n", { mode: 0o600 })
  assert.equal(readTimeline(file).length, 2)
  symlinkSync(file, join(root, "alias.jsonl"))
  assert.throws(() => readTimeline(join(root, "alias.jsonl")))
  chmodSync(file, 0o644)
  assert.throws(() => readTimeline(file))
})

test("a two-day memory outage and a restart replay in bounded steps and drain in order", async () => {
  const rows = validate([
    { kind: "fault", service: "memory", state: "offline", at: now },
    say,
    { ...say, name: "later", text: "How many ounces are in a cup?", at: now + minute },
    { kind: "restart", at: now + day },
    { kind: "fault", service: "memory", state: "online", at: now + 2 * day },
    { kind: "clock", at: now + 3 * day },
  ])
  const report = await compareWeeks(rows)
  assert.ok(report.clear)
  assert.ok(report.reduced.ticks < 800 && report.reduced.ticks > 500)
})

test("a second week delivers only the right four reminders through changes, withdrawals and silent days", async () => {
  const report = await compareWeeks(dailyWeek(), false, dailyChecks())
  assert.equal(report.elapsed, 7 * day)
  for (const trial of [report.original, report.reduced]) {
    assert.deepEqual(trial.failedChecks, [])
    assert.equal(trial.restarts, 5)
    assert.equal(trial.counts.reminders, 4)
    assert.equal(trial.counts.calendar, 1)
    assert.equal(trial.counts.calendarRemovals, 1)
    assert.equal(trial.counts.library, 1)
    assert.equal(trial.retained, 22)
  }
  assert.equal(report.reduced.removed, 2)
  assert.equal(report.clear, true)
  assert.doesNotMatch(
    JSON.stringify(report),
    /Cedar Hall|Limes|Tin Birds|handoff|game night|trio|coffee|Riverside/,
  )
})

test("receipt windows reject early, late and obsolete answers, missing groceries and unjustified silence", async () => {
  const first = { ...say, text: "Remind me in 2 minutes to make lunch." }
  const rows = validate([first, end])
  const delivered = { kind: "answer", source: "turn", contains: "lunch" } as const
  const r = await compareWeeks(rows, false, [
    { ...delivered, after: now + 2 * minute + 1 },
    { ...delivered, by: now + 2 * minute - 1 },
    { ...delivered, excludes: "lunch" },
    { kind: "quiet", source: "turn", reason: "no-match" },
    { kind: "quiet", source: "turn", reason: "cancelled" },
    { kind: "grocery", label: "cilantro", done: false },
    { ...delivered, after: now + 2 * minute, by: now + 2 * minute },
  ])
  assert.deepEqual(r.original.failedChecks, [1, 2, 3, 4, 5, 6])
  assert.deepEqual(r.reduced.failedChecks, r.original.failedChecks)
  assert.equal(r.clear, false)
})

test("a check cannot credit a quiet window before the assistant has checked through its end", async () => {
  const request = { ...say, text: "Let me know when you see something free to do tonight." }
  const r = await compareWeeks(validate([request, end]), false, [
    { kind: "quiet", source: "turn", reason: "no-match" },
  ])
  assert.deepEqual(r.reduced.failedChecks, [1])
  assert.equal(r.reduced.findings.incomplete, 1)
  assert.equal(r.clear, false)
})
