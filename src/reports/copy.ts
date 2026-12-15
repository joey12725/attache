import { sensitive } from "../core/util.ts"
import { clean } from "../delivery/render.ts"

// Only a verified links[] entry is a destination. All feed copy, including
// alternate narration, is plain text. Flatten it before applying section limits.
export function plainCopy(value?: string) {
  if (!value || sensitive(value)) return
  const line = clean(value).replace(/\s+/gu, " ").trim()
  const check = line.normalize("NFKC")
  if (
    !check ||
    /[\p{Cc}\u061c\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/u.test(check) ||
    /(?:\w+:\/\/|(?:^|\W)(?:www\.|(?:https?|data|file|javascript|mailto|discord):)|\]\s*(?:\(|\[|:)|<\/?[a-z!][^>]*>|<[@#][^>]+>|@(?:everyone|here)\b|\x60{3})/iu.test(
      check,
    )
  )
    return
  return line
}
export function markdownCopy(value: string) {
  // Escape formatting controls even in titles, source labels, monitor names
  // and contact drafts. Preserve punctuation in speech and on the TV.
  return (plainCopy(value) ?? "Details unavailable.").replace(/[\\\x60*_[\]<>~|]/g, "\\$&")
}
