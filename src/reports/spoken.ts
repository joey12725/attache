import { assistantName } from "../core/names.ts"
// Spoken-form facts. A model-written show must keep every number, date,
// name and caveat of the brief and add none. Speech spells numbers out
// ("eleven thirty-five", "twelve ninety-five"), so both sides are reduced to
// sequences of integer components before they are compared.

const small = [
  "zero",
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
  "thirteen",
  "fourteen",
  "fifteen",
  "sixteen",
  "seventeen",
  "eighteen",
  "nineteen",
]
const tensWords = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"]
const ordinalWords: Record<string, number> = {
  first: 1,
  second: 2,
  third: 3,
  fourth: 4,
  fifth: 5,
  sixth: 6,
  seventh: 7,
  eighth: 8,
  ninth: 9,
  tenth: 10,
  eleventh: 11,
  twelfth: 12,
  thirteenth: 13,
  fourteenth: 14,
  fifteenth: 15,
  sixteenth: 16,
  seventeenth: 17,
  eighteenth: 18,
  nineteenth: 19,
  twentieth: 20,
  thirtieth: 30,
  fortieth: 40,
  fiftieth: 50,
  sixtieth: 60,
  seventieth: 70,
  eightieth: 80,
  ninetieth: 90,
}
// "first", "second" and "third" are ordinary words unless they follow a
// month or a tens word ("December first", "twenty-second").
const ambiguous = new Set(["first", "second", "third"])
export const months = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
]
export const weekdays = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"]
const monthIndex = (word: string) => {
  const w = word.toLowerCase().replace(/\.$/, "")
  const i = months.findIndex(
    (m) => m === w || (w.length >= 3 && m.startsWith(w) && (w.length === 3 || w === "sept")),
  )
  return i < 0 ? undefined : i
}
const weekdayIndex = (word: string) => {
  const w = word.toLowerCase().replace(/\.$/, "")
  const i = weekdays.findIndex(
    (d) =>
      d === w ||
      (w.length >= 3 &&
        d.startsWith(w) &&
        ["sun", "mon", "tue", "tues", "wed", "thu", "thur", "thurs", "fri", "sat"].includes(w)),
  )
  return i < 0 ? undefined : i
}

export type Part = { value: number; start: number; end: number }
type Token = { text: string; lower: string; start: number; end: number }
const tokenPattern = /\d+(?:[.,:]\d+)*(?:st|nd|rd|th)?|[A-Za-z]+(?:['’][A-Za-z]+)*/g
export function tokens(text: string): Token[] {
  return [...text.matchAll(tokenPattern)].map((m) => ({
    text: m[0],
    lower: m[0].toLowerCase().replace(/’/g, "'"),
    start: m.index,
    end: m.index + m[0].length,
  }))
}

// Integer components of a written or spoken number, in order. Digits are
// split at clock colons and decimal points. Words follow how people say
// numbers: "twelve ninety-five" is 12, 95 and "two thousand twenty-six" is 2026.
export function numberParts(text: string): Part[] {
  const out: Part[] = []
  type Acc = {
    hi: number
    v: number
    start: number
    end: number
    kind: "unit" | "tens" | "hundred" | "thousand" | "done"
  }
  let acc: Acc | undefined
  const flush = () => {
    if (acc) out.push({ value: acc.hi + acc.v, start: acc.start, end: acc.end })
    acc = undefined
  }
  const list = tokens(text)
  list.forEach((t, i) => {
    const gap = i ? text.slice(list[i - 1].end, t.start) : ""
    if (!/^[\s\-‐]*$/.test(gap)) flush()
    if (/^\d/.test(t.text)) {
      flush()
      const bare = t.text.replace(/(?:st|nd|rd|th)$/, "")
      const grouped = /^\d{1,3}(?:,\d{3})+$/.test(bare)
      const pieces = grouped ? [bare.replace(/,/g, "")] : bare.split(/[.,:]/)
      for (const p of pieces) if (p) out.push({ value: Number(p), start: t.start, end: t.end })
      return
    }
    const w = t.lower
    const prev = list[i - 1]?.lower
    if (w === "and" && acc && (acc.kind === "hundred" || acc.kind === "thousand")) return
    if ((w === "oh" || w === "o") && acc) {
      flush()
      out.push({ value: 0, start: t.start, end: t.end })
      return
    }
    if (w === "point" && acc) return flush()
    const unit = small.indexOf(w)
    // "the thirties" names the decade.
    const ten = tensWords.indexOf(/ies$/.test(w) ? w.slice(0, -3) + "y" : w)
    const ord = ordinalWords[w]
    const extend = (value: number) => {
      acc!.v += value
      acc!.end = t.end
    }
    if (ord !== undefined) {
      if (ambiguous.has(w) && acc?.kind !== "tens" && !(prev && monthIndex(prev) !== undefined))
        return flush()
      if (acc && ((acc.kind === "tens" && ord < 10) || acc.kind === "hundred" || acc.kind === "thousand")) {
        extend(ord)
        return flush()
      }
      flush()
      out.push({ value: ord, start: t.start, end: t.end })
      return
    }
    if (unit >= 0) {
      if (acc && ((acc.kind === "tens" && unit < 10) || acc.kind === "hundred" || acc.kind === "thousand")) {
        extend(unit)
        acc.kind = "done"
        return
      }
      flush()
      acc = { hi: 0, v: unit, start: t.start, end: t.end, kind: unit < 10 ? "unit" : "done" }
      if (unit >= 10) acc.kind = "unit"
      return
    }
    if (ten >= 2) {
      if (acc && (acc.kind === "hundred" || acc.kind === "thousand")) {
        extend(ten * 10)
        acc.kind = "tens"
        return
      }
      flush()
      acc = { hi: 0, v: ten * 10, start: t.start, end: t.end, kind: "tens" }
      return
    }
    if (w === "hundred") {
      if (acc && acc.v > 0 && acc.v < 100 && acc.kind !== "hundred") {
        acc.v *= 100
        acc.end = t.end
        acc.kind = "hundred"
      } else if (!acc && prev === "a") acc = { hi: 0, v: 100, start: t.start, end: t.end, kind: "hundred" }
      else flush()
      return
    }
    if (w === "thousand" || w === "million") {
      const scale = w === "thousand" ? 1000 : 1_000_000
      if (acc) {
        acc.hi = (acc.hi + acc.v) * scale
        acc.v = 0
        acc.end = t.end
        acc.kind = "thousand"
      } else if (prev === "a") acc = { hi: scale, v: 0, start: t.start, end: t.end, kind: "thousand" }
      return
    }
    flush()
  })
  flush()
  return out
}

// ---- Facts of one brief item -------------------------------------------------

export type NumberFact = {
  kind: "number"
  label: string
  // Any one of these component sequences, said contiguously, covers it.
  alternatives: number[][]
  // The written digits ("$12", "11:35") and any unit suffix (" pm", "%"),
  // when the brief used digits. Captions restore them.
  written?: string
  suffix?: string
  unit?: "money" | "time" | "percent" | "degrees"
}
export type DateFact = {
  kind: "date"
  label: string
  month?: number
  day?: number
  weekday?: number
  relative: string[]
}
export type NameFact = { kind: "name"; label: string; words: string[] }
export type CaveatFact = { kind: "caveat"; label: string; family: keyof typeof caveats }
export type Fact = NumberFact | DateFact | NameFact | CaveatFact

export const caveats = {
  uncertain:
    /\b(?:maybe|might|may|possibly|probably|likely|unlikely|tentative(?:ly)?|unconfirmed|pending|yet|unless|if|unknown|unclear|flagged|hasn't|haven't|isn't|not|no)\b/i,
  approximate:
    /\b(?:about|around|roughly|approximately|nearly|almost|near|a little|just over|just under|or so|ish|close to|a bit)\b/i,
  negative: /\b(?:not|no|never|without|none|nothing|neither|nor|\w+n't|cannot)\b/i,
} as const
const caveatCues: [RegExp, keyof typeof caveats][] = [
  [
    /\b(?:maybe|might|possibly|probably|likely|unlikely|tentative(?:ly)?|unconfirmed|pending|not yet|unless|only if|unknown|unclear)\b/i,
    "uncertain",
  ],
  [
    /\b(?:about|around|roughly|approximately|nearly|almost|a little over|just over|just under)\b/i,
    "approximate",
  ],
  [
    /\b(?:not|never|no|without|haven['’]t|hasn['’]t|isn['’]t|aren['’]t|won['’]t|don['’]t|doesn['’]t|didn['’]t|can['’]t)\b/i,
    "negative",
  ],
]

// Common sentence openers and words that are capitalized only because they
// start a sentence or a heading. Everything else capitalized is a name.
const common = new Set(
  (
    "a an and as at be but by for from he her his how i if in is it its just make bring keep leave check confirm " +
    "clear new no not of on one or our she so that the their them then there these they this those to today tonight " +
    "tomorrow up we what when where which who why with you your all also any are both can could do each every few " +
    "here let more most much my next now only other out over plus same see some still take than try two three four five " +
    "six seven eight nine ten use was were will would yes after before during until while once again another first last " +
    "line wind unknown portable broad mom’s mom's dad's dad am pm a.m p.m ok okay good morning sample edition " +
    "free fresh repair repairs jobs skipped news made odds ends loose reach worth going headline"
  ).split(" "),
)
const titles = new Set([
  "mr",
  "mrs",
  "ms",
  "dr",
  "mister",
  "missus",
  "miss",
  "doctor",
  "saint",
  "st",
  "mount",
  "mt",
])
// Spelled-out acronyms are capital letters with spaces ("U C L A").
const singleLetters = /\b(?:[A-Z]\.?\s+){1,6}[A-Z]\b\.?/g
// Lowercase words of a text, with spelled-out letters joined ("U C L A" → ucla).
export function vocabulary(text: string) {
  const joined = text.replace(singleLetters, (m) => " " + m.replace(/[\s.]/g, "") + " ")
  const words = new Set<string>()
  for (const t of tokens(joined)) {
    const w = t.lower.replace(/'s$/, "")
    words.add(w)
    for (const piece of w.split(/[-']/)) if (piece) words.add(piece)
  }
  return words
}

function nameFacts(text: string): NameFact[] {
  const facts: NameFact[] = []
  const list = tokens(text)
  let run: Token[] = []
  const end = () => {
    // Drop leading common words that are capitalized only by position.
    while (run.length && common.has(run[0].lower.replace(/'s$/, "")) && runStartsSentence(run[0])) run.shift()
    const words = run
      .map((t) => t.lower.replace(/'s$/, ""))
      .filter(
        (w) =>
          !common.has(w) &&
          !titles.has(w) &&
          monthIndex(w) === undefined &&
          weekdayIndex(w) === undefined &&
          !/^\d/.test(w),
      )
    if (words.length) facts.push({ kind: "name", label: run.map((t) => t.text).join(" "), words })
    run = []
  }
  const runStartsSentence = (t: Token) => {
    const before = text.slice(0, t.start).trimEnd()
    return !before || /[.!?:;—–·"“”]$/.test(before)
  }
  list.forEach((t, i) => {
    const gap = i ? text.slice(list[i - 1].end, t.start) : ""
    const capital = /^[A-Z]/.test(t.text) && !/^\d/.test(t.text)
    if (run.length && (!capital || !/^[\s.]*$/.test(gap) || /[.]\s/.test(gap))) end()
    if (capital) run.push(t)
  })
  end()
  // A single capitalized word that only opens a sentence is a name only when
  // it is not an ordinary word elsewhere in lower case.
  const lower = vocabulary(text.replace(/\b[A-Z]\w*/g, ""))
  return facts.filter((f) => f.words.some((w) => !lower.has(w) || f.words.length > 1))
}

const monthPattern =
  "(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)"
const dayPattern = "(?:Sun|Mon|Tues?|Wed|Thu(?:rs?)?|Fri|Sat)(?:day|nesday|rsday|urday|sday)?"

// Every fact a show must say for one brief item. `date` is the edition's
// local date (YYYY-MM-DD) so "today" and "tomorrow" can stand in for it.
export function factsOf(text: string, date: string): Fact[] {
  const facts: Fact[] = []
  const edition = new Date(date + "T12:00:00Z")
  const relativeFor = (month?: number, day?: number, weekday?: number) => {
    const out: string[] = []
    for (const [offset, words] of [
      [0, ["today", "tonight", "this morning", "this afternoon", "this evening"]],
      [1, ["tomorrow"]],
    ] as const) {
      const d = new Date(edition.getTime() + offset * 86_400_000)
      const same =
        (month === undefined || month === d.getUTCMonth()) &&
        (day === undefined || day === d.getUTCDate()) &&
        (weekday === undefined || weekday === d.getUTCDay())
      if (same) out.push(...words)
    }
    return out
  }
  let rest = text
  const consume = (start: number, end: number) => {
    rest = rest.slice(0, start) + " ".repeat(end - start) + rest.slice(end)
  }
  // Weekday names, with an optional month and day that follow.
  for (const m of text.matchAll(
    new RegExp(
      "\\b(" + dayPattern + ")\\b\\.?,?(?:\\s+(" + monthPattern + ")\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b)?",
      "g",
    ),
  )) {
    const weekday = weekdayIndex(m[1])
    if (weekday === undefined) continue
    // "Sun" and "Sat" abbreviate days only beside a date.
    if (/^(?:sun|sat)$/i.test(m[1]) && !m[2]) continue
    const month = m[2] ? monthIndex(m[2]) : undefined
    const day = m[3] ? Number(m[3]) : undefined
    facts.push({
      kind: "date",
      label: m[0].trim(),
      weekday,
      month,
      day,
      relative: relativeFor(month, day, weekday),
    })
    consume(m.index, m.index + m[0].length)
  }
  for (const m of rest.matchAll(
    new RegExp("\\b(" + monthPattern + ")\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b", "g"),
  )) {
    const month = monthIndex(m[1])!
    const day = Number(m[2])
    facts.push({ kind: "date", label: m[0], month, day, relative: relativeFor(month, day) })
    consume(m.index, m.index + m[0].length)
  }
  for (const m of rest.matchAll(
    /\b(January|February|April|June|July|August|September|October|November|December)\b/g,
  )) {
    facts.push({ kind: "date", label: m[0], month: monthIndex(m[1]), relative: [] })
    consume(m.index, m.index + m[0].length)
  }
  // Written numbers: money, clock times, decimals, percentages, plain integers.
  const numeric =
    /(\$)?(\d{1,3}(?:,\d{3})+|\d+)(?::(\d{2}))?(?:\.(\d+))?(?:st|nd|rd|th)?(\s?(?:%|percent|°[FC]?|degrees|[ap]\.?m\.?\b|AM\b|PM\b|h\b))?/gi
  for (const m of rest.matchAll(numeric)) {
    const whole = Number(m[2].replace(/,/g, ""))
    const suffix = (m[5] ?? "").trim().toLowerCase()
    const unit: NumberFact["unit"] = m[1]
      ? "money"
      : m[3] || /^[ap]/.test(suffix)
        ? "time"
        : suffix === "%" || suffix === "percent"
          ? "percent"
          : suffix.startsWith("°") || suffix === "degrees"
            ? "degrees"
            : undefined
    let alternatives: number[][]
    if (m[3] !== undefined) {
      const minutes = Number(m[3])
      alternatives = [[whole, minutes]]
      if (minutes === 0) alternatives.push([whole])
      if (minutes > 0 && minutes < 10) alternatives.push([whole, 0, minutes])
      if (whole > 12) alternatives.push(...alternatives.map(([h, ...r]) => [h - 12, ...r]))
    } else alternatives = spokenInteger(whole)
    if (m[4] !== undefined) {
      const frac = m[4]
      const cents = Number(frac)
      alternatives = alternatives.flatMap((a) =>
        m[1] && cents === 0
          ? [a]
          : [
              [...a, cents],
              [...a, ...frac.split("").map(Number)],
            ],
      )
    }
    const written =
      (m[1] ?? "") + m[2] + (m[3] !== undefined ? ":" + m[3] : "") + (m[4] !== undefined ? "." + m[4] : "")
    facts.push({ kind: "number", label: m[0].trim(), alternatives, written, suffix: m[5], unit })
    consume(m.index, m.index + m[0].length)
  }
  // Numbers the brief already spells out. "One" is too idiomatic to require.
  for (const p of numberParts(rest)) {
    if (p.value < 2) continue
    facts.push({ kind: "number", label: rest.slice(p.start, p.end), alternatives: spokenInteger(p.value) })
  }
  facts.push(...nameFacts(text))
  for (const [cue, family] of caveatCues) {
    const m = cue.exec(text)
    if (m) facts.push({ kind: "caveat", label: m[0], family })
  }
  return facts
}
// How a person might say an integer: 240 is "two forty" or "two hundred
// forty", 2026 is "twenty twenty-six" or "two thousand twenty-six".
export function spokenInteger(n: number): number[][] {
  const out = [[n]]
  if (n >= 100 && n <= 9999 && n % 100 !== 0) out.push([Math.floor(n / 100), n % 100])
  if (n >= 1000 && n <= 9999 && n % 100 > 0 && n % 100 < 10) out.push([Math.floor(n / 100), 0, n % 100])
  if (n >= 1000 && n <= 9999 && n % 1000 === 0) out.push([n / 1000, 1000])
  return out
}

// Where a component sequence occurs in spoken parts, as [first, last] indexes.
export function findSequence(parts: Part[], seq: number[]) {
  const hits: [number, number][] = []
  for (let i = 0; i + seq.length <= parts.length; i++) {
    if (seq.every((v, k) => parts[i + k].value === v)) hits.push([i, i + seq.length - 1])
  }
  return hits
}

export type Coverage = { missing: Fact[]; matched: { fact: NumberFact; start: number; end: number }[] }
// Which facts a spoken passage covers. Number matches report their spans so
// captions can show the brief's own digits.
export function coverage(spoken: string, facts: Fact[]): Coverage {
  const parts = numberParts(spoken)
  const words = vocabulary(spoken)
  const lower = spoken.toLowerCase().replace(/’/g, "'")
  const missing: Fact[] = []
  const matched: Coverage["matched"] = []
  for (const fact of facts) {
    if (fact.kind === "number") {
      const hits = fact.alternatives.flatMap((a) => findSequence(parts, a).map((h) => ({ h, len: a.length })))
      if (!hits.length) missing.push(fact)
      for (const { h } of hits) matched.push({ fact, start: parts[h[0]].start, end: parts[h[1]].end })
    } else if (fact.kind === "date") {
      const relative = fact.relative.some((r) => new RegExp("\\b" + r + "\\b").test(lower))
      const month =
        fact.month === undefined || words.has(months[fact.month]) || words.has(months[fact.month].slice(0, 3))
      const day = fact.day === undefined || parts.some((p) => p.value === fact.day)
      const weekday = fact.weekday === undefined || words.has(weekdays[fact.weekday])
      // A named weekday or "today"/"tomorrow" can carry a date. The day
      // number still needs its month when no weekday or relative word does.
      const ok =
        relative ||
        (fact.weekday !== undefined ? weekday && (fact.month === undefined || (month && day)) : month && day)
      if (!ok) missing.push(fact)
    } else if (fact.kind === "name") {
      if (!fact.words.some((w) => words.has(w))) missing.push(fact)
    } else if (!caveats[fact.family].test(lower)) missing.push(fact)
  }
  return { missing, matched }
}

// Names, months, weekdays and numbers above ten the brief never mentions.
export function additions(spoken: string, brief: string, date: string, extraWords: string[] = []) {
  const problems: string[] = []
  const allowed = new Set<number>()
  for (const p of numberParts(brief)) allowed.add(p.value)
  for (const f of factsOf(brief, date))
    if (f.kind === "number") for (const a of f.alternatives) for (const v of a) allowed.add(v)
  const [y, mo, d] = date.split("-").map(Number)
  for (const v of [y, Math.floor(y / 100), y % 100, mo, d, d + 1]) allowed.add(v)
  for (const p of numberParts(spoken))
    if (p.value > 10 && !allowed.has(p.value))
      problems.push("the number " + spoken.slice(p.start, p.end) + " is not in the brief")
  const known = vocabulary(brief)
  for (const w of extraWords) known.add(w.toLowerCase())
  const edition = new Date(date + "T12:00:00Z")
  for (const offset of [0, 1]) {
    const day = new Date(edition.getTime() + offset * 86_400_000)
    known.add(weekdays[day.getUTCDay()])
    known.add(months[day.getUTCMonth()])
  }
  const briefDates = factsOf(brief, date).filter((f): f is DateFact => f.kind === "date")
  for (const f of briefDates) {
    if (f.month !== undefined) known.add(months[f.month])
    if (f.weekday !== undefined) known.add(weekdays[f.weekday])
  }
  // The host may always say its own configured name.
  const self = new Set(
    assistantName()
      .toLowerCase()
      .split(/[^\p{L}]+/u)
      .flatMap((x) => [x, x.normalize("NFD").replace(/\p{M}/gu, "")])
      .filter(Boolean),
  )
  const list = tokens(spoken.replace(singleLetters, (m) => " " + m.replace(/[\s.]/g, "").toUpperCase() + " "))
  for (const t of list) {
    const w = t.lower.replace(/'s$/, "")
    const isMonth = months.includes(w) && w !== "may" && w !== "march"
    const isDay = weekdays.includes(w)
    if ((isMonth || isDay) && !known.has(w)) problems.push(t.text + " is not in the brief")
    if (
      isMonth ||
      isDay ||
      !/^[A-Z]/.test(t.text) ||
      common.has(w) ||
      titles.has(w) ||
      /^i(?:'\w+)?$/.test(w) ||
      self.has(w)
    )
      continue
    const before = spoken.slice(0, t.start).trimEnd()
    if (!before || /[.!?:;—"“”…]$/.test(before)) continue
    if (!known.has(w) && !w.split(/[-']/).every((p) => known.has(p)))
      problems.push("the name " + t.text + " is not in the brief")
  }
  return [...new Set(problems)]
}
