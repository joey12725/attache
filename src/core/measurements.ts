import { wakePrefix } from "./names.ts"
type Group = "length" | "volume" | "mass" | "time" | "temperature"
type Unit = { group: Group; scale: number; label: string; singular?: string; name: string; offset: number }
const units = new Map<string, Unit>()
function unit(group: Group, scale: number, label: string, aliases: string, singular?: string, offset = 0) {
  const names = aliases.split("|")
  const measure = { name: names[0], group, scale, label, singular, offset }
  for (const name of names) units.set(name, measure)
}
// US customary liquid measures. Keep the canonical quantity unrounded until
// display so a second conversion never rescales the displayed approximation.
const gallon = 3.785411784
unit("volume", 1, "L", "l|liter|liters|litre|litres")
unit("volume", 0.001, "mL", "ml|milliliter|milliliters|millilitre|millilitres")
unit(
  "volume",
  gallon / 4,
  "US liquid quarts",
  "qt|qts|quart|quarts|us liquid quarts|us quarts",
  "US liquid quart",
)
unit("volume", gallon, "US gallons", "gal|gallon|gallons|us gallon|us gallons", "US gallon")
unit("volume", gallon / 8, "US pints", "pt|pint|pints|us pint|us pints", "US pint")
unit("volume", gallon / 16, "US cups", "cup|cups|us cup|us cups", "US cup")
unit(
  "volume",
  gallon / 128,
  "US fl oz",
  "fl oz|fl. oz|floz|fluid ounces|fluid ounce|us fluid ounce|us fluid ounces",
)
unit("volume", gallon / 256, "US tbsp", "tbsp|tbsps|tbs|tablespoon|tablespoons")
unit("volume", gallon / 768, "US tsp", "tsp|tsps|teaspoon|teaspoons")
unit("length", 0.3048, "ft", "ft|foot|feet")
unit("length", 0.9144, "yd", "yd|yds|yard|yards")
unit("length", 1609.344, "mi", "mi|mile|miles")
unit("length", 0.0254, "in", "in|inch|inches")
unit("length", 1, "m", "m|meters|meter|metres|metre")
unit("length", 1000, "km", "km|kilometer|kilometers|kilometres|kilometre")
unit("length", 0.01, "cm", "cm|centimeter|centimeters|centimetre|centimetres")
unit("length", 0.001, "mm", "mm|millimeter|millimeters|millimetre|millimetres")
unit("mass", 1, "kg", "kg|kgs|kilo|kilos|kilogram|kilograms")
unit("mass", 0.45359237, "lb", "lb|lbs|pound|pounds")
unit("mass", 0.45359237 / 16, "oz", "oz|ounce|ounces")
unit("mass", 0.001, "g", "g|gram|grams")
unit("mass", 0.000001, "mg", "mg|milligram|milligrams")
unit("time", 1, "seconds", "s|sec|secs|second|seconds", "second")
unit("time", 60, "minutes", "min|mins|minute|minutes", "minute")
unit("time", 3600, "hours", "h|hr|hrs|hour|hours", "hour")
unit("time", 86400, "days", "day|days", "day")
unit("time", 604800, "weeks", "week|weeks", "week")
unit("temperature", 1, "°C", "c|celsius|centigrade")
unit("temperature", 5 / 9, "°F", "f|fahrenheit", undefined, -32)
unit("temperature", 1, "K", "k|kelvin", undefined, -273.15)

const labels = [...units.keys()]
  .sort((a, b) => b.length - a.length)
  .map((s) => s.replaceAll(".", "\\."))
  .join("|")
const count = "(?:\\d*\\.\\d+|\\d+)"
const amount = "(?:-?)(?:(?:(\\d+) )?(\\d+)\\s*/\\s*(\\d+)|(" + count + "))"
const piece = new RegExp("^(" + amount + ")\\s*(" + labels + ")(?= |$|\\+)")
const from = new RegExp(
  "^(?:how many|how much) (" + labels + ") (?:is|are in|are|in|do i get from|does) (.+)$",
)
const to = new RegExp("^(.+) (?:in|to|as|into) (" + labels + ")$")
const numbers =
  "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(
    " ",
  )
const tens = "twenty thirty forty fifty sixty seventy eighty ninety".split(" ")
const compound = new RegExp(
  "\\b(" + tens.join("|") + ")(?:[ -](" + numbers.slice(1, 10).join("|") + "))?\\b",
  "g",
)
const vulgar: Record<string, string> = {
  "½": "1/2",
  "⅓": "1/3",
  "⅔": "2/3",
  "¼": "1/4",
  "¾": "3/4",
  "⅛": "1/8",
  "⅜": "3/8",
  "⅝": "5/8",
  "⅞": "7/8",
}
const denominator: Record<string, number> = {
  half: 2,
  halves: 2,
  third: 3,
  quarter: 4,
  fourth: 4,
  eighth: 8,
  sixteenth: 16,
}

export function spokenNumber(input: string) {
  return input
    .replace(compound, (_, hi, lo) =>
      (20 + 10 * tens.indexOf(hi) + (lo ? numbers.indexOf(lo) : 0)).toString(),
    )
    .replace(/\b[a-z]+\b/g, (w) => (numbers.includes(w) ? String(numbers.indexOf(w)) : w))
    .replace(/\b(\d+) point ((?:\d ){0,7}\d+)\b/g, (_, a, b) => a + "." + b.replaceAll(" ", ""))
}
function normalize(input: string) {
  return spokenNumber(
    input
      .trim()
      .toLowerCase()
      .replace(/[?!.]+$/, "")
      .replaceAll("’", "'")
      .replaceAll("−", "-")
      .replace(wakePrefix(), "")
      .replace(
        /^(?:(?:can|could|would) you )?(?:please )?(?:tell me )?(?:what(?:'s| is| are)|convert|calculate)?\s*/,
        "",
      )
      .replace(/\s*°\s*|\bdegrees?\s+/g, " ")
      .replace(/([\d])\s*['′]/g, "$1 ft ")
      .replace(/([\d])\s*["″]/g, "$1 in ")
      .replace(/[½⅓⅔¼¾⅛⅜⅝⅞]/g, (x) => " " + vulgar[x] + " ")
      .replace(/\b(?:minus|negative) /g, "-")
      .replace(/\bplus\b/g, "+"),
  )
    .replace(
      /\b(?:(\d+|a)[ -])?(half|halves|thirds?|quarters?|fourths?|eighths?|sixteenths?)\b(?: (?:of )?an?\b)?/g,
      (_, n, d) => String(n && n !== "a" ? n : 1) + "/" + (denominator[d] ?? denominator[d.slice(0, -1)]),
    )
    .replace(/(\d+)(?: and |-)(\d+\/\d+)/g, "$1 $2")
    .replace(/\b(?:a|an) (?=[a-z])/g, "1 ")
    .replace(/\s+/g, " ")
    .trim()
}

export type Measurement = { base: number; unit: string; portions?: number }
const number = (value: number) => Number(value.toPrecision(13))
function read(body: string): Measurement | undefined {
  let target: Unit | undefined,
    base = 0
  for (let i = 0; i < 10; i++) {
    const m = piece.exec(body)
    if (!m) return
    const [, literal, whole, n, d, decimal, label] = m
    const unit = units.get(label)!
    if (target && (target.group !== unit.group || unit.group === "temperature")) return
    const negative = literal.startsWith("-")
    if (
      (negative && unit.group !== "temperature") ||
      (whole && Number(n) >= Number(d)) ||
      (d && Number(d) === 0)
    )
      return
    const value = (negative ? -1 : 1) * (d ? Number(whole ?? 0) + Number(n) / Number(d) : Number(decimal))
    if (!Number.isFinite(value) || Math.abs(value) > 1e9) return
    base += (value + unit.offset) * unit.scale
    if (unit.group === "temperature" && base < -273.15000001) return
    target ??= unit
    body = body.slice(m[0].length).trim()
    if (!body) return { base, unit: target.name }
    const join = /^(?:and |\+\s*)/.exec(body)
    if (join) body = body.slice(join[0].length)
    else if (!/^\d/.test(body) || target.group === "temperature") return
  }
}
function convert(m: Measurement, target: string) {
  const source = units.get(m.unit),
    to = units.get(target)
  if (!source || source.group !== to?.group) return
  return { ...m, unit: to.name }
}
function scale(m: Measurement, factor: number, portions?: number) {
  if (units.get(m.unit)?.group === "temperature" || !Number.isFinite(factor) || factor <= 0 || factor > 10000)
    return
  return { ...m, base: m.base * factor, portions }
}

export function measure(input: string, prior?: Measurement): Measurement | undefined {
  if (input.length > 260 || /[\r\n]/.test(input)) return
  const text = normalize(input)
  if (prior) {
    const q = text.replace(/^(?:and |how about |what about )/, "").replace(/^back (?:to |in )/, "in ")
    const change =
      /^(?:(?:that |it |the same (?:thing )?)?(?:in|to|as) |how many )([a-z. ]+?)(?: is that)?$/.exec(q)
    if (change && units.has(change[1])) return convert(prior, change[1])
    const guests = /^(?:for|make (?:it|that) for) (\d+)(?: people| guests| servings)?$/.exec(q)
    if (guests && prior.portions && Number(guests[1]) > 0)
      return scale(prior, Number(guests[1]) / prior.portions, Number(guests[1]))
    const again = /^(double|triple|halve|1\/2(?: of)?) (?:it|that|that amount)$/.exec(q)
    if (again) return scale(prior, again[1] === "double" ? 2 : again[1] === "triple" ? 3 : 0.5)
  }
  const before = from.exec(text),
    after = to.exec(text)
  if (before || after) {
    const target = before ? before[1] : after![2]
    const value = read(before ? before[2] : after![1])
    if (value) return convert(value, target)
    return
  }
  const per =
    /^(.+?) (?:per |for each )(?:person|guest|serving) (?:for|times|×|x) (\d+)(?: people| guests| servings)?$/.exec(
      text,
    )
  if (per) {
    const m = read(per[1])
    if (m) return scale(m, Number(per[2]), Number(per[2]))
    return
  }
  const amounts =
    /^(?:scale )?(.+?) (?:for|from) (\d+)(?: people| guests| servings)? (?:to|up to|down to) (\d+)(?: people| guests| servings)?$/.exec(
      text,
    )
  if (amounts) {
    const m = read(amounts[1])
    if (m && Number(amounts[2]) > 0)
      return scale(m, Number(amounts[3]) / Number(amounts[2]), Number(amounts[3]))
    return
  }
  const adjust = /^(double|triple|halve|1\/2(?: of)?) (.+)$/.exec(text)
  const times = /^(.+?) (times|x|×|\*|divided by|\/) (\d*\.?\d+)$/.exec(text)
  if (adjust || times) {
    const m = read(adjust ? adjust[2] : times![1])
    if (!m) return
    return scale(
      m,
      adjust
        ? adjust[1] === "double"
          ? 2
          : adjust[1] === "triple"
            ? 3
            : 0.5
        : /^(?:divided by|\/)$/.test(times![2])
          ? 1 / Number(times![3])
          : Number(times![3]),
    )
  }
  if (text.includes("+")) return read(text)
}

export function describeMeasure(m: Measurement) {
  const unit = units.get(m.unit)!
  const original = m.base / unit.scale - unit.offset
  const value = unit.group === "temperature" && Math.abs(original) < 1e-9 ? 0 : number(original),
    abs = Math.abs(value)
  if (unit.name === "cup" || unit.name === "tbsp" || unit.name === "tsp") {
    const whole = Math.floor(value),
      part = value - whole
    const divisor = [2, 3, 4, 8, 16].find(
      (d) =>
        Math.abs(part * d - Math.round(part * d)) < 1e-9 &&
        Math.round(part * d) > 0 &&
        Math.round(part * d) < d,
    )
    if (divisor) {
      const fraction = (whole ? whole + " " : "") + Math.round(part * divisor) + "/" + divisor
      const label = value < 1 ? (unit.singular ?? unit.label) : unit.label
      const spoons = number(part * 16)
      const detail =
        !whole && unit.name === "cup" && Number.isInteger(spoons) ? " (" + spoons + " US tbsp)" : ""
      return fraction + " " + label + detail
    }
  }
  const places =
    unit.group === "length" || unit.group === "mass" || Number.isInteger(value * 1000)
      ? 4
      : unit.name === "cup" || unit.name === "tbsp" || unit.name === "tsp"
        ? 3
        : 2
  const shown =
    abs > 0 && abs < 0.01
      ? String(Number(value.toPrecision(5)))
      : value.toLocaleString("en-US", { maximumFractionDigits: places })
  const label = value === 1 && unit.singular ? unit.singular : unit.label
  return shown + (unit.label.startsWith("°") ? "" : " ") + label
}

// The unit identifies a dimension. A cup does not imply a particular
// ingredient, serving density, or weight. Offer the fluid interpretation
// only when the question itself is about ounces and a liquid measure.
export function conversionQuestion(input: string) {
  if (input.length > 260 || /[\r\n]/.test(input)) return
  const text = normalize(input),
    before = from.exec(text),
    after = to.exec(text)
  if (!before && !after) return
  const target = units.get(before ? before[1] : after![2])!,
    body = before ? before[2] : after![1]
  const amount = read(body)
  if (!amount) return
  const source = units.get(amount.unit)!
  if (source.group === "volume" && target.name === "oz") {
    const fluid = convert(amount, "fl oz")!
    return describeMeasure(fluid) + " by volume. For weight, which ingredient?"
  }
  if (target.group === "volume" && source.name === "oz" && piece.exec(body)?.[0] === body) {
    const fluid = convert(
      { unit: "fl oz", base: (amount.base / source.scale) * units.get("fl oz")!.scale },
      target.name,
    )!
    return "If you mean fluid ounces, that’s " + describeMeasure(fluid) + ". For weight, which ingredient?"
  }
  if (
    (source.group === "volume" && target.group === "mass") ||
    (source.group === "mass" && target.group === "volume")
  )
    return "Which ingredient? The conversion between volume and weight depends on its density."
}
