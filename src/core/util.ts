import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { Temporal } from "@js-temporal/polyfill"

export type Clock = { now(): number }
export const wallClock: Clock = { now: Date.now }
export class ManualClock {
  value: number
  constructor(value = Date.parse("2026-12-11T15:00:00Z")) {
    this.value = value
  }
  now() {
    return this.value
  }
  advance(ms: number) {
    this.value += ms
  }
}

export const minute = 60_000,
  hour = 60 * minute,
  day = 24 * hour
export const iso = (ms: number) => new Date(ms).toISOString()
export const zoned = (ms: number, zone: string) =>
  Temporal.Instant.fromEpochMilliseconds(ms).toZonedDateTimeISO(zone)
export const dateAt = (ms: number, zone: string) => zoned(ms, zone).toPlainDate().toString()

// Gaps advance by the DST jump. A repeated wall time fires on its earlier occurrence by default.
export function instant(date: string, time: string, zone: string, fold: "earlier" | "later" = "earlier") {
  const local = Temporal.PlainDateTime.from(date + "T" + time)
  return local.toZonedDateTime(zone, { disambiguation: fold === "later" ? "later" : "compatible" })
    .epochMilliseconds
}
export const offsetDate = (date: string, days: number) =>
  Temporal.PlainDate.from(date).add({ days }).toString()
export function nextLocal(ms: number, zone: string, time: string, afterMidnight = false) {
  const local = zoned(ms, zone)
  const date = local.toPlainDate().toString()
  const today = instant(date, time, zone)
  return today > ms && (!afterMidnight || local.hour < 4) ? today : instant(offsetDate(date, 1), time, zone)
}

export const sha = (source: string | Uint8Array) => createHash("sha256").update(source).digest("hex")
export function canonical(data: unknown): string {
  return JSON.stringify(data, (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((k) => [k, value[k]]),
        )
      : value,
  )
}
export const key = (...data: unknown[]) => sha(canonical(data)).slice(0, 32)
// Opaque IDs also appear in authenticated message metadata. A random
// base64url string can accidentally resemble a credential. Draw again so the
// same strict redaction and admission checks still apply to every input.
export function token(): string {
  for (;;) {
    const value = randomBytes(24).toString("base64url")
    if (!sensitive(value)) return value
  }
}
export function matches(actual: string, expected: string) {
  return !!expected && timingSafeEqual(Buffer.from(sha(actual)), Buffer.from(sha(expected)))
}
export function excerpt(text: string, maxBytes: number) {
  if (Buffer.byteLength(text) <= maxBytes) return text
  return Buffer.from(text)
    .subarray(0, maxBytes)
    .toString()
    .replace(/\uFFFD$/, "")
}
// The owner command is handled only by the private Discord adapter. Even a
// quote, mention prefix, JSON escape or split fragment must bypass the agent.
export const keyCommand = (text: string) =>
  /\/key(?:\s|\\[rnt])+(?:put|get|set|save|store)\b/i.test(text.normalize("NFKC"))
export function redact(text: string): string {
  if (keyCommand(text)) return "[credential command removed]"
  return text
    .replace(
      /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi,
      "[private key removed]",
    )
    .replace(
      /\b(?:authorization|proxy-authorization|set-cookie|cookie)\s*:\s*[^\r\n]*/gi,
      "[private header removed]",
    )
    .replace(/\bbearer\s+[^\s"',]+/gi, "[authorization removed]")
    .replace(/\bbasic[ \t]+([A-Za-z0-9+/]{4,}={0,2})(?![\w+/=])/gi, (match, value: string) => {
      const bytes = Buffer.from(value, "base64")
      return bytes.toString("base64").replace(/=+$/, "") === value.replace(/=+$/, "") && bytes.includes(58)
        ? "[authorization removed]"
        : match
    })
    .replace(
      /https?:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\d+\/[^\s"'<>]+/gi,
      "[private webhook removed]",
    )
    .replace(
      /(?<![\w-])(?:[A-Za-z\d_-]{22,28}\.[A-Za-z\d_-]{6}\.[A-Za-z\d_-]{25,120}|mfa\.[A-Za-z\d_-]{60,120})(?![\w-])/g,
      "[credential removed]",
    )
    .replace(
      /\b(?:octen-[a-fA-F0-9]{24,}|sk-[\w-]{10,}|gh[pousr]_\w{12,}|github_pat_\w+|xox[baprs]-[\w-]{10,}|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g,
      "[credential removed]",
    )
    .replace(
      /((?:password|passphrase|api[_ -]?key|secret|(?:access|refresh|bot|gateway|auth|api|session|private)[_ -]?token|authorization|cookie)["']?\s*(?:=|:|\bis\b)\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,]+)/gi,
      (_match, label: string, value: string) =>
        label + (/^["']/.test(value) ? value[0] + "[removed]" + value[0] : "[removed]"),
    )
    .replace(/(https?:\/\/)[^/\s]+:[^@/\s]+@/gi, "$1")
}
export const sensitive = (text: string) => redact(text) !== text
export function safeURL(text: string, local = false) {
  try {
    const url = new URL(text)
    return (
      !url.username &&
      !url.password &&
      !sensitive(text) &&
      (url.protocol === "https:" ||
        (local && url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
    )
  } catch {
    return false
  }
}
export function html(text: string) {
  return text.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  )
}
export type Failure =
  | "unavailable"
  | "bad-input"
  | "auth"
  | "conflict"
  | "missing-capability"
  | "unknown"
  | "partial"
  | "quota"
  | "model-changed"
  | "cancelled"
  | "expired"
export class Fault extends Error {
  code: Failure
  constructor(code: Failure, safeMessage: string = code) {
    super(safeMessage)
    this.code = code
  }
}
export function requireThat(check: unknown, code: Failure = "bad-input", reason?: string): asserts check {
  if (!check) throw new Fault(code, reason)
}
export function failure(err: unknown, otherwise: Failure = "unavailable"): Failure {
  return err instanceof Fault ? err.code : otherwise
}

// Abort even a badly behaved integration. A timed-out write still needs reconciliation.
export async function bounded<T>(
  ms: number,
  task: (signal: AbortSignal) => Promise<T>,
  parent?: AbortSignal,
) {
  const stop = new AbortController()
  const timer = setTimeout(() => stop.abort(), ms)
  const signal = parent ? AbortSignal.any([stop.signal, parent]) : stop.signal
  let onAbort: () => void = () => {}
  try {
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(new Fault(parent?.aborted ? "cancelled" : "unavailable"))
      signal.addEventListener("abort", onAbort, { once: true })
    })
    if (signal.aborted) throw new Fault("cancelled")
    return await Promise.race([task(signal), aborted])
  } finally {
    clearTimeout(timer)
    signal.removeEventListener("abort", onAbort)
  }
}
export class Mutex {
  tails = new Map<string, Promise<void>>()
  async with<T>(id: string, task: () => Promise<T>) {
    const prior = this.tails.get(id)
    let release!: () => void
    const done = new Promise<void>((resolve) => {
      release = resolve
    })
    this.tails.set(id, done)
    try {
      if (prior) await prior
      return await task()
    } finally {
      release()
      if (this.tails.get(id) === done) this.tails.delete(id)
    }
  }
}

export async function parallel<T, R>(
  items: readonly T[],
  count: number,
  fn: (item: T, i: number) => Promise<R>,
) {
  const out: R[] = []
  let i = 0
  await Promise.all(
    Array.from({ length: Math.min(count, items.length) }, async () => {
      while (i < items.length) {
        const n = i++
        out[n] = await fn(items[n], n)
      }
    }),
  )
  return out
}
