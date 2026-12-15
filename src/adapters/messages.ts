import { sentStyle } from "../delivery/writing.ts"
import { z } from "zod"
import { key, minute, requireThat, sensitive, type Clock } from "../core/util.ts"
import type { Store } from "../core/store.ts"
import type { Operation, Proof } from "../work/authority.ts"
import type { ErrandPort } from "../work/errands.ts"
import type { Http } from "./http.ts"

const id = z
  .string()
  .min(1)
  .max(220)
  .refine((v) => !sensitive(v) && v !== "." && v !== ".." && !/[\p{Cc}]/u.test(v))
const name = z
  .string()
  .trim()
  .min(2)
  .max(80)
  .refine((v) => !sensitive(v) && !/[:"“”\p{Cc}]/u.test(v))
export const recipient = z
  .object({
    person: id,
    chat: id,
    account: id,
    peer: id,
    self: id,
    label: name,
    register: z.enum(["familiar", "casual", "professional", "neutral"]).optional(),
    aliases: z.array(name).max(12).default([]),
    held: z.boolean().default(false),
  })
  .strict()
  .refine((r) => r.peer !== r.self)
export type Recipient = z.output<typeof recipient>
export const chatBinding = (p: Recipient) => key(p.person, p.account, p.self, p.peer, p.chat)
export const messageArgs = z
  .object({
    person: id,
    account: id,
    peer: id,
    self: id,
    text: z
      .string()
      .trim()
      .min(1)
      .max(1800)
      .refine((v) => !sensitive(v)),
  })
  .strict()
const participant = z.object({
  id,
  isSelf: z.boolean().optional(),
  isNetworkBot: z.boolean().optional(),
  isPending: z.boolean().optional(),
})
const session = z.object({
  id,
  accountID: id,
  type: z.literal("single"),
  mergedIntoChatID: z.string().nullish(),
  participants: z.object({
    total: z.int(),
    hasMore: z.literal(false),
    items: z.array(participant).min(1).max(2),
  }),
})
const submitted = z.object({ chatID: id, pendingMessageID: id })
const row = z.object({
  id,
  chatID: id,
  accountID: id,
  senderID: id,
  timestamp: z.string(),
  isSender: z.literal(true),
  text: z.string(),
  isHidden: z.boolean().optional(),
  isDeleted: z.boolean().optional(),
  type: z.literal("TEXT"),
  sendStatus: z.object({ status: z.string() }).optional(),
})
type Submission = { at: number; args: string; pending?: string }
const path = (chat: string) => "v1/chats/" + encodeURIComponent(chat)

export async function verifiedChat(
  api: Http,
  p: Pick<Recipient, "chat" | "account" | "self" | "peer">,
  signal: AbortSignal,
) {
  const info = await api.json(path(p.chat), { signal }, session)
  const parties = info.participants.items
  const ok =
    info.id === p.chat &&
    info.accountID === p.account &&
    !info.mergedIntoChatID &&
    info.participants.total === parties.length &&
    parties.filter((x) => x.id === p.peer && !x.isSelf).length === 1 &&
    parties.every(
      (x) =>
        !x.isNetworkBot && !x.isPending && ((x.id === p.peer && !x.isSelf) || (x.id === p.self && x.isSelf)),
    )
  return { ok, proof: key(info) }
}
export async function writingSample(api: Http, p: Recipient, now: number, signal: AbortSignal) {
  requireThat(!p.held && (await verifiedChat(api, p, signal)).ok, "auth")
  const messages = await api.json(
    path(p.chat) + "/messages",
    { signal },
    z.object({ items: z.array(z.unknown()).max(500), hasMore: z.boolean() }),
  )
  const candidates = messages.items.flatMap((item) => {
    const parsed = row.safeParse(item)
    if (!parsed.success) return []
    const m = parsed.data
    if (
      m.accountID !== p.account ||
      m.chatID !== p.chat ||
      m.senderID !== p.self ||
      m.isDeleted ||
      m.isHidden ||
      m.sendStatus?.status !== "SUCCESS"
    )
      return []
    return [{ at: Date.parse(m.timestamp), id: m.id, content: m.text }]
  })
  return sentStyle(candidates, now)
}
export function textOperation(to: Recipient, text: string): Operation {
  const { person, account, peer, self } = to
  return {
    capability: "communicate",
    action: "direct-text",
    target: to.chat,
    args: messageArgs.parse({ person, account, peer, self, text }),
  }
}
// A pending ID is only a lookup handle. No fallback matching by message text,
// chat title, elapsed time or first name is safe after a lost response.
export class DirectTexts implements ErrandPort {
  api: Http
  store: Store
  clock: Clock
  recipients: Recipient[]
  constructor(api: Http, store: Store, people: Recipient[]) {
    this.api = api
    this.store = store
    this.clock = store.clock
    this.recipients = people
  }
  private parse(op: Operation) {
    const args = messageArgs.parse(op.args)
    const matches = this.recipients.filter(
      (p) =>
        !p.held &&
        p.person === args.person &&
        p.account === args.account &&
        p.chat === op.target &&
        p.peer === args.peer &&
        p.self === args.self,
    )
    requireThat(
      matches.length === 1 && op.capability === "communicate" && op.action === "direct-text",
      "auth",
    )
    return args
  }
  prepare: ErrandPort["prepare"] = async (operation, signal) => {
    const p = this.parse(operation)
    const { ok, proof } = await verifiedChat(this.api, { ...p, chat: operation.target }, signal)
    const at = this.clock.now()
    return {
      operation,
      ready: ok,
      at,
      expires: at + minute,
      proof,
      blocker: ok ? undefined : "The chat participants changed. I haven’t sent anything.",
    }
  }
  commit: ErrandPort["commit"] = async (request, op, grant, signal, eligible, beforeDispatch) => {
    const a = this.parse(op)
    requireThat(
      grant.basis === "explicit" &&
        grant.operation === "communicate" &&
        grant.argumentsDigest === key(op.capability, op.action, op.target, op.args),
      "auth",
    )
    // This is the last remote read before the only non-idempotent request.
    const verified = await this.prepare(op, signal)
    requireThat(
      verified.ready &&
        (!grant.expiresAt || Date.parse(grant.expiresAt) > this.clock.now()) &&
        !signal.aborted,
      "auth",
    )
    const attempt: Submission = { args: key(op), at: this.clock.now() }
    const dispatch = () => {
      const now = this.clock.now()
      requireThat(
        verified.at <= now &&
          verified.expires &&
          verified.expires > now &&
          eligible?.() !== false &&
          !grant.revokedAt &&
          (!grant.expiresAt || Date.parse(grant.expiresAt) > now),
        "expired",
      )
      this.parse(op)
      attempt.at = now
      requireThat(this.store.add("chat-submission", request, attempt), "unknown")
      return true
    }
    try {
      const ack = await this.api.json(
        path(op.target) + "/messages",
        { signal, eligible: dispatch, beforeDispatch, body: { text: a.text } },
        submitted,
      )
      requireThat(ack.chatID === op.target, "unknown")
      this.store.put("chat-submission", request, { ...attempt, pending: ack.pendingMessageID })
    } catch {
      // A malformed or lost API response cannot establish non-delivery.
      requireThat(false, "unknown")
    }
  }
  reconcile: ErrandPort["reconcile"] = async (request, op, signal) => {
    const previous = this.store.get<Submission>("chat-submission", request)
    if (!previous) return "absent"
    const a = this.parse(op)
    if (!previous.pending || previous.args !== key(op)) return "unknown"
    const m = await this.api.json(
      path(op.target) + "/messages/" + encodeURIComponent(previous.pending),
      { signal },
      row,
    )
    const sent = Date.parse(m.timestamp)
    if (
      m.isHidden ||
      m.isDeleted ||
      m.chatID !== op.target ||
      m.accountID !== a.account ||
      m.senderID !== a.self ||
      m.text !== a.text ||
      !Number.isFinite(sent) ||
      sent < previous.at - minute ||
      sent > this.clock.now() + minute
    )
      return "unknown"
    if (m.sendStatus?.status === "FAIL_PERMANENT") return "absent"
    if (m.sendStatus?.status !== "SUCCESS") return "unknown"
    const proof: Proof = { key: request, target: op.target, state: "accepted", at: sent, ref: m.id }
    return proof
  }
}
