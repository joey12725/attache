import { parseFragment, type DefaultTreeAdapterTypes as Tree } from "parse5"
import type { Projection } from "../core/types.ts"
import { html, key, requireThat, safeURL } from "../core/util.ts"

export type CommentReceipt = { ref: string; digest: string }

// A server may add presentation attributes. Match the displayed words,
// paragraph order and actual link destination, ignoring entity encoding.
function digest(source: unknown) {
  requireThat(typeof source === "string" && source.length <= 32_000, "partial")
  const visible = (node: Tree.ChildNode) => !("value" in node && !node.value.trim())
  const paragraphs = parseFragment(source).childNodes.filter(visible)
  requireThat(paragraphs.length >= 1 && paragraphs.length <= 2, "partial")
  const shape = paragraphs.map((p) => {
    requireThat(
      "tagName" in p &&
        p.tagName === "p" &&
        p.attrs.every((a) => ["dir", "class", "data-id"].includes(a.name)),
      "partial",
    )
    const parts = p.childNodes.filter(visible)
    requireThat(parts.length === 1, "partial")
    const part = parts[0]
    if ("value" in part) return { text: part.value.trim().replace(/\s+/g, " ") }
    requireThat(
      "tagName" in part &&
        part.tagName === "a" &&
        part.attrs.every((a) => ["href", "title", "target", "rel", "class"].includes(a.name)) &&
        part.childNodes.length === 1 &&
        "value" in part.childNodes[0],
      "partial",
    )
    const url = part.attrs.find((a) => a.name === "href")?.value
    requireThat(url && safeURL(url, true), "partial")
    return { text: part.childNodes[0].value.trim().replace(/\s+/g, " "), url }
  })
  return key(shape)
}
export function receiptComment(p: Projection) {
  requireThat(p.state === "done" && p.receipt && (!p.result || safeURL(p.result, true)), "conflict")
  const comment =
    "<p>" +
    html(p.progress) +
    "</p>" +
    (p.result ? '<p><a href="' + html(p.result) + '">Open result</a></p>' : "")
  const proof: CommentReceipt = { ref: key(p.request, p.receipt), digest: digest(comment) }
  return { comment, proof }
}
export function confirmComment(rows: Record<string, unknown>[], proof: CommentReceipt, assistant: string) {
  const entries = rows.filter((c) => c.external_id === proof.ref && c.external_source === "attache")
  if (!entries.length) return false
  const [comment] = entries
  requireThat(
    entries.length === 1 &&
      !comment.deleted_at &&
      !comment.is_deleted &&
      (comment.created_by === undefined || comment.created_by === assistant) &&
      digest(comment.comment_html) === proof.digest,
    "conflict",
  )
  return true
}
