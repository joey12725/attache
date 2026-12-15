import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { z } from "zod"
import { scanImage, type ScanReader } from "./scan.ts"
import { sha } from "../core/util.ts"
import { safeText, type Uploaded } from "./text-source.ts"

const worker = fileURLToPath(new URL("./pdf-worker.ts", import.meta.url))
const library = resolve(dirname(fileURLToPath(import.meta.resolve("@hyzyla/pdfium/inline"))), "..")
const manifest = resolve(dirname(worker), "../../package.json")
const M = 1024 * 1024
const parseResult = z.union([
  z.object({
    error: z.enum(["locked", "range", "format", "large", "reader"]),
    count: z.number().int().positive().optional(),
  }),
  z.object({
    count: z.number().int().positive(),
    pages: z
      .array(
        z.object({
          number: z.number().int().positive(),
          text: z.string().max(800_000).optional(),
          pixels: z.string().max(3_340_000).optional(),
          width: z.number().int().min(1).max(2000).optional(),
          height: z.number().int().min(1).max(2000).optional(),
        }),
      )
      .min(1)
      .max(80),
  }),
])

type Part = number | "last"
const words = "one two three four five six seven eight nine ten eleven twelve".split(" ")
const ordinal = "first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth".split(" ")
const number = "(?:[0-9]+|zero|" + words.join("|") + "|last)"
const after = new RegExp(
  "\\b(?:pages?|pgs?\\.?|pp?\\.)\\s*(?:number\\s*)?#?(" +
    number +
    "\\b(?:\\s*(?:,\\s*(?:and\\s+)?|and\\s+|[-–—]|(?:to|through)\\s+)(?:pages?\\s+)?" +
    number +
    "\\b)*)",
  "g",
)
const before = new RegExp("\\b(" + ordinal.join("|") + "|last|[0-9]+(?:st|nd|rd|th)) page\\b", "g")
export function pdfPages(request: string): Part[] | undefined {
  const value = request.normalize("NFKC").toLowerCase()
  if (
    /\b(?:except|skip|excluding|omit|exclude|without)\b.{0,35}\bpages?\b|\bpages?\s*(?:#\s*)?[-–—]\d|\bpages?\s+\d+\.\d/i.test(
      value,
    )
  )
    return []
  if (/\b(?:all|every) pages?\b/.test(value)) return
  const prefix =
    /\b(first|last)\s+(\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+pages\b/.exec(
      value,
    )
  if (prefix) {
    const n = Number(prefix[2]) || words.indexOf(prefix[2]) + 1
    if (prefix[1] === "last" || !n || n > 80) return []
    return Array.from({ length: n }, (_, i) => i + 1)
  }
  const result = new Set<Part>()
  for (const m of value.matchAll(before)) {
    result.add(
      m[1] === "last" ? "last" : ordinal.includes(m[1]) ? ordinal.indexOf(m[1]) + 1 : parseInt(m[1], 10),
    )
  }
  for (const m of value.matchAll(after)) {
    let previous: Part | undefined,
      end = 0
    for (const n of m[1].matchAll(new RegExp("\\b" + number + "\\b", "g"))) {
      const current: Part =
        n[0] === "last" ? "last" : words.includes(n[0]) ? words.indexOf(n[0]) + 1 : Number(n[0])
      if (previous !== undefined && /[-–—]|\b(?:to|through)\b/.test(m[1].slice(end, n.index))) {
        if (
          typeof current !== "number" ||
          typeof previous !== "number" ||
          current < previous ||
          current - previous >= 80 ||
          current > 1_000_000
        )
          return []
        for (let i = previous + 1; i < current; i++) result.add(i)
      }
      result.add(current)
      previous = current
      end = n.index + n[0].length
    }
    if (result.size > 80) return []
  }
  if (!result.size) return
  return [...result].every((x) => x === "last" || (Number.isSafeInteger(x) && x > 0 && x <= 1_000_000))
    ? [...result]
    : []
}

export const isPdf = (file: { name: string; type: string }) =>
  /^application\/(?:x-)?pdf$/i.test(file.type) || /\.pdf$/i.test(file.name)
export function pageRequest(request: string) {
  const text = request
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/[?.!]+$/, "")
    .trim()
  const trimmed = text.replace(/^(?:(?:could|can|would) you |please )+/, "").replace(/,? please$/, "")
  const whole =
    /^(?:read(?: out)?|show(?: me)?|extract|quote|copy|what (?:does|do)) (?:the |this |these |my |that )?(?:attached )?(?:pdfs?|documents?)(?: say)?$/
  if (whole.test(trimmed)) return true
  if (!pdfPages(request)) return false
  const template = trimmed
    .replace(after, "@")
    .replace(before, "@")
    .replace(/\bfirst (?:\d+|\w+) pages\b/, "@")
    .replace(/ (?:of|from|in) (?:the |my |this |that )?(?:attached )?(?:pdf|document|file)\b/, "")
    .replace(/(?:@(?:,? (?:and )?(?:the )?@)+)/, "@")
    .replace(/\b(?:only|just|the|verbatim)\b/g, "")
    .replace(/\s+/g, " ")
    .trim()
  return /^(?:(?:copy|extract|pull|get|show|read(?: out)?|paste|quote|give|display|return|i need)(?: me)?(?: (?:text|words|contents?)(?: (?:on|of|from))?)? |what (?:does|do|is on) |what['’]s on )?@(?: say| as (?:a )?(?:text file|\.txt))?$/.test(
    template,
  )
}

// The child inherits no account environment, file descriptors or input paths.
// prlimit bounds native and Wasm allocations as well as CPU on Linux. The
// parent still enforces a wall clock deadline, pipe limit and owner abort.
function pipe(program: string, args: string[], bytes: Buffer, signal: AbortSignal, max: number) {
  signal.throwIfAborted()
  const limited = process.platform === "linux" && existsSync("/usr/bin/prlimit")
  const exe = limited ? "/usr/bin/prlimit" : program
  const argv = limited
    ? [
        "--as=" + (program === process.execPath ? 1_600_000_000 : 600_000_000),
        "--cpu=8",
        "--core=0",
        "--",
        program,
        ...args,
      ]
    : args
  return new Promise<Buffer | undefined>((done) => {
    const child = spawn(exe, argv, {
      cwd: dirname(worker),
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
      env: { LANG: "C.UTF-8", OMP_THREAD_LIMIT: "1" },
    })
    const chunks: Buffer[] = []
    let length = 0,
      failed = false
    const stop = () => {
      failed = true
      child.kill("SIGKILL")
    }
    const timer = setTimeout(stop, 9000)
    signal.addEventListener("abort", stop, { once: true })
    child.on("error", () => {
      failed = true
    })
    child.stdin.on("error", () => {
      failed = true
    })
    child.stdout.on("error", stop)
    child.stdout.on("data", (chunk: Buffer) => {
      length += chunk.length
      if (length > max) stop()
      else chunks.push(chunk)
    })
    child.once("close", (status) => {
      clearTimeout(timer)
      signal.removeEventListener("abort", stop)
      done(!failed && status === 0 ? Buffer.concat(chunks) : undefined)
    })
    child.stdin.end(bytes)
  })
}
async function pdfData(file: Uploaded, selection: Part[] | undefined, signal: AbortSignal) {
  const args = [
    "--permission",
    "--disable-wasm-trap-handler",
    "--max-old-space-size=96",
    "--no-warnings",
    ...[worker, library, manifest].map((x) => "--allow-fs-read=" + x),
    worker,
  ]
  if (selection) args.push(selection.join(","))
  const data = await pipe(process.execPath, args, file.bytes, signal, 18 * M)
  if (!data) return
  return parseResult.parse(JSON.parse(data.toString("utf8")))
}
type Result = { file?: Uploaded; gap?: string; ocr?: boolean }
let reading = 0
type Pages = Extract<z.infer<typeof parseResult>, { pages: unknown }>["pages"]
type Pending = { pages: Pages } | { gap: string }
const protectedFile = "I withheld the files because the text was unreadable or contained protected material."
function allowed(text: string) {
  return !!safeText({ name: "selected.txt", type: "text/plain", bytes: Buffer.from(text) })
}
async function prepare(file: Uploaded, selection: Part[] | undefined, signal: AbortSignal): Promise<Pending> {
  const unavailable = { gap: "The PDF reader didn’t finish. Try a smaller page range." }
  if (reading >= 2) return { gap: "The PDF reader is busy. Please try this file again." }
  if (file.bytes.length > 25 * M)
    return { gap: "That PDF is over 25 MB. Please send just the pages you need." }
  reading++
  try {
    const data = await pdfData(file, selection, signal)
    if (!data) return unavailable
    if ("error" in data) {
      if (data.error === "locked")
        return { gap: "That PDF is locked. Please send an unlocked copy privately." }
      if (data.error === "large")
        return {
          gap: "That PDF has too much text or too many pages for one pass. Pick a range of up to 80 pages.",
        }
      if (data.error === "range")
        return {
          gap:
            "That page selection is outside the PDF. It has " +
            data.count +
            " page" +
            (data.count === 1 ? "" : "s") +
            ".",
        }
      if (data.error === "format") return { gap: "I couldn’t open that PDF. Please resend an intact copy." }
      return unavailable
    }
    return { pages: data.pages }
  } catch {
    return unavailable
  } finally {
    reading--
  }
}
async function document(
  file: Uploaded,
  pending: Pending,
  signal: AbortSignal,
  reader?: ScanReader,
): Promise<Result> {
  if ("gap" in pending) return pending
  try {
    const lines: string[] = [],
      lost: number[] = [],
      pages: { number: number; text: string }[] = []
    let ocr = false
    for (const p of pending.pages) {
      signal.throwIfAborted()
      const scan =
        reader && p.pixels && p.width && p.height
          ? await reader(scanImage(Buffer.from(p.pixels, "base64"), p.width, p.height), signal).catch(
              () => undefined,
            )
          : undefined
      const text = p.text ?? scan
      if (!text?.trim()) {
        lost.push(p.number)
        continue
      }
      if (scan && !allowed(scan)) return { gap: protectedFile }
      if (scan) ocr = true
      pages.push({ number: p.number, text })
      lines.push(`[Page ${p.number}${scan ? " · OCR" : ""}]\n${text}`)
    }
    const gap = lost.length
      ? "I couldn’t read page" + (lost.length > 1 ? "s " : " ") + lost.join(", ") + "."
      : undefined
    if (!lines.length) return { gap }
    const result: Uploaded = {
      type: "text/plain",
      bytes: Buffer.from(lines.join("\n\n")),
      name: file.name.replace(/\.pdf$/i, "") + ".txt",
      original: sha(file.bytes),
      pages,
    }
    if (!safeText(result))
      return {
        gap: protectedFile,
      }
    return { file: result, gap, ocr }
  } catch {
    return { gap: "The PDF reader didn’t finish. Try a smaller page range." }
  }
}

export async function readDocuments(
  files: Uploaded[],
  question: string,
  signal: AbortSignal,
  reader?: ScanReader,
) {
  const converted: Uploaded[] = [],
    gaps: string[] = []
  const pages = pdfPages(question)
  if (pages && !pages.length)
    return {
      files: converted,
      gap: "Which page numbers should I read? Pick up to 80 in a valid range.",
      note: "",
    }
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)])
  // Inspect all selected searchable material first, regardless of attachment
  // order. Share the image budget across the request, including worker inputs.
  const withheld = { files: [], gap: protectedFile, note: "" }
  if (question.trim() && !allowed(question)) return withheld
  const staged = new Map<number, Pending>()
  let budget = reader ? 4 : 0
  for (const [index, file] of files.entries()) {
    signal.throwIfAborted()
    if (!isPdf(file)) {
      if (/^(?:text\/|application\/json)/i.test(file.type) && !safeText(file)) return withheld
      continue
    }
    const data = await prepare(file, pages, deadline)
    signal.throwIfAborted()
    if ("pages" in data) {
      for (const page of data.pages) {
        if (page.text && !allowed(page.text)) return withheld
        if (!page.pixels) continue
        if (budget > 0) budget--
        else delete page.pixels
      }
    }
    staged.set(index, data)
  }
  let ocr = false
  for (const [index, file] of files.entries()) {
    signal.throwIfAborted()
    if (!isPdf(file)) {
      converted.push({ ...file, position: file.position ?? index + 1 })
      continue
    }
    const output = await document(file, staged.get(index)!, deadline, reader)
    if (output.gap === protectedFile) return withheld
    signal.throwIfAborted()
    if (output.gap)
      gaps.push((files.length > 1 ? "File " + (file.position ?? index + 1) + " — " : "") + output.gap)
    if (output.ocr) ocr = true
    if (output.file) converted.push({ ...output.file, position: file.position ?? index + 1 })
  }
  return {
    files: converted,
    gap: gaps.join("\n"),
    note: ocr ? "OCR can misread scans. Double-check names and numbers." : "",
  }
}
