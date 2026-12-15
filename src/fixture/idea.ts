import type { CalendarItem } from "../surfaces/lookups.ts"
import type { Installation } from "../core/installation.ts"
import { dateAt, day, instant, minute, offsetDate, requireThat } from "../core/util.ts"

// One synthetic private opportunity for the terminal. Boot always reuses
// the same occasion and time, including after it was shown or withdrawn.
export function sampleIdea(app: Installation, busy: CalendarItem[] = []) {
  requireThat(app.wiring.isFixture, "auth")
  const { radar } = app,
    store = radar.store
  if (store.get("environment", "sample-idea")) return
  const now = store.clock.now(),
    zone = app.runtime.settings.profile.timeZone
  const first = (Math.ceil(now / (5 * minute)) + 15) * 5 * minute,
    date = dateAt(first, zone)
  let start: number | undefined
  for (let i = 0; i < 7 && start === undefined; i++) {
    const local = offsetDate(date, i)
    const last = instant(local, "17:15", zone)
    for (let at = Math.max(instant(local, "10:15", zone), first); at <= last; at += 5 * minute) {
      if (!busy.some((e) => !e.transparent && e.start < at + 45 * minute && e.end > at)) {
        start = at
        break
      }
    }
  }
  if (start === undefined) return
  const end = start + 45 * minute,
    subject = "photo-session"
  const scope = { scope: "archive", occasion: "open-studio" }
  const dates = { rev: 1, observed: now, known: now, expires: start }
  store.tx(() => {
    radar.goal({
      ...scope,
      id: subject,
      title: "Start the family photo archive",
      rev: 1,
      needs: ["scanner", "time"],
      hold: { title: "Scan family photos", minutes: 45 },
      checks: ["calendar:clear", "studio:available"],
      deadline: start + day,
      benefit: 8,
      urgency: 2,
      effort: 2,
      attention: 1,
      alternative: 3,
    })
    radar.update("studio", {
      cursor: "first",
      entries: [
        {
          ...dates,
          kind: "fact",
          ref: "device",
          label: "The studio scanner is available",
          offers: ["scanner"],
          needs: ["photos"],
        },
        { ...dates, ...scope, kind: "check", subject, ref: "open", name: "studio:available", state: "yes" },
      ],
    })
    radar.update("notes", {
      cursor: "first",
      entries: [
        {
          ...dates,
          kind: "fact",
          ref: "album",
          label: "your first album is already sorted",
          offers: ["photos"],
        },
      ],
    })
    radar.update("calendar", {
      cursor: "first",
      entries: [
        {
          ...dates,
          kind: "fact",
          ref: "break",
          label: "you have 45 minutes free",
          offers: ["time"],
          opening: { ...scope, subject, start, end },
        },
        { ...dates, ...scope, kind: "check", subject, ref: "time", name: "calendar:clear", state: "yes" },
      ],
    })
    store.put("environment", "sample-idea", true)
  })
}
