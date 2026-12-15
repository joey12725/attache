const small =
  "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(
    " ",
  )
const tens = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"]
const digits = (s: string) => Array.from(s, (x) => small[+x]).join(" ")
function integer(n: number): string {
  if (n < 20) return small[n]
  if (n < 100) return tens[Math.floor(n / 10)] + (n % 10 ? " " + small[n % 10] : "")
  const step = n < 1000 ? 100 : 1000
  return (
    integer(Math.floor(n / step)) +
    (step === 100 ? " hundred" : " thousand") +
    (n % step ? " " + integer(n % step) : "")
  )
}
function number(s: string) {
  const [n, f] = s.split(".")
  return (n.length > 6 || /^0./.test(n) ? digits(n) : integer(Number(n))) + (f ? " point " + digits(f) : "")
}
// Deliberately narrow, deterministic English speech comparison. Preserve signs,
// units, negation and precision. An unfamiliar reading stays unconfirmed.
function spoken(s: string) {
  return s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u2018\u2019']/g, "")
    .replace(/\b([ap])\.?m\.?\b/g, "$1 m")
    .replace(
      /\b([01]?\d|2[0-3]):([0-5]\d)\b/g,
      (_, h, m) => integer(+h) + (m === "00" ? "" : " " + (m[0] === "0" ? "oh " : "") + integer(+m)),
    )
    .replace(/(?<=\d),(?=\d{3}\b)/g, "")
    .replace(
      /\$(\d+)(?:\.(\d{2}))?\b/g,
      (_, d, c) =>
        number(d) +
        (+d === 1 ? " dollar" : " dollars") +
        (+c ? " and " + integer(+c) + (+c === 1 ? " cent" : " cents") : ""),
    )
    .replace(/(\d)(st|nd|rd|th)\b/g, "$1 $2")
    .replace(/[−-](?=\s*\d)/g, " minus ")
    .replace(/(\d+(?:\.\d+)?)/g, (d) => " " + number(d) + " ")
    .replace(/[%]/g, " percent ")
    .replace(/\+/g, " plus ")
    .replace(/=/g, " equals ")
    .replace(/&/g, " and ")
    .replace(/@/g, " at ")
    .replace(/\//g, " slash ")
    .replace(/[.,:;!?“”"\u2026\-–—()\s]+/g, " ")
    .trim()
}
export function spokenMatches(expected: string, transcript: string) {
  if (!transcript.trim() || transcript.length > 10000 || expected.length > 10000) return false
  const canonical = spoken(expected)
  return canonical.length > 0 && canonical === spoken(transcript)
}
