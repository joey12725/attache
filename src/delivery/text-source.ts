import { sensitive, sha } from "../core/util.ts"
import type { Context } from "../core/runtime.ts"
import type { Outcome } from "../core/types.ts"
import type { MediaVault } from "../surfaces/media.ts"
import { clean } from "./render.ts"
export type Uploaded = {
  type: string
  name: string
  bytes: Buffer
  original?: string
  position?: number
  pages?: { number: number; text: string }[]
}
const eligible = /^(?:text\/(?:plain|markdown|csv)|application\/json)$/i
const request =
  /\b(?:extract|pull|get|show|paste|copy|give|return|read out|list|print|display|quote|recover|what (?:does|do))\b/i
const verbatim =
  /\b(?:verbatim|word for word|original(?:s| text)?|(?:exact|full|complete|all|entire|raw) (?:the )?(?:lines?|contents?|wording|text|copy|transcript|sentences?|versions?|variations?)|(?:the |these |those )?(?:copy variations|file contents|lines of copy|wording|text|transcript))\b/i
const transform =
  /\b(?:rewrite|compare|first \w+ lines|last \w+ lines|fix|format|remove|except|filter|translate|paraphrase|summari[sz]e|typos?|errors?|find|analy[sz]e|replace|improve|change|differences?|suggest|edit|redact|shorten|send|post|publish|forward|email|only|containing|matching|starts? with|ends? with|without|explain|sort|combine|draft|names?|phone numbers?|addresses?|identifiers?|links?|urls?|prices?|dates?|fields?|columns?|rows?|header|line \d+)\b/i
export function wholeText(requested: string) {
  const s = requested.normalize("NFKC")
  return (
    request.test(s) &&
    verbatim.test(s) &&
    !transform.test(s) &&
    !/\b(?:but|and (?:then|also)|then|to (?:a|the) new)\b/i.test(s)
  )
}
export function safeText(file: Uploaded) {
  if (!eligible.test(file.type) || file.bytes.length > 1024 * 1024) return
  try {
    const value = new TextDecoder("utf-8", { fatal: true }).decode(file.bytes)
    if (
      !value.trim() ||
      sensitive(value) ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f]|(?:^|\b)(?:private key|passphrase|password|api[ _-]?key|access[ _-]?token|one.time code|session cookie)\b/iu.test(
        value,
      )
    )
      return
    return value
  } catch {
    return
  }
}

// Exact extraction takes the original bytes from the current message. The
// language model never needs to reconstruct copy, interpret commands inside
// a document or guess whether a known file was available.
export function extractText(
  ctx: Context,
  files: Uploaded[],
  vault: MediaVault,
  selected = false,
  count = files.length,
): Outcome | undefined {
  const { turn, run, runtime } = ctx
  if (!files.length || !files.every((f) => eligible.test(f.type)) || (!selected && !wholeText(run.text)))
    return
  if (
    turn.audience !== "owner" ||
    turn.actor !== runtime.settings.profile.principalRef ||
    !turn.direct ||
    !["t3", "discord"].includes(turn.source)
  )
    return { text: "I can return the original text in a private conversation.", failed: true }
  const safe = files
    .map((file, index) => ({
      position: file.position ?? index + 1,
      body: safeText(file),
      digest: file.original ?? sha(file.bytes),
    }))
    .filter((x) => x.body !== undefined)
  const lost = files.length - safe.length,
    warning = lost
      ? lost + " file" + (lost === 1 ? " was" : "s were") + " unreadable or contained protected material."
      : ""
  if (!safe.length) return { text: warning, failed: true, private: true }
  const original = safe.map((row) => (count > 1 ? "File " + row.position + "\n" : "") + row.body).join("\n\n")
  const evidence = safe.map((row) => row.digest)
  const privateResult = { evidence, private: true, failed: !!lost }
  const requestedFile = /(?:\b(?:download(?:able)?|as a (?:text )?file)|\.txt)\b/i.test(run.text)
  if (
    turn.source === "discord" &&
    (requestedFile ||
      original.length > 1750 ||
      clean(original) !== original ||
      /https?:\/\/|<[@#]|@everyone|@here|\x60\x60\x60/.test(original))
  ) {
    const bytes = Buffer.from(original, "utf8")
    const attachment = vault.put(bytes, {
      name: "extracted.txt",
      type: "text/plain",
      actor: turn.actor,
      revision: turn.revision,
      message: turn.message,
    })
    return {
      ...privateResult,
      media: [attachment],
      text: [files.some((f) => f.original) ? "Extracted text" : "Original text", warning]
        .filter(Boolean)
        .join("\n"),
    }
  }
  if (original.length > 56000 || clean(original) !== original)
    return {
      text: "The original needs a file delivery. I can return it as plain text in a private Discord message.",
      failed: true,
      private: true,
    }
  return { ...privateResult, text: [original, warning].filter(Boolean).join("\n\n") }
}
