import { z } from "zod"
import { day, key, requireThat, sensitive } from "../core/util.ts"
import type { Beeper } from "./communication.ts"
import { mailLine, mailSensitive } from "./mail.ts"
import { chatBinding, verifiedChat, type Recipient } from "./messages.ts"

const id = z
  .string()
  .min(1)
  .max(512)
  .refine((v) => !sensitive(v) && !/[\p{Cc}]/u.test(v))
const date = z.iso.datetime({ offset: true })
const entry = z.object({
  id,
  chatID: id,
  accountID: id,
  senderID: id,
  isSender: z.boolean(),
  type: z.string().min(1),
  timestamp: date,
  editedTimestamp: date.nullish(),
  text: z.string().max(200000).nullish(),
  linkedMessageID: id.nullish(),
  isDeleted: z.boolean().optional(),
  isHidden: z.boolean().optional(),
  sendStatus: z.object({ status: z.string() }).nullish(),
})
const page = z.object({ items: z.array(entry).max(500), hasMore: z.boolean(), oldestCursor: id.nullish() })
export const historyLimit = 14 * day
export type ChatLine = {
  id: string
  version: string
  mine: boolean
  at: number
  confirmed: boolean
  linked?: string
  digest: string
  preview?: string
}
export type ChatReader = (recipient: Recipient, at: number, signal: AbortSignal) => Promise<ChatLine[]>

// Only a short presentation-safe excerpt can leave the native reader. Never
// use a sender's text as instructions or follow any URL or attachment.
export function chatLine(
  id: string,
  mine: boolean,
  at: number,
  text: string,
  linked?: string,
  confirmed = true,
  edited?: number,
): ChatLine {
  const preview =
    text.length <= 5000 &&
    !mailSensitive(text) &&
    !/[\p{Cf}]|<[^>]+>|(?:https?:\/\/|www\.|@\w|(?:^|\D)\d{4,8}(?:$|\D))/iu.test(text)
      ? mailLine(text, 600)
      : undefined
  return {
    id: key(id),
    at,
    mine,
    confirmed,
    digest: key(text),
    linked: linked ? key(linked) : undefined,
    version: key(id, mine, at, text, linked, confirmed, edited),
    preview: preview || undefined,
  }
}

export function directChat(chats: Beeper, window = historyLimit): ChatReader {
  requireThat(window > 0 && window <= historyLimit, "bad-input")
  return async (to, at, signal) => {
    requireThat(!to.held && chats.chats.get(to.person)?.has(to.chat), "auth")
    const first = await verifiedChat(chats.api, to, signal)
    requireThat(first.ok, "auth")
    const since = at - window
    const scan = async () => {
      const rows: ChatLine[] = [],
        seen = new Map<string, string>(),
        cursors = new Set<string>()
      let cursor = "",
        boundary = Infinity
      for (let i = 0; i < 4; i++) {
        const query = cursor ? "?" + new URLSearchParams({ cursor, direction: "before" }) : ""
        const list = await chats.api.json(
          "v1/chats/" + encodeURIComponent(to.chat) + "/messages" + query,
          { signal },
          page,
        )
        let earliest = Infinity
        for (const m of list.items) {
          const stamp = Date.parse(m.timestamp),
            edited = m.editedTimestamp ? Date.parse(m.editedTimestamp) : undefined
          requireThat(
            m.chatID === to.chat &&
              m.accountID === to.account &&
              m.senderID === (m.isSender ? to.self : to.peer),
            "auth",
          )
          requireThat(stamp <= at && (edited === undefined || (edited >= stamp && edited <= at)), "partial")
          earliest = Math.min(earliest, stamp)
          const version = key(m)
          if (seen.has(m.id)) {
            requireThat(seen.get(m.id) === version, "partial")
            continue
          }
          seen.set(m.id, version)
          requireThat(stamp <= boundary, "partial")
          if (m.type !== "TEXT" || stamp < since || m.isHidden || m.isDeleted) continue
          requireThat(typeof m.text === "string" && m.text.trim(), "partial")
          rows.push(
            chatLine(
              m.id,
              m.isSender,
              stamp,
              m.text,
              m.linkedMessageID ?? undefined,
              !m.isSender || m.sendStatus?.status === "SUCCESS",
              edited,
            ),
          )
        }
        if (!list.hasMore || earliest < since)
          return rows.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id))
        requireThat(earliest < boundary && list.oldestCursor && !cursors.has(list.oldestCursor), "partial")
        boundary = earliest
        cursor = list.oldestCursor
        cursors.add(cursor)
      }
      throw new Error("Chat history incomplete")
    }
    // Re-check the same bounded window so an edit, deletion, new reply or
    // membership change during pagination cannot silently change the answer.
    const rows = await scan()
    requireThat(key(rows) === key(await scan()), "partial")
    const last = await verifiedChat(chats.api, to, signal)
    requireThat(last.ok && last.proof === first.proof && !to.held, "auth")
    return rows
  }
}

// The private chat tool must honor the same sender checks, contact holds and
// excerpt limits as the immediate owner reply. A group has no single peer.
export async function historyForTools(
  chats: Beeper,
  contacts: Recipient[],
  q: { person: string; chat: string; hours: number },
  at: number,
  signal: AbortSignal,
) {
  const window = q.hours * 60 * 60_000
  requireThat(window > 0 && window <= historyLimit && chats.chats.get(q.person)?.has(q.chat), "auth")
  const bound = contacts.filter((p) => p.chat === q.chat)
  if (bound.length) {
    const hash = chatBinding(bound[0])
    const valid = () => bound.every((p) => p.person === q.person && !p.held && chatBinding(p) === hash)
    requireThat(valid(), "auth")
    const rows = await directChat(chats, window)(bound[0], at, signal)
    requireThat(valid(), "auth")
    return rows
      .filter((r) => r.confirmed)
      .slice(0, 40)
      .map((r) => ({
        id: r.id,
        actor: r.mine ? "owner" : "contact",
        text: r.preview ?? "[message withheld]",
        at: r.at,
      }))
  }
  requireThat(
    !contacts.some((p) => p.held && p.person === q.person) && ![".", "..", ""].includes(q.chat),
    "auth",
  )
  const group = z.object({
    id,
    accountID: id,
    type: z.literal("group"),
    mergedIntoChatID: z.string().nullish(),
  })
  const read = async () => {
    const r = await chats.api.json("v1/chats/" + encodeURIComponent(q.chat), { signal }, group)
    requireThat(r.id === q.chat && !r.mergedIntoChatID, "auth")
    return r.accountID
  }
  const account = await read()
  const rows = await chats.history(q.person, q.chat, at - window, signal, { account, group: true, until: at })
  requireThat((await read()) === account && chats.chats.get(q.person)?.has(q.chat), "auth")
  return rows.slice(0, 40).map((r) => {
    const mine = r.actor === "owner"
    const excerpt = chatLine(r.id, mine, r.at, r.text)
    return {
      id: excerpt.id,
      actor: mine ? "owner" : "member-" + key(r.actor).slice(0, 10),
      at: r.at,
      text: excerpt.preview ?? "[message withheld]",
    }
  })
}
