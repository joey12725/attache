import { z } from "zod"
import { excerpt, key, requireThat, sensitive } from "../core/util.ts"
import type { Composio } from "./communication.ts"
import { extractText } from "./research.ts"

export type MessageKey = { account: string; binding: string; id: string; thread?: string; at: number }
export type MailHeader = MessageKey & {
  sender?: string
  address?: string
  subject: string
  state?: "draft" | "sent" | "received"
  unread?: boolean
  restricted?: boolean
}
export type MailReader = {
  accounts: { mail: Record<string, string>; messageBody?: boolean }
  mail: (account: string, query: string, signal: AbortSignal) => Promise<MailHeader[]>
  message: (row: MessageKey, signal: AbortSignal) => Promise<string | undefined>
}
const ident = z.string().regex(/^[a-zA-Z0-9_-]{1,180}$/)
const object = z.record(z.string(), z.unknown())
const labels = z.array(z.string().max(256)).max(500)
const trimmedEmail = z.email().max(254)
function from(value?: string) {
  if (!value || /[\p{Cc}\p{Cf}]/u.test(value)) return {}
  // A display name is a search hint, never an authenticated identity.
  const match = /^(?:[^<>]{0,250})<([^<>]+)>$/.exec(value.trim())
  const parsed = trimmedEmail.safeParse((match?.[1] ?? value).trim())
  const address = parsed.success ? parsed.data.toLowerCase() : undefined
  const name = mailLine(match ? value.slice(0, value.lastIndexOf("<")) : value, 80)
  const sender = address ? (name && !name.includes("@") ? name + " (" + address + ")" : address) : name
  return { address, sender }
}
const danger =
  /\b(?:pass(?:word|phrase|code|key)s?|verification(?:\s+code)?|(?:security|login|sign[ -]?in|reset|access|recovery|confirmation|one[- ]?time|backup|authentication|validation) (?:codes?|tokens?|links?|key)|magic link|verify (?:your|this)|authenticate|otp|mfa|2fa|two[- ](?:factor|step)|api[ -]?key|private key|credentials?|auth(?:orization)? token|pin (?:is|number)|secret(?:s| key)?|temporary code)\b/i
export const mailSensitive = (value: string) => {
  const normalized = value
    .normalize("NFKC")
    .replace(/[\p{Cf}\p{Cc}]/gu, "")
    .trim()
  return (
    sensitive(value) ||
    sensitive(normalized) ||
    danger.test(normalized) ||
    /(?:^|\D)\d{5,8}(?!\d)|\b(?:\d[ \u00a0-]?){13,19}\b|(?:^|\W)[\w-]{36,}(?:$|\W)/u.test(normalized)
  )
}
export function mailLine(value: string, bytes: number) {
  const line = value
    .normalize("NFKC")
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/(?:[a-z][a-z+.-]{1,16}:\/\/|www\.)\S+/gi, "[link omitted]")
    .replace(/@(?:everyone|here)\b/gi, "[mention]")
    .replace(/[<>*_~`|\\]/g, "")
    .replace(/[\u201c\u201d"]/g, "’")
    .replace(/\]\s*\(/g, "] (")
  return Buffer.byteLength(line) > bytes ? excerpt(line, bytes - 3) + "…" : line
}
export function binding(c: Composio, account: string) {
  requireThat(Object.hasOwn(c.accounts.mail, account), "auth")
  return key(c.api.base.href, c.accounts.identity, c.accounts.version, account, c.accounts.mail[account])
}
export function headers(client: Composio, account: string, rows: unknown[], through: number) {
  const ids = new Set<string>(),
    stamp = binding(client, account)
  const list: MailHeader[] = []
  for (const x of rows) {
    const r = object.parse(x)
    const id = ident.parse(r.messageId ?? r.message_id ?? r.id)
    const thread = ident.optional().parse(r.threadId ?? r.thread_id)
    const subject = z
      .string()
      .max(8192)
      .parse(r.subject ?? "")
    const sender = z
      .string()
      .max(8192)
      .optional()
      .parse(r.sender ?? r.from)
    const tags = labels.optional().parse(r.labelIds ?? r.label_ids ?? r.labels)
    const date = r.internalDate ?? r.internal_date
    const at = date === undefined ? Date.parse(String(r.messageTimestamp ?? r.date)) : Number(date)
    requireThat(Number.isSafeInteger(at) && at > 0 && at <= through && !ids.has(id), "partial")
    ids.add(id)
    if (tags?.some((x) => x === "TRASH" || x === "SPAM")) continue
    const restricted =
      [sender ?? "", subject].some(mailSensitive) || (!!sender && /[\p{Cc}\p{Cf}]/u.test(sender))
    list.push({
      id,
      account,
      binding: stamp,
      thread,
      at,
      restricted: restricted || undefined,
      subject: restricted ? "Private message" : mailLine(subject, 190) || "No subject",
      ...(restricted ? {} : from(sender)),
      unread: tags?.includes("UNREAD"),
      state: tags?.includes("DRAFT")
        ? "draft"
        : tags?.includes("SENT")
          ? "sent"
          : tags?.includes("INBOX")
            ? "received"
            : undefined,
    })
  }
  return list.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id))
}

const header = z.object({ name: z.string(), value: z.string() })
const part = z.object({
  mimeType: z.string(),
  filename: z.string().optional(),
  headers: z.array(header).max(500).optional(),
  body: z.object({ data: z.string().optional(), attachmentId: z.string().optional() }).optional(),
  parts: z.array(z.unknown()).optional(),
})
const message = z.object({
  id: ident,
  threadId: ident,
  internalDate: z.string().regex(/^\d+$/),
  labelIds: labels,
  payload: part,
})
// Inspect the parsed MIME tree only. Ignore attached messages and inline
// resources. Never open a link, attachment or tracking image.
async function readable(payload: z.infer<typeof part>, signal: AbortSignal) {
  let html: string | undefined, plain: string | undefined
  const queue: unknown[] = [payload]
  for (let i = 0; i < queue.length; i++) {
    requireThat(queue.length <= 128, "partial")
    const p = part.parse(queue[i])
    const mime = p.mimeType.toLowerCase()
    if (
      p.filename ||
      p.body?.attachmentId ||
      p.headers?.some(
        (h) => h.name.toLowerCase() === "content-disposition" && /^\s*attachment/i.test(h.value),
      )
    )
      continue
    if (mime.startsWith("multipart/") && p.parts) {
      queue.push(...p.parts)
      continue
    }
    if (!p.body?.data || (mime !== "text/plain" && mime !== "text/html")) continue
    const data = p.body.data
    requireThat(data.length <= 680_000 && /^[\w-]+={0,2}$/.test(data), "partial")
    const bytes = Buffer.from(data, "base64url")
    requireThat(bytes.toString("base64url") === data.replace(/=+$/, ""), "partial")
    const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim()
    if (!content) continue
    if (mime === "text/plain") {
      plain = content
      break
    }
    html ??= content
  }
  const body = plain ?? (html ? await extractText(html, signal) : undefined)
  if (!body || mailSensitive(body)) return
  const out = mailLine(body, 1150)
  return out && !mailSensitive(out) ? out : undefined
}
export async function byId(c: Composio, input: MessageKey, signal: AbortSignal) {
  const { account, id, thread, at } = input
  requireThat(
    c.accounts.messageBody &&
      c.api.base.pathname.endsWith("/api/v3.1/") &&
      binding(c, account) === input.binding &&
      ident.safeParse(id).success &&
      thread &&
      ident.safeParse(thread).success,
    "auth",
  )
  const endpoint = "https://gmail.googleapis.com/gmail/v1/users/me/messages/" + id
  const r = await c.api.json(
    "tools/execute/proxy",
    {
      signal,
      body: {
        connected_account_id: c.accounts.mail[account],
        user_id: c.accounts.identity,
        endpoint,
        method: "GET",
        parameters: [
          { type: "query", name: "format", value: "full" },
          { type: "query", name: "fields", value: "id,threadId,internalDate,labelIds,payload" },
        ],
      },
    },
    z.object({ status: z.literal(200), data: message }),
  )
  const m = r.data
  requireThat(
    m.id === id &&
      m.threadId === thread &&
      Math.abs(Number(m.internalDate) - at) < 1000 &&
      Number(m.internalDate) <= c.clock.now() &&
      !m.labelIds.some((x) => ["SPAM", "TRASH", "DRAFT"].includes(x)),
    "conflict",
  )
  const sender = m.payload.headers?.filter((h) => h.name.toLowerCase() === "from") ?? []
  if (sender.length > 1 || sender.some((h) => mailSensitive(h.value))) return
  const subject = m.payload.headers?.filter((h) => h.name.toLowerCase() === "subject") ?? []
  if (subject.length > 1 || subject.some((h) => mailSensitive(h.value))) return
  return readable(m.payload, signal)
}
