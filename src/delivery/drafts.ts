const request =
  /\b(?:draft|rephrase|rewrite|write|compose|word|phrase|reply|invitation|invite|how (?:do|should|would) i (?:tell|text|respond|reply|ask)|what (?:do|should) i (?:say|text|send))\b/i
export const isDraft = (s: string) =>
  request.test(s) && !/\b(?:fictional|invent|imaginary|hypothetical|example with fake|sample data)\b/i.test(s)
const constraints = [
  [
    /\b(?:(?:1[0-2]|0?[1-9])(?::[0-5]\d)?\s*(?:a\.?m|p\.?m)\.?|(?:[01]?\d|2[0-3]):[0-5]\d|noon|midnight)\b/gi,
    "time",
  ],
  [/\b(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|tomorrow|tonight|today)\b/gi, "day"],
  [
    /\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+[0-3]?\d(?:st|nd|rd|th)?\b/gi,
    "date",
  ],
  [/\b(?:\d{4}-[01]?\d-[0-3]?\d|[01]?\d\/[0-3]?\d(?:\/(?:\d{4}|\d{2}))?)\b/g, "date"],
  [/(?:[$€£]\s*\d+(?:[.,]\d+)*|\b\d+(?:\.\d+)?\s*(?:%|(?:dollars|euros|USD|GBP|EUR)\b))/gi, "amount"],
  [/\bhttps?:\/\/[^\s<>]+|[\w.+-]+@[\w.-]+\.\w+/gi, "contact or link"],
  [/\b(?:\+?1[-. ]?)?(?:\(\d{3}\)|\d{3})[-. ]\d{3}[-. ]\d{4}\b/g, "phone number"],
] as const
function normalize(s: string, field: string) {
  const literal = s.normalize("NFKC").replace(/[.,!?)]*$/, "")
  if (field === "contact or link") return literal
  const v = literal.toLowerCase().replace(/\s+/g, "")
  if (field === "time") {
    if (v === "noon") return "12:00"
    if (v === "midnight") return "0:00"
    const match = v.replaceAll(".", "").match(/^(\d+)(?::(\d+))?([ap]m)?$/)
    if (match) {
      const [, h, m = "00", meridiem] = match
      const hour = meridiem ? (Number(h) % 12) + (meridiem === "pm" ? 12 : 0) : Number(h)
      return hour + ":" + m
    }
  }
  if (field === "phone number") return v.replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "")
  return v
}
// Limit the check to factual fields. A proposal explicitly supplied by the
// owner is allowed. An invented date, amount or destination needs a rewrite.
export function unsupportedFields(text: string, provided: string[]) {
  const missing = new Set<string>()
  const known = provided.join("\n")
  for (const [pattern, label] of constraints) {
    const fields = new Set(Array.from(known.matchAll(pattern), (m) => normalize(m[0], label)))
    if (Array.from(text.matchAll(pattern)).some((m) => !fields.has(normalize(m[0], label))))
      missing.add(label)
  }
  return [...missing]
}
