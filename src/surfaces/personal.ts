import { z } from "zod"
import { privateReading, transient } from "../core/private-read.ts"
import { isVoice } from "../core/inbox.ts"
import type { Context } from "../core/runtime.ts"
import type { Outcome } from "../core/types.ts"
import { bounded, dateAt, day, key, minute, offsetDate, requireThat, sensitive } from "../core/util.ts"
import type { PersonalRecords } from "../adapters/personal.ts"
import type { Memory } from "../memory/service.ts"

const log =
  /^(?:please )?(?:log|record|save) (?:my )?(?:(today|yesterday)(?:['’]s)? )?(breakfast|dinner|lunch|snack|supper|meal)(?: (?:for )?(today|yesterday))?(?::| was| –| —| -)\s*(.+)$/i
const recall =
  /^(?:what did i (?:eat|have)(?: for (breakfast|lunch|dinner|supper|a snack))?|(?:show|list)(?: me)? (?:my )?meals)(?: (today|yesterday))?[.?!]?$/i
const meal = z.object({
  category: z.literal("meal"),
  date: z.iso.date(),
  meal: z.enum(["breakfast", "dinner", "lunch", "snack", "supper", "meal"]),
  description: z.string().min(1).max(500),
})
const location =
  /^(?:where (?:am i|are we)(?: right now| now)?|what(?:['’]s| is) my (?:current )?location)[.?!]?$/i
const failed = (text: string): Outcome => ({ text, failed: true, private: true })
export async function personalTurn(
  ctx: Context,
  memory: Memory,
  records?: PersonalRecords,
): Promise<Outcome | undefined> {
  const { runtime, run, turn, signal } = ctx,
    s = runtime.settings,
    now = runtime.store.clock.now(),
    text = run.text.trim()
  const add = log.exec(text),
    read = recall.exec(text),
    where = location.test(text)
  if (!add && !read && !where) return
  if (!turn.direct || turn.audience !== "owner" || turn.actor !== s.profile.principalRef) {
    transient(ctx)
    return failed("That needs a private conversation.")
  }
  if (where) {
    privateReading(ctx)
    if (!records?.config.tracker) return failed("I don’t have a verified location source here.")
    const fix = await bounded(1800, (s) => records.location(s), signal)
    if (
      fix.state !== "fresh" ||
      fix.observed + 5 * minute <= runtime.store.clock.now() ||
      (fix.label === "not_home" && fix.accuracy === undefined)
    )
      return failed("The last location fix is too old or imprecise to say where you are.")
    privateReading(ctx, fix.observed + 5 * minute)
    const age = fix.ageMs < minute ? "just now" : Math.floor(fix.ageMs / minute) + " min ago"
    const label = fix.label === "not_home" ? undefined : fix.label.replaceAll("_", " ")
    if (!label && fix.latitude === undefined) return failed("The tracker only says you’re away from home.")
    const place = label ?? "Away from home · " + fix.latitude!.toFixed(4) + ", " + fix.longitude!.toFixed(4)
    return { text: place + " · " + age, evidence: [fix.ref], private: true }
  }
  if (isVoice(turn.source) && !turn.consent) return failed("Meal history is off for this call.")
  const today = dateAt(add ? turn.at : now, s.profile.timeZone),
    yesterday = offsetDate(today, -1)
  if (add) {
    if (
      turn.text.trim() !== text ||
      (add[1] && add[3]) ||
      turn.media.length ||
      turn.at > now ||
      now - turn.at >= day ||
      sensitive(text) ||
      /\[.*removed.*\]|(?:^|\s)(?:if|unless|http[s]?:|instead of)\b/i.test(add[4])
    )
      return failed("I couldn’t pin that meal to a single entry.")
    const date = (add[1] ?? add[3])?.toLowerCase() === "yesterday" ? yesterday : today
    const item = meal.safeParse({
      category: "meal",
      date,
      meal: add[2].toLowerCase(),
      description: add[4].trim(),
    })
    requireThat(item.success, "bad-input")
    const entry = memory.note(run, ["Meal", date, item.data.meal, item.data.description].join(" · "))
    entry.attributes = item.data
    entry.observed = turn.at
    const state = await memory.remember(entry)
    return state === "verified"
      ? {
          text: "Logged " + item.data.meal + " for " + (date === today ? "today" : "yesterday") + ".",
          evidence: [entry.id],
          private: true,
        }
      : failed("The meal is saved here for retry. The memory service hasn’t confirmed it yet.")
  }
  const date = read![2]?.toLowerCase() === "yesterday" ? yesterday : today
  const type = read![1]?.toLowerCase().replace(/^a /, "")
  const reading = await memory.find(
    { query: "Meal " + date, actor: turn.actor, channels: ["attache.notes"], asOf: now, limit: 40 },
    signal,
  )
  if (!["fresh", "empty"].includes(reading.state)) return failed("I couldn’t verify the meal log.")
  const found = reading.rows
    .flatMap((x) => {
      const item = meal.safeParse(x.attributes)
      if (
        !item.success ||
        item.data.date !== date ||
        (type && item.data.meal !== type) ||
        x.kind !== "note" ||
        x.visibility !== "private" ||
        x.confidence !== 1
      )
        return []
      return [{ ...item.data, at: x.observed, ref: key(x.id, x.version) }]
    })
    .sort((a, b) => a.at - b.at)
  return found.length
    ? {
        text: found.map((m) => m.meal + " · " + m.description).join("\n"),
        evidence: found.map((m) => m.ref),
        private: true,
      }
    : { text: "I couldn’t find a matching meal log for " + date + ".", private: true }
}
