import { privateReading } from "../core/private-read.ts"
import { z } from "zod"
import { fix, lifeRead, series, type PersonalRecords, type Series } from "../adapters/personal.ts"
import { mediaSearch, type Library } from "../work/library.ts"
import { taskSnapshot, type TaskActions } from "../work/tasks.ts"
import type { Printing } from "../work/printing.ts"
import type { Context } from "../core/runtime.ts"
import { key, requireThat } from "../core/util.ts"
import { researchTool } from "./research.ts"
import { ownerSurfaces } from "./daily.ts"
import type { Registry } from "./registry.ts"

const privateRead = {
  version: 1,
  idempotency: "pure" as const,
  effect: "read" as const,
  private: true,
  surfaces: ownerSurfaces,
  deadline: 3500,
}
// Financial rows have dedicated direct views and never enter tool messages.
const intent: Partial<Record<Series, RegExp>> = {
  readiness: /\b(?:readiness|rested|activity|steps|oura|sleep|health)\b/i,
  sleep: /\b(?:sleep|slept|oura|rested|bedtime|health)\b/i,
  weight: /\b(?:weight|weigh|weighed|scale|pounds?|weigh-in|health)\b/i,
  visits:
    /\b(?:where (?:was i|were we|have (?:i|we) been|did (?:i|we) (?:go|stop|park|visit|stay))|(?:did|have|when did) (?:i|we) (?:visit|go to|stop|arrive|leave|park)|(?:i|we) (?:visited|went to|stopped|arrived|parked|have been)|(?:my|our) (?:past |recent |previous )?(?:visits|stops|route|location history|timeline|travel history|track history))\b/i,
  places:
    /\b(?:(?:my|our) (?:saved |usual |favorite |known )?(?:places?|locations?|neighborhood|address|venues?)|(?:saved|bookmarked|favorite|stored) (?:addresses|places|locations|venues)|where (?:i|we) (?:live|work|usually go))\b/i,
  listening: /\b(?:listen\w*|played|spotify|music|track|song|artist|skipped|songs|album)\b/i,
  weather: /\b(?:rain|storm|snow|weather|forecast|hot|cold|temperature|degrees|heat|umbrella)\b/i,
}
const locate = /\b(?:where (?:am i|i am|are we)|my (?:current )?location|near me|around here|from here)\b/i
const exactPosition =
  /\b(?:gps|lat(?:itude)?\s*(?:and|\/|,)\s*lon(?:gitude)?|coordinates?|exact location|map pin)\b/i
const readings = (text: string) => Object.values(intent).some((p) => p.test(text))
const ranks: [RegExp, string[]][] = [
  [
    /\b(?:how many|how much|per person|per guest|each|group|total|quantities|supplies|cost|packs|budget|calculate|multiply|divided|percent)\b/i,
    ["quantities", "arithmetic"],
  ],
  [locate, ["location_now", "personal_records"]],
  [
    /\b(?:work|plane|tasks?|what's left|status|issues?|project)\b|[a-z]+-\d+/i,
    ["work_item", "search_work", "progress"],
  ],
  [/\b(?:printers?|3d print(?:er|ing)?|print job)\b/i, ["printer_status"]],
  [/\b(?:library|book|audiobook|ebook|movies?|film|tv|seasons?|series|manga)\b/i, ["library_status"]],
  [/\b(?:calendar|free|plans|availability|appointment|busy|weekend|tomorrow|today)\b/i, ["calendar"]],
  [/\b(?:mail|inbox|sender|email|receipt)\b/i, ["mail", "find"]],
  [
    /\b(?:chat|text|who|talk|people|he|she|messages?)\b/i,
    ["resolve_person", "person", "chat_history", "find"],
  ],
  [/\b(?:draft|travel|guide|instructions|visual|party|birthday)\b/i, ["manual", "find"]],
]
export function selectTools(reg: Registry, ctx: Context) {
  const text = ctx.run.text
  const preferred = ranks.filter(([p]) => p.test(text)).flatMap(([, names]) => names)
  if (researchTool("owner_pages", text)) preferred.unshift("owner_pages")
  else if (researchTool("web_search", text)) preferred.unshift("web_search", "web_read")
  if (readings(text)) preferred.unshift("personal_records")
  return [...new Set([...preferred, "find", "original", "read_more", "progress", ...reg.entries.keys()])]
    .filter((name) => researchTool(name, text))
    .filter((name) => name !== "location_now" || locate.test(text))
    .filter((name) => name !== "personal_records" || readings(text))
}
export function lifeTools(
  reg: Registry,
  tasks: TaskActions,
  library: Library,
  printing: Printing,
  records?: PersonalRecords,
) {
  if (tasks.port) {
    reg.register({
      ...privateRead,
      permission: "work",
      name: "work_item",
      description:
        "Read one assigned Plane issue by its exact key, including the current state, title, version and direct link.",
      credential: "plane",
      input: z.object({ issue: z.string().regex(/^[A-Z][A-Z0-9_]{0,31}-[1-9]\d{0,9}$/i) }).strict(),
      result: taskSnapshot,
      execute: async (q, ctx) => {
        const r = await tasks.port!.task(q.issue.toUpperCase(), ctx.signal)
        requireThat(r.assignee !== "other" && r.key.toUpperCase() === q.issue.toUpperCase(), "auth")
        return r
      },
      verify: (r) => [key(r.id, r.version)],
    })
    reg.register({
      ...privateRead,
      permission: "work",
      name: "search_work",
      description:
        "Search the recent index of open Plane work assigned to us. Use work_item to recheck status. At most 15 matches.",
      credential: "plane",
      deadline: 7000,
      input: z.object({ query: z.string().max(120) }).strict(),
      result: z.array(taskSnapshot),
      execute: (q) => tasks.search(q.query),
      verify: (rows) => rows.map((r) => key(r.id, r.version)),
    })
  }
  if (library.ports.size)
    reg.register({
      ...privateRead,
      permission: "library",
      name: "library_status",
      description:
        "Look for an exact book format or a movie or TV season. A queue entry does not establish library availability.",
      credential: "media",
      deadline: 6500,
      input: z.object({ item: mediaSearch }).strict(),
      result: z.object({
        state: z.enum([
          "missing",
          "ambiguous",
          "blocked",
          "available",
          "queued",
          "approval",
          "importing",
          "unknown",
        ]),
        url: z.string().optional(),
        ref: z.string().min(1),
      }),
      execute: (q, ctx) => library.inspect(q.item, ctx.signal),
      verify: (r) => [r.ref],
    })
  if (printing.port)
    reg.register({
      ...privateRead,
      permission: "printer",
      name: "printer_status",
      credential: "printer.status",
      description: "Read live printer state and progress. Separate from any request to start a job.",
      input: z.object({}).strict(),
      result: z.object({
        checked: z.int(),
        state: z.string(),
        target: z.string(),
        progress: z.number().min(0).max(100).optional(),
      }),
      execute: (_, ctx) => printing.inspect(ctx.signal),
      verify: (r) => [key(r)],
    })
  if (!records) return
  if (records.config.tracker)
    reg.register({
      ...privateRead,
      permission: "personal",
      name: "location_now",
      description:
        "Latest verified owner tracker fix, age and precision. A stale fix can only describe a previous location.",
      input: z.object({}).strict(),
      result: fix,
      deadline: 1800,
      credential: "home",
      execute: async (_, ctx) => {
        requireThat(locate.test(ctx.run.text), "auth")
        privateReading(ctx)
        const result = await records.location(ctx.signal)
        if (result.state === "fresh") privateReading(ctx, result.observed + 5 * 60_000)
        const exact =
          exactPosition.test(ctx.run.text) && result.state === "fresh" && result.accuracy !== undefined
        return {
          ...result,
          latitude: exact ? result.latitude : undefined,
          longitude: exact ? result.longitude : undefined,
        }
      },
      verify: (r) => [r.ref],
    })
  const readable = records.config.sources.filter((s) => s !== "balances" && s !== "transactions")
  if (readable.length) {
    reg.register({
      ...privateRead,
      permission: "personal",
      name: "personal_records",
      description:
        "Owner-only memory readings for this question. Times are epoch milliseconds. Empty, partial and stale are distinct. Do not infer present location from visits.",
      input: z
        .object({
          source: z.enum(readable),
          from: z.int().positive().optional(),
          until: z.int().positive().optional(),
          limit: z.int().min(1).max(50).optional(),
        })
        .strict(),
      credential: "memory.read",
      result: lifeRead,
      execute: async (q, ctx) => {
        const source = series.parse(q.source)
        requireThat(intent[source]?.test(ctx.run.text), "auth")
        if (!["weather", "listening"].includes(source)) privateReading(ctx)
        const read = await records.read({ ...q, source }, ctx.signal)
        if (source === "visits" || source === "places")
          for (const row of read.rows) {
            if (!exactPosition.test(ctx.run.text)) {
              delete row.values.latitude
              delete row.values.longitude
            }
            if (!/\b(?:address(?:es)?|street)\b/i.test(ctx.run.text)) delete row.values.address
          }
        return read
      },
      verify: (r) => r.rows.map((x) => x.ref),
    })
  }
}
