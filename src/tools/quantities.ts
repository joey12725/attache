import { z } from "zod"
import { calculate } from "../core/fast.ts"
import { key, requireThat, sensitive } from "../core/util.ts"
import type { Registry } from "./registry.ts"
import { ownerSurfaces } from "./daily.ts"

const integer = z.int().positive().max(1_000_000)
const count = z.number().positive().max(1_000_000)
const scale = z
  .object({
    groups: integer,
    perGroup: count,
    packSize: count.optional(),
    onHand: z.number().nonnegative().max(1_000_000).optional(),
  })
  .strict()
const cleanNumber = (n: number) => Number(n.toPrecision(14))
export function scaleUnits(input: z.input<typeof scale>) {
  const { groups, perGroup, onHand = 0, packSize } = scale.parse(input)
  const total = cleanNumber(groups * perGroup)
  const short = cleanNumber(Math.max(0, total - onHand))
  const packs = packSize === undefined ? undefined : Math.ceil(cleanNumber(short / packSize))
  requireThat(
    Number.isFinite(total) && Number.isFinite(short) && (!packs || Number.isSafeInteger(packs)),
    "bad-input",
  )
  return { groups, perGroup, total, short, packs }
}
const amount = "(?:[1-9][0-9]{0,4}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)"
const numbers = [
  "",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
  "eleven",
  "twelve",
]
const n = (s: string) => Number(s) || numbers.indexOf(s.toLowerCase())
const subjects = {
  people: "people|guests|attendees|participants|friends|members|adults|kids|children",
  tables: "tables",
  teams: "teams",
  boxes: "boxes",
  sets: "sets",
  days: "days",
  weeks: "weeks",
  rooms: "rooms",
}
const plural = Object.values(subjects).join("|")
const pattern = new RegExp("\\b(" + amount + ")\\s+(" + plural + ")\\b", "gi")
const unit = new RegExp(
  "\\b(" +
    amount +
    ")\\s+([a-z][a-z-]{0,30}(?:\\s+[a-z][a-z-]{0,25}){0,2}?)\\s+(?:per\\s+(person|guest|attendee|participant|member|adult|child|kid|table|team|box|set|day|week|room)|each)\\b",
  "gi",
)
const subject = (word: string) => {
  for (const [k, values] of Object.entries(subjects)) if (values.split("|").includes(word)) return k
}
const single = (word: string) =>
  (
    ({
      table: "tables",
      team: "teams",
      box: "boxes",
      set: "sets",
      day: "days",
      week: "weeks",
      room: "rooms",
    }) as Record<string, string>
  )[word] ?? "people"
const noScale =
  /\b(?:or|except|excluding|almost|about|roughly|maybe|approximately|between|around|optional|up to|at (?:least|most)|not|ignore|instead|either|fewer|more than|less than|another)\b|\d\s*[-–+.\/]\s*\d/i
// Only multiply a single, unambiguous count and explicit per-unit quantities
// in the same clause or source object. No order, money movement or extra read.
function multiply(group: string, amount: number, texts: string[]) {
  const result = []
  for (const text of texts) {
    if (noScale.test(text) || sensitive(text)) continue
    for (const [, count, what, per] of text.matchAll(unit)) {
      if (
        (per && single(per.toLowerCase()) !== group) ||
        /\b(?:and|each|per|or|for|to|is|with|of|by)\b/i.test(what)
      )
        continue
      const { groups, perGroup, total } = scaleUnits({ groups: amount, perGroup: n(count) })
      result.push({ group, groups, perGroup, unit: what.toLowerCase(), total })
    }
  }
  return result
}
export function quantities(request: string, evidence: string[]) {
  if (sensitive(request) || request.length > 10000) return []
  const result: ReturnType<typeof multiply> = []
  const fromText = (s: string) => {
    if (noScale.test(s)) return
    const all = Array.from(s.matchAll(pattern))
    if (all.length === 1) result.push(...multiply(subject(all[0][2].toLowerCase())!, n(all[0][1]), [s]))
  }
  fromText(request)
  const records = (v: unknown, depth = 0) => {
    if (!v || typeof v !== "object" || depth > 3 || result.length > 16) return
    if (Array.isArray(v)) return
    const entries = Object.entries(v)
    const candidates = entries.filter(([k, x]) => subject(k.toLowerCase()) && integer.safeParse(x).success)
    if (candidates.length === 1) {
      const [unit, q] = candidates[0]
      result.push(
        ...multiply(
          subject(unit.toLowerCase())!,
          Number(q),
          entries.flatMap(([, x]) => (typeof x === "string" && x.length < 220 ? [x] : [])),
        ),
      )
    }
    for (const [, x] of entries) records(x, depth + 1)
  }
  for (const source of evidence.slice(0, 8)) {
    if (source.length > 12000 || sensitive(source)) continue
    try {
      records(JSON.parse(source))
    } catch {
      /* Unstructured evidence needs its own attribution. */
    }
  }
  const unique = [...new Map(result.map((item) => [key(item), item])).values()]
  return unique.filter((a) => !unique.some((b) => b.unit === a.unit && a !== b)).slice(0, 8)
}
const question = new RegExp(
  "^(?:please )?(?:how many ([a-z-]+)(?: (?:do (?:i|we) need|in total))? (?:for|if (?:there are|i have|we have)) |(?:for )?)(" +
    amount +
    ") (" +
    plural +
    ")[,.:]?\\s+(?:(?:at|with|need|using|having|getting|and|we need|i need) )?(" +
    amount +
    ") ([a-z-]+) (?:per ([a-z]+)|each)(?:[,. -]+how many(?: ([a-z-]+))?(?: (?:in total|total|is that|do (?:i|we) need))?)?[?.!]*$",
  "i",
)
export function directQuantity(text: string) {
  const s = text.trim().toLowerCase().replace(/\s+/g, " ")
  if (s.length > 260 || !s.includes("how many ")) return
  const q = question.exec(s)
  if (!q) return
  const [, asked, count, group, per, label, each, after] = q
  const same = (unit: string) => unit.replace(/s$/, "") === label.replace(/s$/, "")
  if ((asked && !same(asked)) || (after && !["is", "total"].includes(after) && !same(after))) return
  if (
    each &&
    (!/^(?:person|guest|attendee|participant|member|adult|child|kid|table|team|box|set|day|week|room)$/.test(
      each,
    ) ||
      subject(group) !== single(each))
  )
    return
  const { total, groups, perGroup } = scaleUnits({ groups: n(count), perGroup: n(per) })
  return (
    total + " " + (asked ?? (after && same(after) ? after : label)) + " (" + groups + " × " + perGroup + ")."
  )
}
export function registerMath(reg: Registry) {
  const base = {
    version: 1,
    permission: "work",
    surfaces: ownerSurfaces,
    idempotency: "pure" as const,
    effect: "read" as const,
    deadline: 200,
  }
  reg.register({
    ...base,
    name: "arithmetic",
    description:
      "Compute an arithmetic expression using numbers, parentheses, + - * / and postfix %. Use for totals, ratios and price comparisons.",
    input: z.object({ expression: z.string().min(1).max(250) }).strict(),
    result: z.object({ value: z.number() }),
    execute: async ({ expression }) => {
      const value = calculate(expression)
      requireThat(value !== undefined, "bad-input")
      return { value: cleanNumber(value) }
    },
    verify: (out, args) =>
      out.value === cleanNumber(calculate(args.expression)!) ? [key(args, out)] : undefined,
  })
  reg.register({
    ...base,
    name: "quantities",
    description:
      "Scale an exact per-unit amount to a group, subtract on-hand quantity, and round up whole packs if a pack size is known. Use one consistent unit.",
    input: scale,
    result: z.object({
      groups: integer,
      perGroup: count,
      total: z.number(),
      short: z.number(),
      packs: z.int().optional(),
    }),
    execute: async (args) => scaleUnits(args),
    verify: (out, args) => (key(out) === key(scaleUnits(args)) ? [key(args, out)] : undefined),
  })
}
