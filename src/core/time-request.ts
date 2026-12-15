import { clockValue, durationMs, timing } from "./spoken-time.ts"
import { instant, offsetDate, requireThat, zoned, dateAt } from "./util.ts"
export function alarmInstant(
  now: number,
  zone: string,
  time: string,
  when: "next" | "today" | "tomorrow",
  wakeCycle = true,
  fold: "earlier" | "later" = "earlier",
) {
  const date = dateAt(now, zone),
    clock = zoned(now, zone)
  const today = instant(date, time, zone, fold)
  const afterMidnight = clock.hour < 4 && today > now && wakeCycle
  const next = (when === "tomorrow" && !afterMidnight) || (when === "next" && today <= now)
  const result = next ? instant(offsetDate(date, 1), time, zone, fold) : today
  requireThat(result > now, "expired")
  return result
}

export type Wake = {
  run: string
  revision: number
  at: number
  zone: string
  date: string
  recurrence: "once"
  text: string
  kind: "alarm" | "timer" | "reminder"
}
export function parseWake(
  text: string,
  now: number,
  zone: string,
): Omit<Wake, "run" | "revision"> | undefined {
  const parsed = timing(text)
  if (!parsed) return
  const { kind, note } = parsed
  let at: number
  if (parsed.length) {
    at = now + durationMs(parsed.length.value)
    if (kind === "alarm") at = Math.ceil(at / 1000) * 1000
  } else {
    const [when, part] = (parsed.date?.value.toLowerCase() ?? "next").split(" ")
    const evening = when === "tonight" || part === "afternoon" || part === "evening"
    const time = clockValue(parsed.clock!.value, evening)
    const hour = Number(time.slice(0, 2))
    requireThat((part !== "morning" || hour < 12) && (!evening || hour >= 12), "bad-input")
    const weekday = "monday tuesday wednesday thursday friday saturday sunday".split(" ").indexOf(when)
    if (weekday >= 0) {
      const delta = (weekday + 8 - zoned(now, zone).dayOfWeek) % 7
      at = instant(offsetDate(dateAt(now, zone), delta), time, zone)
      if (at <= now) at = instant(offsetDate(dateAt(now, zone), delta + 7), time, zone)
    } else {
      requireThat(when === "next" || when === "tomorrow" || when === "today" || when === "tonight")
      at = alarmInstant(now, zone, time, when === "tonight" ? "today" : when, kind === "alarm")
    }
  }
  requireThat(kind !== "reminder" || note, "bad-input")
  const body = note ?? (kind === "alarm" ? "Time to wake up." : "Timer’s up.")
  return { at, date: dateAt(at, zone), zone, text: body, kind, recurrence: "once" }
}
