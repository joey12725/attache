import { isVoice } from "../core/inbox.ts"
import { previousAnswer } from "../core/previous.ts"
import { privateReading, readingCurrent, transient } from "../core/private-read.ts"
import type { Context } from "../core/runtime.ts"
import type { Outcome } from "../core/types.ts"
import { bounded, day, instant, key, minute, offsetDate, parallel, requireThat, zoned } from "../core/util.ts"
import { mailSensitive, type MailHeader, type MailReader, type MessageKey } from "../adapters/mail.ts"
import type { Memory } from "../memory/service.ts"

type Search = {
  term: string
  query: string
  size: number
  read?: boolean
  sender?: boolean
  from?: number
  to?: number
  period?: string
  inbox?: boolean
  unread?: boolean
  mailbox?: string
}
type View = {
  answer: string
  search: Search
  rows: MessageKey[]
  offset: number
  until: number
  prefix: string
  next: boolean
}
const failure = (text: string): Outcome => ({ text, private: true, failed: true })
const stale = () =>
  failure("I don’t have a current email list for that. Search again or reply to the list you meant.")
const tidy = (text: string) =>
  text
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[!?\.]+$/, "")
    .replace(/^(?:(?:can|could|would) you )?(?:please )?/i, "")
    .replace(/,? please$/i, "")
export function mailSearch(input: string, now: number, zone: string): Search | undefined {
  if (!/\b(?:e-?mails?|gmail|mail|inbox)\b/i.test(input)) return
  let text = tidy(input)
  const specific = /\s+in (?:my |the )?([\p{L}\p{N}._+-]{1,45}) (?:mailbox|account)$/iu.exec(text)
  if (specific) text = text.slice(0, specific.index)
  const mailbox = specific?.[1]
  const period = / (today|yesterday|this week|in the (?:last|past) (?:7|seven) days|lately|recently)$/i
    .exec(text)?.[1]
    .toLowerCase()
  if (period) text = text.slice(0, -period.length - 1)
  const nowHere = zoned(now, zone),
    date = nowHere.toPlainDate().toString()
  const midnight = (days: number) => instant(offsetDate(date, days), "00:00", zone)
  const inbox =
    /^(?:what(?:'s|’s| is)(?: new)? in|list|show(?: me)?|check|any(?: new)?) (?:my |the )?(?:(unread|new|recent|latest) )?(?:inbox|emails?)$/i.exec(
      text,
    )
  const range =
    period === "today"
      ? { from: midnight(0), to: midnight(1), period }
      : period === "yesterday"
        ? { from: midnight(-1), to: midnight(0), period }
        : period === "this week"
          ? { from: midnight(1 - nowHere.dayOfWeek), to: midnight(8 - nowHere.dayOfWeek), period }
          : period || inbox
            ? { from: now - 7 * day, to: undefined, period: "in the last seven days" }
            : undefined
  const bounds = range
    ? " after:" +
      (Math.floor(range.from / 1000) - 1) +
      (range.to ? " before:" + Math.floor(range.to / 1000) : "")
    : ""
  if (inbox) {
    const unread = inbox[1]?.toLowerCase() === "unread"
    return {
      term: unread ? "unread email" : "recent email",
      query: "in:inbox" + (unread ? " is:unread" : "") + bounds,
      size: 5,
      unread,
      inbox: true,
      ...range,
      mailbox,
    }
  }
  const mail =
    /^(?:search(?: through)?|find(?: me)?|look (?:in|through|for)|check|show(?: me)?|list|read(?: me)?|what (?:is|was|are|were)|what['’]s|any|(?:did i (?:get|receive)|do i have)(?: any)?)(?: my| the| my last| a)?(?: (latest|last|most recent))? (?:e-?mails?|mail|inbox|gmail)(?: messages?)? (from|about|for|containing|with the subject|on) (.+)$/i.exec(
      text,
    )
  if (!mail) return
  const term = mail[3].replace(/^(?:["“])(.+)["”]$/, "$1").trim()
  const sender = mail[2].toLowerCase() === "from"
  const read = /^read\b/i.test(text)
  const prefix = sender ? "from:" : mail[2].toLowerCase() === "with the subject" ? "subject:" : ""
  const phrase = prefix || /^["“]/.test(mail[3])
  const onlyInbox = /\binbox\s+(?:from|about|for|containing|with the subject|on)\b/i.test(text)
  const query =
    (onlyInbox ? "in:inbox " : "") + (phrase ? prefix + '"' + term + '"' : term) + " -in:drafts" + bounds
  return { term, query, size: mail[1] || read ? 1 : 5, mailbox, sender, read, inbox: onlyInbox, ...range }
}
function selected(text: string) {
  const match =
    /^(?:read(?: me)?|open|show(?: me)?|what(?:'s|’s| is) in|what (?:did|does)) (?:the )?(?:(?:email|message) )?(?:(?:number |#))?(first|second|third|fourth|fifth|last|it|that|this|one|two|three|four|five|[1-5])(?: (?:one|email|message))?(?: say)?$/i.exec(
      text,
    )
  if (!match) return
  const term = match[1].toLowerCase()
  if (term === "last") return -1
  if (/^(it|that|this)$/.test(term)) return "single"
  if (/^\d$/.test(term)) return Number(term) - 1
  return (
    ["first", "second", "third", "fourth", "fifth", "one", "two", "three", "four", "five"].indexOf(term) % 5
  )
}
const ref = (row: MessageKey) => key(row.binding, row.id, row.thread, row.at)
function identify(row: MailHeader): MessageKey {
  return { account: row.account, binding: row.binding, id: row.id, thread: row.thread, at: row.at }
}
function describe(row: MailHeader, stamp: Intl.DateTimeFormat) {
  const status = [
    row.state === "sent" ? "Sent" : row.state === "draft" ? "Draft" : "",
    row.unread ? "Unread" : "",
  ]
    .filter(Boolean)
    .join(", ")
  return [row.subject, row.sender, row.account, stamp.format(row.at), status].filter(Boolean).join(" · ")
}
async function open(ctx: Context, client: MailReader, row: MessageKey, summary: string, sample: string) {
  if (!client.accounts.messageBody || !row.thread)
    return failure(sample + summary + "\nI can only verify headers for that message here.")
  const content = await bounded(4000, (s) => client.message(row, s), ctx.signal).catch(() => undefined)
  if (!content)
    return failure(
      sample + "I couldn’t verify a safe text preview of that message. Open it directly in your mailbox.",
    )
  return {
    text: sample + summary + "\nMessage excerpt\n“" + content + "”",
    private: true,
    evidence: [ref(row)],
  }
}
const allowed = (ctx: Context) =>
  ctx.turn.direct &&
  ctx.turn.actor === ctx.runtime.settings.profile.principalRef &&
  ctx.turn.audience === "owner" &&
  (!isVoice(ctx.turn.source) || ctx.turn.consent === true)
function permitted(search: Search) {
  return (
    search.term.length >= 2 &&
    search.term.length <= 220 &&
    /^[\p{L}\p{N} .,@'+\u2019&_-]+$/u.test(search.term) &&
    !/(?:^|\s)-|(?:^|\s)OR(?:\s|$)|\b(?:and then|then send|and send|and (?:forward|reply|post|delete|archive))\b/i.test(
      search.term,
    ) &&
    !mailSensitive(search.term)
  )
}
async function latest(ctx: Context, client: MailReader, aliases: string[], q: Search) {
  const checked = ctx.runtime.store.clock.now()
  const pages = await parallel(aliases, 4, async (account) => {
    const rows = await bounded(4800, (s) => client.mail(account, q.query, s), ctx.signal).catch(
      () => undefined,
    )
    if (
      !rows ||
      rows.some(
        (r) =>
          r.account !== account ||
          !r.id ||
          !r.binding ||
          !Number.isSafeInteger(r.at) ||
          r.at > ctx.runtime.store.clock.now(),
      )
    )
      return
    if (q.sender && rows.some((r) => (!r.sender && !r.restricted) || (q.term.includes("@") && !r.address)))
      return
    if (q.unread && rows.some((r) => r.unread === undefined)) return
    return rows.filter(
      (r) =>
        (!q.from || r.at >= q.from) &&
        (!q.to || r.at < q.to) &&
        (!q.unread || r.unread) &&
        r.state !== "draft" &&
        (!q.sender || !q.term.includes("@") || r.address === q.term.toLowerCase()),
    )
  })
  const missing = aliases.filter((_, i) => !pages[i])
  const rows = pages
    .flatMap((p) => p ?? [])
    .sort((a, b) => b.at - a.at || a.account.localeCompare(b.account) || a.id.localeCompare(b.id))
  return { rows, missing, checked }
}

export async function mailTurn(
  ctx: Context,
  memory: Memory,
  client: MailReader | undefined,
  fixture = false,
): Promise<Outcome | undefined> {
  if (ctx.run.media.length) return
  const { turn, run, runtime, fence } = ctx,
    now = runtime.store.clock.now()
  const text = tidy(run.text)
  const search = mailSearch(run.text, turn.at, runtime.settings.profile.timeZone)
  const more =
    /^(?:show(?: me)? (?:the )?(?:next (?:five|5)|more|older)|more|next (?:page|five|5)|older)(?: emails?| messages?| results?)?$/i.test(
      text,
    )
  const choice = selected(text)
  if (!search && !more && choice === undefined) return
  const prior = search ? undefined : previousAnswer(ctx)
  const view = prior?.payload?.mailView as View | undefined
  if (!search && !view && !/\bemails?\b/i.test(text)) return
  if (!allowed(ctx)) {
    transient(ctx)
    return { text: "I can check email in a private conversation with you.", failed: true }
  }
  privateReading(ctx)
  if (isVoice(turn.source)) {
    const live = runtime.inbox.current(fence)!
    live.payload = { ...live.payload, privateDelivery: true }
    runtime.inbox.save(live)
  }
  if (!client || !Object.keys(client.accounts.mail).length)
    return failure("I don’t have a verified mailbox here.")
  const stamp = new Intl.DateTimeFormat("en-US", {
    timeZone: runtime.settings.profile.timeZone,
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  })
  const sample = fixture ? "Sample only · " : ""
  let q = search,
    offset = 0
  if (!q) {
    if (
      !view ||
      !prior?.outcome ||
      view.answer !== key(prior.outcome.text) ||
      now >= view.until ||
      !readingCurrent(prior, now)
    )
      return stale()
    privateReading(ctx, view.until)
    if (choice !== undefined) {
      if (choice === "single" && view.rows.length !== 1)
        return failure("Which email number did you mean? Reply to the list.")
      const row = view.rows.at(choice === "single" ? 0 : choice)
      if (!row) return failure("That number wasn’t on the list. Reply to the list with the email number.")
      return open(ctx, client, row, row.account + " · " + stamp.format(row.at), sample)
    }
    if (!view.next) return { text: sample + "That’s the end of the verified list.", private: true }
    q = view.search
    offset = view.offset + view.rows.length
  }
  if (!permitted(q))
    return failure(
      "Use a short sender name, address or subject. I keep sign-in and access details out of email search.",
    )
  const aliases = Object.keys(client.accounts.mail).filter(
    (a) => !q.mailbox || a.toLowerCase() === q.mailbox.toLowerCase(),
  )
  if (!aliases.length) return failure("I don’t have a verified mailbox with that name.")
  // Old archive hits can flag a coverage gap. They cannot replace a current
  // mailbox read, authorize a message, or supply a body for the response.
  const archived = await memory.find(
    { query: q.term, channels: ["email.message", "imap.message"], asOf: Math.min(now, turn.at), limit: 8 },
    ctx.signal,
    600,
  )
  const { rows, missing, checked } = await latest(ctx, client, aliases, q)
  const until = view?.until ?? checked + 5 * minute
  privateReading(ctx, until)
  const incomplete = missing.length > 0
  const warning = incomplete ? "I couldn’t finish checking " + missing.join(", ") + "." : ""
  const scope = [
    q.inbox ? "in inbox mail" : "",
    q.period,
    aliases.length === 1 ? "in " + aliases[0] : "across " + aliases.join(", "),
  ]
    .filter(Boolean)
    .join(" ")
  if (incomplete && (!rows.length || q.size === 1 || view))
    return failure(
      sample + warning + " I can’t verify " + (q.size === 1 ? "the latest match." : "the full result."),
    )
  if (
    view &&
    view.prefix !==
      key(
        aliases,
        rows.slice(0, offset).map((r) => key(r)),
      )
  )
    return failure("The mail list changed. Please repeat your search for the current order.")
  if (!rows.length) {
    const lead =
      !q.inbox &&
      !q.period &&
      archived.rows.some((r) => r.observed <= now && r.content.toLowerCase().includes(q.term.toLowerCase()))
    return {
      text:
        sample +
        "No current matches " +
        scope +
        "." +
        (lead ? " The archive had a possible match I couldn’t confirm." : ""),
      private: true,
    }
  }
  const shown = rows.slice(offset, offset + q.size)
  if (!shown.length) return { text: sample + "That’s the end of the current list.", private: true }
  if (q.read && shown[0].restricted) return failure("I can’t show a preview of that private message here.")
  if (q.read) return open(ctx, client, identify(shown[0]), describe(shown[0], stamp), sample)
  const end = offset + shown.length,
    next = end < rows.length
  const count = rows.length === 1 ? "1 match" : rows.length + " matches"
  const range =
    rows.length === shown.length
      ? ""
      : (offset + 1 === end ? "Showing " + end : "Showing " + (offset + 1) + "–" + end) + " of "
  const title = sample + range + count + (incomplete ? " in the mailboxes I could check" : " " + scope) + "."
  const answer = [title, ...shown.map((r, i) => i + 1 + ". " + describe(r, stamp)), warning]
    .filter(Boolean)
    .join("\n")
  const live = runtime.inbox.current(fence)
  requireThat(live?.state === "running" && !ctx.signal.aborted, "cancelled")
  const selection: View = {
    answer: key(answer),
    search: q,
    rows: shown.map((r) => ({ ...identify(r), thread: r.restricted ? undefined : r.thread })),
    offset,
    until,
    prefix: key(
      aliases,
      rows.slice(0, end).map((r) => key(r)),
    ),
    next: next && !incomplete,
  }
  live.payload = { ...live.payload, mailView: selection }
  runtime.inbox.save(live)
  return { text: answer, private: true, evidence: shown.map(ref) }
}
