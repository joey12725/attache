import { taskCommitment } from "./commitment-state.ts"
import { isVoice } from "../core/inbox.ts"
import { previousAnswer } from "../core/previous.ts"
import { bounded, dateAt, instant, key, minute, offsetDate, requireThat, zoned } from "../core/util.ts"
import type { Context } from "../core/runtime.ts"
import type { Store } from "../core/store.ts"
import type { Outcome, Run } from "../core/types.ts"
import { calendarText, clockText } from "../surfaces/agenda.ts"
import { rememberTasks } from "./task-selection.ts"
import type { TaskActions, TaskIndex, TaskSnapshot } from "./tasks.ts"

type Period = "today" | "tomorrow" | "this week" | "next week" | "overdue"
type Dated = { item: TaskSnapshot; day: string; at?: number }
type Proof = { index: string; due: string; until: number; zone: string; period?: Period }
export type Deadlines = ReturnType<typeof dates>
const todayAt = (date: string, zone: string) => instant(date, "00:00", zone)
const clean = (s: string) =>
  s
    .trim()
    .replaceAll("’", "'")
    .toLowerCase()
    .replace(/[?!.]+$/, "")
    .replace(/^please /, "")
    .replace(/\s+/g, " ")

function ask(ctx: Context) {
  const text = clean(ctx.run.text)
  if (
    /^(?:(?:what(?:'s| is)|anything) (?:still )?overdue(?: for me)?|(?:show|list)(?: me)? my overdue (?:tasks|issues)|what (?:tasks|issues) are (?:still )?overdue)$/.test(
      text,
    )
  )
    return "overdue" as const
  const direct =
    /^(?:what(?:'s| is) due(?: (?:from|for) me)?|what (?:do i have|have i got) due|what (?:tasks|issues) (?:do i have |are )?due|(?:anything|any (?:tasks|deadlines)|do i have anything) due|(?:list|show)(?: me)? (?:my )?(?:tasks|issues) due|(?:any|what are my) deadlines) (today|tomorrow|this week|next week)$/.exec(
      text,
    )
  if (direct) return direct[1] as Period
  const follow = /^(?:what about|how about|and) (today|tomorrow|this week|next week|overdue)$/.exec(text)
  if (!follow) return
  const old = previousAnswer(ctx)
  const proof = old?.payload?.dueProof as Proof | undefined
  if (proof?.period && proof.until > ctx.runtime.store.clock.now()) return follow[1] as Period
}

// No due date is different from a missing field. Only a verified pairing
// with the owner's open obligation can supply an exact time.
function dates(store: Store, index: TaskIndex, zone: string) {
  const rows: Dated[] = []
  let unknown = 0
  for (const item of index.rows) {
    if (item.assignee !== "principal" || item.state !== "open") continue
    const source = item.managed
      ? taskCommitment(store, item.managed, item.id, item.key, item.projection)
      : undefined
    if (item.managed && (!source || source.payload?.retired)) {
      unknown++
      continue
    }
    const at = source?.deadline
    if (at !== undefined) {
      const day = dateAt(at, zone)
      if (item.dueDate && item.dueDate !== day) {
        unknown++
        continue
      }
      rows.push({ item, day, at })
    } else if (item.dueDate) rows.push({ item, day: item.dueDate })
    else if (item.dueDate === undefined) unknown++
  }
  rows.sort(
    (a, b) =>
      a.day.localeCompare(b.day) ||
      (a.at ?? Infinity) - (b.at ?? Infinity) ||
      a.item.key.localeCompare(b.item.key),
  )
  return {
    rows,
    unknown,
    stamp: key(
      index.stamp,
      unknown,
      rows.map((r) => [r.item.id, r.day, r.at]),
    ),
  }
}
export function dueCurrent(store: Store, run: Run) {
  const proof = run.payload?.dueProof as Proof | undefined
  if (!proof) return true
  if (proof.until <= store.clock.now()) return false
  const saved = store.get<TaskIndex>("task-cache", "index")
  return !!saved && saved.stamp === proof.index && dates(store, saved, proof.zone).stamp === proof.due
}

export async function readDue(tasks: TaskActions, signal: AbortSignal) {
  // A long refresh may still populate the shared index for later questions.
  // This request has its own deadline and cannot hold up the calendar.
  return bounded(1850, () => tasks.index(), signal).catch(() => undefined)
}

export function verifiedDue(ctx: Context, index?: TaskIndex, period?: Period) {
  const { runtime, fence, signal } = ctx,
    { store } = runtime,
    zone = runtime.settings.profile.timeZone
  const now = store.clock.now(),
    today = dateAt(now, zone)
  if (
    !index ||
    index.stamp !== store.get<TaskIndex>("task-cache", "index")?.stamp ||
    index.checked > now ||
    index.checked + 5 * minute <= now
  )
    return
  const data = dates(store, index, zone)
  const until = Math.min(
    index.checked + 5 * minute,
    todayAt(offsetDate(today, 1), zone),
    data.rows.reduce((end, r) => (r.at && r.at > now ? Math.min(end, r.at) : end), Infinity),
  )
  const proof: Proof = { index: index.stamp, due: data.stamp, until, zone, period }
  const live = runtime.inbox.current(fence)
  requireThat(live?.state === "running" && !signal.aborted, "cancelled")
  live.payload = { ...live.payload, dueProof: proof }
  runtime.inbox.save(live)
  return data
}

export const dueName = (d: Dated) => calendarText(d.item.title)?.replace(/[[\]*_`~|]/g, "") || d.item.key
const dueLabel = (r: Dated, zone: string) =>
  r.at !== undefined
    ? clockText(r.at, zone)
    : new Intl.DateTimeFormat("en-US", {
        timeZone: "UTC",
        weekday: "short",
        month: "short",
        day: "numeric",
        year: "numeric",
      }).format(Date.parse(r.day + "T12:00:00Z"))
export function pastDue(d: Dated, today: string, now: number) {
  return d.at !== undefined ? d.at <= now : d.day < today
}
export async function dueTasks(ctx: Context, tasks: TaskActions): Promise<Outcome | undefined> {
  const { turn, run, runtime, signal } = ctx
  if (run.text.length > 150 || turn.media.length || turn.attachmentCount || run.intent !== "turn") return
  const period = ask(ctx)
  if (!period) return
  const fail = (text: string) => ({ text, private: true, failed: true })
  if (
    !turn.direct ||
    turn.actor !== runtime.settings.profile.principalRef ||
    turn.audience !== "owner" ||
    (isVoice(turn.source) && !turn.consent) ||
    turn.text.trim() !== run.text.trim()
  )
    return fail("Ask in a private conversation so I can check your deadlines.")
  const index = await readDue(tasks, signal)
  const now = runtime.store.clock.now(),
    zone = runtime.settings.profile.timeZone
  const today = dateAt(turn.at, zone)
  if (dateAt(now, zone) !== today) return fail("The day changed. Please ask for the new date.")
  const reading = verifiedDue(ctx, index, period)
  if (!reading || !index) return fail("I couldn’t verify your open Plane tasks. I don’t know what’s due.")
  const next = offsetDate(today, 8 - zoned(turn.at, zone).dayOfWeek)
  const chosen = reading.rows.filter((r) => {
    switch (period) {
      case "overdue":
        return pastDue(r, today, now)
      case "today":
        return r.day === today
      case "tomorrow":
        return r.day === offsetDate(today, 1)
      case "this week":
        return r.day >= today && r.day < next
      case "next week":
        return r.day >= next && r.day < offsetDate(next, 7)
    }
  })
  const visible = chosen.slice(0, 15)
  const lines = visible.map(
    (r, i) =>
      i +
      1 +
      ". " +
      dueLabel(r, zone) +
      (pastDue(r, today, now) ? " · overdue" : "") +
      " · " +
      dueName(r) +
      " · [" +
      r.item.key +
      "](" +
      r.item.url +
      ")",
  )
  if (chosen.length > visible.length) lines.push(chosen.length - visible.length + " more match.")
  if (!lines.length)
    lines.push(
      "I don’t see a confirmed " +
        (period === "overdue" ? "overdue task" : "deadline " + period) +
        " on your open Plane tasks.",
    )
  if (reading.unknown)
    lines.push(
      "I couldn’t verify dates on " +
        reading.unknown +
        " other " +
        (reading.unknown === 1 ? "task." : "tasks."),
    )
  return rememberTasks(
    ctx,
    visible.map((r) => r.item),
    { text: lines.join("\n"), evidence: [...visible.map((r) => r.item.id), reading.stamp], private: true },
    index.checked,
  )
}
