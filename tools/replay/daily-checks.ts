import type { Check } from "./checks.ts"

// Absolute bounds are independently specified against the receiving clock.
const answer = (source: string, contains: string, excludes?: string): Check => ({
  kind: "answer",
  source,
  contains,
  excludes,
  audience: "owner",
})
const alert = (source: string, contains: string, from: string, until: string, excludes?: string): Check => ({
  kind: "answer",
  source,
  contains,
  excludes,
  audience: "owner",
  after: Date.parse(from),
  by: Date.parse(until),
})
export function dailyChecks(): Check[] {
  return [
    answer("deck", "Design review"),
    answer("where", "Riverside Studio"),
    answer("route", "9:28 AM"),
    answer("early", "8 minutes early"),
    answer("late", "2 minutes late"),
    answer("list", "3. Watching"),
    { kind: "quiet", source: "home", reason: "cancelled" },
    alert("go", "9:28 AM", "2026-12-14T15:18:00Z", "2026-12-14T15:18:59Z"),
    alert("pantry", "3 left", "2026-12-14T15:30:00Z", "2026-12-14T15:30:59Z", "Limes"),
    { kind: "grocery", label: "coffee", done: false },
    { kind: "grocery", label: "eggs", done: false },
    { kind: "grocery", label: "Limes", done: true },
    { kind: "grocery", label: "Oats", done: false },
    alert("pickup-depart", "Photo handoff", "2026-12-14T17:12:00Z", "2026-12-14T17:12:59Z", "17 min"),
    answer("pickup-depart", "11:22 AM"),
    alert("watch", "is in the library", "2026-12-15T15:08:00Z", "2026-12-15T15:13:00Z"),
    answer("watch", "Tin Birds"),
    { kind: "count", bucket: "library", value: 1 },
    answer("move", "5:30 PM"),
    { kind: "count", bucket: "calendar-removal", value: 1 },
    answer("weekend", "Two-color print workshop"),
    answer("cheaper", "Acoustic trio", "workshop"),
    answer("monday", "Night garden walk", "trio"),
    { kind: "count", bucket: "private-calendar", value: 1 },
    {
      kind: "calendar",
      title: "Night garden walk",
      start: Date.parse("2026-12-22T00:00:00Z"),
      end: Date.parse("2026-12-22T01:30:00Z"),
    },
    { kind: "quiet", source: "tonight", reason: "no-match" },
  ]
}
