import { isVoice } from "../core/inbox.ts"
import { previousAnswer } from "../core/previous.ts"
import type { Context, Runtime } from "../core/runtime.ts"
import type { Run, Outcome, Turn } from "../core/types.ts"
import { dateAt, excerpt, instant, key, minute, offsetDate, requireThat } from "../core/util.ts"
import type { Followups } from "../discovery/next.ts"
import { pendingNotice } from "../ops/pending-reminders.ts"
import { dueName, pastDue, readDue, verifiedDue, type Deadlines } from "../work/due.ts"
import type { TaskActions } from "../work/tasks.ts"
import { calendarText, clockText, intervalText, uniqueOccurrences, type CalendarRange } from "./agenda.ts"
import { stableRead, type Calendar, type CalendarItem } from "./lookups.ts"
import { wakePrefix } from "../core/names.ts"

type View = { day: string; until: number; notices: string; calendar?: string }
const query = (ctx: Context) => {
  const q = ctx.run.text
    .toLowerCase()
    .trim()
    .replaceAll("’", "'")
    .replace(/[.?!]+$/, "")
    .replace(wakePrefix(), "")
    .replace(/^(?:please |can you |could you )/, "")
    .replace(/\s+/g, " ")
  const match =
    /^(?:what(?:'s| is) (?:on deck|on tap|coming up)(?: for me)?|what (?:do i have|have i got) on deck|(?:give me |show me )?(?:a |my |the )?(?:quick )?(?:day at a glance|rundown of (?:my day|today|tomorrow)|daily rundown)|(?:give me )?(?:a |the )?(?:quick )?rundown (?:for|of) (?:today|tomorrow))(?: (?:for )?(?:today|tomorrow))?$/.test(
      q,
    )
  const later = /^(?:how about|what about|and) (?:tomorrow|today)$/.test(q)
  if (!match && !later) return
  if (later) {
    const prior = previousAnswer(ctx)
    if (!prior?.payload?.rundown || prior.updated + 5 * minute <= ctx.runtime.store.clock.now()) return
  }
  if (/\b(?:today|tomorrow)\b.*\b(?:today|tomorrow)\b/.test(q)) return
  return q.endsWith("tomorrow") ? "tomorrow" : "today"
}
// Keep the same scope as "show my reminders". An event watch has no
// scheduled notification time. Its next poll never belongs on the agenda.
function notices(runtime: Runtime, run: Run, t: Turn, date: string) {
  const { store, inbox } = runtime,
    zone = runtime.settings.profile.timeZone
  const rows = store
    .rows<Run>("run", { group: run.focus, status: "waiting" })
    .flatMap(({ data: r }) => {
      if (r.session !== run.session || r.intent !== "reminder") return []
      const from = inbox.source(r)
      if (
        !from ||
        from.actor !== t.actor ||
        from.audience !== t.audience ||
        from.device !== t.device ||
        from.room !== t.room
      )
        return []
      const item = pendingNotice(store, r)
      return item?.kind === "reminder" && item.when !== undefined && dateAt(item.when, zone) === date
        ? [item]
        : []
    })
    .sort((a, b) => a.when! - b.when!)
  return { rows, stamp: key(rows.map((r) => r.revision)) }
}
export function rundownCurrent(runtime: Runtime, run: Run) {
  const proof = run.payload?.rundown as View | undefined
  if (!proof) return true
  const t = runtime.inbox.source(run)
  return (
    !!t &&
    runtime.store.clock.now() < proof.until &&
    notices(runtime, run, t, proof.day).stamp === proof.notices &&
    (!proof.calendar || proof.calendar === key(runtime.store.get("read-epoch", "calendar")))
  )
}
function appointments(c: Calendar, range: CalendarRange, now: number, zone: string, period: string) {
  const items = uniqueOccurrences(
    c.events.filter((e) => e.start < range.to && e.end > Math.max(now, range.from)),
  ).sort((a, b) => a.start - b.start || Number(b.confirmed) - Number(a.confirmed))
  const lines: string[] = []
  const busy = items.filter((e) => !e.transparent)
  const timed = busy.filter((e) => !e.allDay)
  const active = timed.filter((e) => e.start <= now)
  const next = timed.filter((e) => e.start > now)
  const confirmed = next.filter((e) => e.confirmed)
  const focus = confirmed[0] ?? next[0]
  const tied = focus ? next.filter((e) => e.start === focus.start && e.confirmed === focus.confirmed) : []
  const time = (at: number) => clockText(at, zone, at >= range.to)
  const title = (e: CalendarItem) =>
    excerpt(calendarText(e.title) ?? "Calendar block", 87) + (e.confirmed ? "" : " (tentative)")
  if (active.length) {
    lines.push(
      "Now · " +
        title(active[0]) +
        " until " +
        time(active[0].end) +
        (active.length > 1 ? " and " + (active.length - 1) + " more" : "") +
        ".",
    )
  }
  if (focus) {
    const countdown = period === "today" ? " (in " + intervalText(focus.start - now) + ")" : ""
    const remaining = confirmed.length - tied.length
    lines.push(
      (period === "today" ? "Next" : "Tomorrow") +
        " · " +
        tied.slice(0, 2).map(title).join(" and ") +
        (tied.length > 2 ? " and " + (tied.length - 2) + " more" : "") +
        " at " +
        time(focus.start) +
        countdown +
        "." +
        (remaining > 0 ? " " + remaining + " more confirmed later." : ""),
    )
    if (next[0].start < focus.start && next[0].end <= focus.start)
      lines.push("Earlier hold · " + title(next[0]) + " at " + time(next[0].start) + ".")
  }
  const allDay = busy.filter((e) => e.allDay)
  if (allDay.length)
    lines.push(
      "All day · " +
        title(allDay[0]) +
        (allDay.length > 1 ? " and " + (allDay.length - 1) + " more" : "") +
        ".",
    )
  if (!busy.length)
    lines.push(
      period === "today" ? "No more busy calendar blocks today." : "No busy calendar blocks tomorrow.",
    )
  let last: CalendarItem | undefined
  for (const e of timed) {
    if (last && e.start < last.end) {
      lines.push("Overlap · " + title(last) + " and " + title(e) + " at " + time(e.start) + ".")
      break
    }
    last = e
  }
  const nextTarget =
    tied.length === 1 && focus.confirmed
      ? focus
      : !next.length && active.length === 1 && active[0].confirmed
        ? active[0]
        : undefined
  const until = items.reduce(
    (end, e) => Math.min(end, e.start > now ? e.start : e.end),
    Math.min(range.to, c.checked + minute),
  )
  return { lines, until, nextTarget }
}

function deadlines(
  reading: Deadlines,
  day: string,
  now: number,
  zone: string,
  period: string,
  voice: boolean,
) {
  const due = reading.rows.filter((r) => r.day === day)
  const late = period === "today" ? reading.rows.filter((r) => r.day < day) : []
  const lines: string[] = []
  const render = (r: Deadlines["rows"][number]) =>
    excerpt(dueName(r), 89) +
    (r.at === undefined
      ? ""
      : " at " + clockText(r.at, zone, false) + (pastDue(r, day, now) ? " (overdue)" : "")) +
    (voice ? "" : " [" + r.item.key + "](" + r.item.url + ")")
  if (due.length)
    lines.push(
      "Due " +
        period +
        " · " +
        due.slice(0, 2).map(render).join(", ") +
        (due.length > 2 ? " and " + (due.length - 2) + " more." : ""),
    )
  if (late.length)
    lines.push(
      "Overdue · " + render(late[0]) + (late.length > 1 ? " and " + (late.length - 1) + " more." : ""),
    )
  if (reading.unknown)
    lines.push(
      "I couldn’t verify dates on " + reading.unknown + (reading.unknown === 1 ? " task." : " tasks."),
    )
  if (!lines.length) lines.push("No open Plane tasks due " + period + ".")
  return lines
}

export async function rundown(
  ctx: Context,
  tasks: TaskActions,
  service?: Followups,
): Promise<Outcome | undefined> {
  const { turn, run, runtime, fence, signal } = ctx,
    { store } = runtime
  if (run.intent !== "turn" || turn.media.length || turn.attachmentCount || run.text.length > 160) return
  const period = query(ctx)
  if (!period) return
  const voice = isVoice(turn.source)
  if (
    !turn.direct ||
    turn.actor !== runtime.settings.profile.principalRef ||
    turn.audience !== "owner" ||
    (voice && !turn.consent) ||
    turn.text.trim() !== run.text.trim()
  )
    return {
      text: "Ask in a private conversation for your day’s plans and deadlines.",
      private: true,
      failed: true,
    }
  const zone = runtime.settings.profile.timeZone,
    today = dateAt(turn.at, zone)
  const day = period === "today" ? today : offsetDate(today, 1)
  const range = { from: instant(day, "00:00", zone), to: instant(offsetDate(day, 1), "00:00", zone) }
  const stamp = () =>
    key(
      store.get("read-epoch", "calendar"),
      service?.port.revision?.("calendar", ""),
      service?.port.version?.("calendar", ""),
    )
  const [calendar, index] = await Promise.all([
    service
      ? stableRead(
          service.port,
          "calendar",
          "",
          async (signal) => {
            const c = await service.port.calendar(signal, range)
            return { c, signature: stamp() }
          },
          signal,
        ).catch(() => undefined)
      : undefined,
    readDue(tasks, signal),
  ])
  const now = store.clock.now()
  if (dateAt(now, zone) !== today)
    return { text: "It’s a new day. Please ask for the updated rundown.", private: true, failed: true }
  const reading = verifiedDue(ctx, index)
  const reminders = notices(runtime, run, turn, day)
  const lines: string[] = [],
    evidence: string[] = []
  let calendarProof: string | undefined
  if (
    service &&
    calendar?.signature === stamp() &&
    calendar.c.complete &&
    Number.isSafeInteger(calendar.c.checked) &&
    calendar.c.checked <= now &&
    now - calendar.c.checked < minute &&
    calendar.c.events.every(
      (e) => Number.isSafeInteger(e.start) && Number.isSafeInteger(e.end) && e.end > e.start,
    )
  ) {
    const { c } = calendar
    const shown = appointments(c, range, now, zone, period)
    if (shown.nextTarget)
      service.remember(ctx, {
        type: "calendar",
        calendar: c,
        selected: shown.nextTarget,
        known: ["start"],
        until: shown.until,
      })
    else service.availability(ctx, c, shown.until)
    calendarProof = key(store.get("read-epoch", "calendar"))
    evidence.push(key(c.checked, range, c.events))
    lines.push(...shown.lines)
  } else lines.push("I couldn’t verify your calendar.")
  if (reminders.rows.length) {
    const item = reminders.rows[0]
    lines.push(
      (item.subject === "timed" ? "Reminder" : "Planned reminder") +
        " · " +
        (item.when! > now ? clockText(item.when!, zone, false) : "rechecking now") +
        " · " +
        excerpt(item.label, 102) +
        (reminders.rows.length > 1 ? " and " + (reminders.rows.length - 1) + " more." : ""),
    )
    evidence.push(reminders.stamp)
  }
  if (reading) {
    lines.push(...deadlines(reading, day, now, zone, period, voice))
    evidence.push(reading.stamp)
  } else lines.push("I couldn’t check your Plane deadlines.")
  const live = runtime.inbox.current(fence)
  requireThat(live?.state === "running" && !signal.aborted, "cancelled")
  const proof: View = {
    day,
    calendar: calendarProof,
    notices: reminders.stamp,
    until: Math.min(now + minute, instant(offsetDate(today, 1), "00:00", zone)),
  }
  live.payload = { ...live.payload, rundown: proof }
  runtime.inbox.save(live)
  return { text: lines.join("\n"), evidence, private: true, failed: !evidence.length }
}
