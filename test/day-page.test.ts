import test from "node:test"
import assert from "node:assert/strict"
import { planDay, samplePage } from "../src/fixture/day-page.ts"

const at = Date.parse("2026-12-20T05:59:59Z")
const page = (
  ownerGoal: string,
  revision = 1,
  when = at,
  link = "https://fixture.invalid/lab/browse/LAB-2/",
) =>
  samplePage(
    {
      request: "private-request-ref",
      ownerGoal,
      revision,
      constraints: ["Link this item from the header — " + link],
    },
    when,
  )
const events = (html: string) =>
  [...html.matchAll(/calendar;charset=utf-8;base64,([a-zA-Z0-9+/=]+)"/g)].map((m) =>
    Buffer.from(m[1], "base64").toString("utf8"),
  )
test("An outing gets the next matching Riverton morning, even across midnight", () => {
  assert.equal(planDay("Saturday", at).date, "2026-12-26")
  assert.equal(planDay("Sunday", at).date, "2026-12-20")
  assert.equal(planDay("Sunday", at + 1000).date, "2026-12-20")
  assert.equal(planDay("Next Sunday", at + 1000).date, "2026-12-27")
  assert.equal(planDay("Sunday", Date.parse("2026-12-20T16:00:00Z")).date, "2026-12-27")
  assert.equal(planDay("Monday", Date.parse("2026-12-31T20:30:00Z")).date, "2027-01-04")
})
test("Switching to Sunday replaces the heading, file names, event times and saved choice namespace", () => {
  const first = page("Make a page for Saturday")
  const second = page("Make a page for Sunday", 2)
  assert.match(first, /<h1>Saturday\./)
  assert.match(second, /<h1>Sunday\./)
  const edition = (html: string) => html.match(/data-edition="(\w+)"/)![1]
  assert.notEqual(edition(first), edition(second))
  assert.notEqual(edition(second), edition(page("Make a page for Sunday", 3)))
  assert.equal(second.match(/download="sample-2026-12-20-/g)?.length, 3)
  assert.doesNotMatch(second, /Saturday|2026-12-26|private-request-ref/)
  const files = events(second)
  assert.equal(files.length, 3)
  assert.equal(new Set(files.map((f) => f.match(/UID:(\S+)/)![1])).size, 3)
  for (const [i, file] of files.entries()) {
    assert.ok(file.startsWith("BEGIN:VCALENDAR\r\nVERSION:2.0\r\n"))
    assert.ok(file.endsWith("END:VEVENT\r\nEND:VCALENDAR\r\n"))
    assert.ok(file.split("\r\n").every((s) => Buffer.byteLength(s) <= 75))
    assert.doesNotMatch(file, /(?<!\r)\n|\r(?!\n)|\uFFFD/)
    assert.match(file, /DTSTAMP:20261220T055959Z/)
    const times = [
      ["1600", "1645"],
      ["2000", "2130"],
      ["0030", "0230"],
    ][i]
    const date = i === 2 ? "20261221" : "20261220"
    assert.ok(
      file.includes("DTSTART:" + date + "T" + times[0] + "00Z\r\nDTEND:" + date + "T" + times[1] + "00Z"),
    )
    assert.match(file, /CLASS:PRIVATE/)
    assert.match(file, /TRANSP:TRANSPARENT/)
    assert.match(file, /STATUS:TENTATIVE/)
    assert.match(file, /LOCATION:Riverton\r\n/)
    assert.match(
      file.replaceAll("\r\n ", ""),
      /Fictional plan for the Attaché demo\. No venue or reservation has been confirmed\./,
    )
    assert.doesNotMatch(file, /ATTENDEE|ORGANIZER|METHOD:|VALARM|https?:|private-request-ref|LAB-|20261226/)
  }
})
test("Calendar suggestions reflect the actual time offset on both DST Sundays", () => {
  assert.match(events(page("Sunday", 1, Date.parse("2026-03-07T20:00:00Z")))[0], /DTSTART:20260308T150000Z/)
  assert.match(events(page("Sunday", 1, Date.parse("2026-10-31T20:00:00Z")))[0], /DTSTART:20261101T160000Z/)
})
test("No calendar file for ambiguous, recurring, undated or differently specified dates", () => {
  for (const text of [
    "make a page",
    "Sunday or Monday",
    "Sunday after next week",
    "last Wednesday",
    "every Thursday",
    "Friday 12/18",
    "Friday 2026-12-18",
    "Tuesday in March",
    "Sunday the 27th",
    "not Saturday",
  ]) {
    assert.equal(events(page(text)).length, 0, text)
    assert.doesNotMatch(page(text), /<a download=/)
  }
})
test("Only the local work item can be linked, and owner text stays out of markup", () => {
  for (const target of [
    "javascript:alert(1)",
    "https://fixture.invalid@other.invalid/lab/browse/LAB-2/",
    'https://fixture.invalid/lab/browse/LAB-2/" onclick="bad()',
  ]) {
    const content = page("Sunday <script>alert('hello')</script>", 1, at, target)
    assert.doesNotMatch(content, /alert|onclick|other.invalid|Plane ↗/)
  }
  assert.match(page("Sunday"), /href="https:\/\/fixture\.invalid\/lab\/browse\/LAB-2\/"/)
})
