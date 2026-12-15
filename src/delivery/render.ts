import { requireThat, sensitive } from "../core/util.ts"

// Strip only generated scaffolding. Leave inline code, fenced samples, explicit
// literals, emotes and URLs with signatures byte-for-byte intact.
const protectedPart =
  /\x60{3}[\s\S]*?(?:\x60{3}|$)|\x60[^\x60\n]*\x60|https?:\/\/[^\s<>\x60\]\uE200\uE201]+|<a?:[\w-]+:\d+>/gi
export function cleanURL(s: string) {
  const [base, hash] = s.split(/#(.*)/s)
  const [path, query] = base.split(/\?(.*)/s)
  if (!query || /(?:^|&)(?:[^&=]*signature|sig|token|key|policy|expires|x-amz-[^&=]+)=/i.test(query)) return s
  const keep = query.split("&").filter((p) => !/^(?:utm_[^=]+|fbclid|gclid|mc_[a-z]+)=/i.test(p))
  return path + (keep.length ? "?" + keep.join("&") : "") + (hash !== undefined ? "#" + hash : "")
}
export function clean(text: string, literals: string[] = []): string {
  const safe: string[] = []
  const protect = (s: string) => {
    safe.push(s)
    return "\u0000" + (safe.length - 1) + "\u0000"
  }
  let input = text.replaceAll("\u0000", "")
  for (const literal of literals)
    if (literal && input.includes(literal)) input = input.replaceAll(literal, () => protect(literal))
  input = input.replace(protectedPart, (s) =>
    s.startsWith("http")
      ? protect(s.replace(/^(.+?)([).,;!?]*)$/, (_, u: string, end: string) => cleanURL(u) + end))
      : protect(s),
  )
  return input
    .replace(
      /[\uE200\uE202](?:cite|entity|ref|image_group|image|navlist|source|link|i)[^\uE201\n]*(?:\uE201|$)/gi,
      "",
    )
    .replace(
      /【(?:[^\n】]{0,128}†[^\n】]*|(?:turn|ref)\w+|\d+:\d+)】|\[(?:citation|ref|source)\s*[:#]\s*[^\]\n]*\]/gi,
      "",
    )
    .replace(
      /(?:\[\[?|\()?turn\d+(?:search|view|file|news|image|fetch|open|find|product)\d+(?:\]?\]|\))?/gi,
      "",
    )
    .replace(
      /<\|(?:start|end|channel|message|constrain|return)[^|]*\|>|<\/?(?:citation|annotation|ref)(?:\s[^>]*)?>/gi,
      "",
    )
    .replace(/[\uE200-\uE206]/g, "")
    .replace(/[ \t]+([,.!?])/g, "$1")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/\u0000(\d+)\u0000/g, (_, i) => safe[Number(i)])
    .trim()
}
export class StreamRenderer {
  #chunks: string[] = []
  append(chunk: string) {
    this.#chunks.push(chunk)
  }
  finish(literals: string[] = []) {
    const value = clean(this.#chunks.join(""), literals)
    this.#chunks = []
    return value
  }
}

// Count UTF-16 units conservatively. Never slice a surrogate pair, code fence
// or link. Use a file instead of sending an unusable overlong URL.
export function splitChat(text: string, limit = 2000): string[] {
  requireThat(limit >= 32 && !sensitive(text), "auth", "Unsafe outbound content")
  const parts: string[] = []
  let value = "",
    fence = ""
  const close = "\n\x60\x60\x60"
  const flush = () => {
    if (value) parts.push(value + (fence ? close : ""))
    value = fence ? fence + "\n" : ""
  }
  const chunks = text.match(/\x60{3}[\w+.-]*|https?:\/\/[^\s\x60]+|[^\s\x60]+|\x60{1,2}|\s+/gu) ?? []
  for (const c of chunks) {
    const toggle = c.startsWith("\x60\x60\x60")
    const next = toggle ? (fence ? "" : c) : fence
    const spare = next ? close.length : 0
    if (value.length + c.length + spare > limit && value.trim() !== fence) flush()
    if (value.length + c.length + spare > limit) {
      requireThat(!toggle && !/^https?:/.test(c), "partial", "Send this link as a file")
      for (const point of c) {
        if (value.length + point.length + spare > limit) flush()
        value += point
      }
    } else value += c
    fence = next
  }
  flush()
  requireThat(
    parts.every((part) => part.length <= limit),
    "partial",
  )
  return parts
}
