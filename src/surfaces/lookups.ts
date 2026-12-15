import { showList } from "../work/list-turn.ts"
import { isVoice } from "../core/inbox.ts"
import type { Context } from "../core/runtime.ts"
import type { Outcome } from "../core/types.ts"
import { bounded, minute, requireThat } from "../core/util.ts"
import type { Selections } from "./media.ts"
import type { Evidence } from "../discovery/next.ts"
import { calendarAnswer, calendarQuestion, agendaRange, type CalendarRange } from "./agenda.ts"

export type CalendarItem = {
  id: string
  confirmed: boolean
  title: string
  start: number
  end: number
  zone: string
  endZone?: string
  instance?: string
  kind?: string
  account: string
  place?: string
  allDay?: boolean
  transparent?: boolean
}
export type Calendar = { checked: number; events: CalendarItem[]; complete: boolean }
export type LookupPort = {
  calendar: (signal: AbortSignal, range?: CalendarRange) => Promise<Calendar>
  list: (name: string, signal: AbortSignal) => Promise<{ id: string; label: string; done: boolean }[]>
  selections: Selections
  revision?: (source: "list" | "calendar", subject: string) => string
  version?: (
    source: "list" | "calendar",
    subject: string,
    capture?: Evidence | { type: "calendar"; calendar: Calendar; selected?: undefined },
  ) => string | undefined
  captured?: (e: Evidence) => void
  agenda?: (
    calendar: Calendar,
    shown: CalendarItem[],
    until: number,
    day: boolean,
    meetings: boolean,
    range?: CalendarRange,
  ) => void
  save?: (ref: string, key: string, signal: AbortSignal) => Promise<string>
  display?: (ref: string, device: string, key: string, signal: AbortSignal) => Promise<string>
}
// A concurrent source edit can overtake an in-flight foreground read. Retry
// once under the same deadline, then leave the request visibly unresolved.
export function stableRead<T>(
  port: Pick<LookupPort, "revision">,
  kind: "list" | "calendar",
  subject: string,
  read: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
) {
  return bounded(
    1800,
    async (s) => {
      for (let attempt = 0; ; attempt++) {
        s.throwIfAborted()
        const before = port.revision?.(kind, subject)
        const data = await read(s)
        if (before === port.revision?.(kind, subject)) return data
        requireThat(attempt === 0, "conflict")
      }
    },
    signal,
  )
}
export async function lookup(ctx: Context, port: LookupPort): Promise<Outcome | undefined> {
  const { run, turn, runtime, signal } = ctx
  const text = run.text
    .toLowerCase()
    .replace(/[.!?]+$/, "")
    .replaceAll("’", "'")
  const query = calendarQuestion(run.text)
  if (query && !run.media.length) {
    const range = agendaRange(query, turn.at, runtime.settings.profile.timeZone)
    if (range && range.from >= range.to)
      return { text: "That time period hasn’t started yet.", private: true, failed: true }
    const calendar = await stableRead(port, "calendar", "", (s) => port.calendar(s, range), signal)
    const readAt = runtime.store.clock.now()
    requireThat(
      calendar.complete && calendar.checked <= readAt && readAt - calendar.checked <= 5 * minute,
      "unavailable",
    )
    const result = calendarAnswer(
      calendar.events,
      query,
      readAt,
      runtime.settings.profile.timeZone,
      turn.audience === "shared",
      turn.at,
    )
    if (result.selected)
      port.captured?.({
        type: "calendar",
        selected: result.selected,
        calendar,
        known: result.known,
        until: result.until,
      })
    else
      port.agenda?.(calendar, result.shown ?? [], result.until, query.kind === "day", query.meetings, range)
    return result.outcome
  }
  const list = text.match(
    /^(?:what's|what is|show me|read me) (?:(?:still |left |remaining ))?(?:on )?(?:my |the )?([\w -]+?) list$/,
  )
  if (list) {
    if (
      !turn.direct ||
      turn.audience !== "owner" ||
      (isVoice(turn.source) && !turn.consent) ||
      turn.media.length
    )
      return { text: "I can read that list in a private conversation.", failed: true, private: true }
    const all = await stableRead(port, "list", list[1], (s) => port.list(list[1], s), signal)
    const answer = showList(ctx, list[1], all)
    port.captured?.({ type: "list", name: list[1], rows: all })
    return answer
  }
  const view = /\b(?:that sign|this sign|the entrance|this frame|on the screen)\b/.test(text)
  if (view) {
    const s = port.selections.resolve(turn.actor, { ref: turn.selection, device: turn.device, kind: "view" })
    if (!s || s.at > turn.at) return { text: "Show me the sign again?", failed: true }
    const name = text.includes("entrance") ? "entrance" : "name"
    const value = s.details?.[name]
    return value
      ? { text: value, evidence: [s.ref], private: true }
      : { text: "I can’t read that in this frame.", failed: true }
  }
}
