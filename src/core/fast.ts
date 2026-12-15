import { measure, describeMeasure, spokenNumber, conversionQuestion } from "./measurements.ts"
import { createRequire } from "node:module"
import type { Countries } from "world-countries"
const countries: Countries = createRequire(import.meta.url)("world-countries")
import { zoned } from "./util.ts"

const months = Array.from({ length: 12 }, (_, i) =>
  new Intl.DateTimeFormat("en", { month: "long", timeZone: "UTC" }).format(Date.UTC(2020, i, 1)),
)
const format = (value: number) => value.toLocaleString("en-US", { maximumFractionDigits: 6 })
export function calculate(expr: string): number | undefined {
  if (expr.length > 250 || !/^[\d .()+*/%-]+$/.test(expr)) return
  const tokens = expr.match(/\d+(?:\.\d+)?|\.\d+|[()+*/%-]/g) ?? []
  if (tokens.join("") !== expr.replaceAll(" ", "")) return
  let i = 0
  function atom(): number {
    if (tokens[i] === "-") {
      i++
      return -atom()
    }
    if (tokens[i] === "(") {
      i++
      const n = sum()
      return tokens[i++] === ")" ? n : NaN
    }
    const n = Number(tokens[i++])
    if (tokens[i] === "%") {
      i++
      return n / 100
    }
    return n
  }
  function product() {
    let n = atom()
    while (tokens[i] === "*" || tokens[i] === "/") {
      const op = tokens[i++],
        b = atom()
      n = op === "*" ? n * b : n / b
    }
    return n
  }
  function sum() {
    let n = product()
    while (tokens[i] === "+" || tokens[i] === "-") {
      const op = tokens[i++],
        b = product()
      n = op === "+" ? n + b : n - b
    }
    return n
  }
  const result = sum()
  if (i === tokens.length && Number.isFinite(result) && Math.abs(result) <= Number.MAX_SAFE_INTEGER)
    return result
}
export function directAnswer(input: string, now: number, zone: string) {
  let text = input
    .toLowerCase()
    .trim()
    .replace(/[?.!]+$/, "")
    .replace(/\s+/g, " ")
    .replaceAll("’", "'")
  if (text.length > 300) return
  if (/^(?:what(?:'s| is) the time|what time is it(?: now)?|time)$/.test(text))
    return new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", minute: "2-digit" }).format(
      now,
    )
  if (/^(?:what(?:'s| is) (?:today's |the )?date|what day is it)$/.test(text))
    return zoned(now, zone).toPlainDate().toLocaleString("en-US", { dateStyle: "full" })
  const month = text.match(/^(?:what|which) month (?:comes |is )?(before|after) ([a-z]+)$/)
  if (month) {
    const i = months.findIndex((m) => m.toLowerCase() === month[2])
    if (i >= 0) return months[(i + (month[1] === "after" ? 1 : 11)) % 12]
  }
  const capital = text.match(/^(?:(?:what(?:'s| is) )?the )?capital of (?:the )?(.+)$/)
  if (capital) {
    const match = countries.find((c) =>
      [c.name.common, c.name.official, c.cca2, c.cca3].some((name) => name.toLowerCase() === capital[1]),
    )
    if (match?.capital?.length) return match.capital.join(", ")
  }
  const quantity = measure(text)
  if (quantity) return describeMeasure(quantity)
  const clarify = conversionQuestion(text)
  if (clarify) return clarify
  text = spokenNumber(text).replace(/(\d) percent\b/g, "$1%")
  if (/^\d{1,3}\s*%$/.test(text)) return
  text = text
    .replace(/^(?:what(?:'s| is)|calculate|compute|convert)\s+/, "")
    .replace(/^half (?:of )?/, "0.5 * ")
    .replace(/\bplus\b/g, "+")
    .replace(/\bminus\b/g, "-")
    .replace(/(?:\btimes\b|\bx\b|×)/g, "*")
    .replace(/(?:\bdivided by\b|÷)/g, "/")
    .replace(/%\s+of\s+/g, "% * ")
  if (!/[+*/%()-]/.test(text)) return
  const result = calculate(text)
  if (result !== undefined) return format(result)
}
