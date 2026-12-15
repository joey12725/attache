import { previousAnswer } from "../core/previous.ts"
import { isVoice } from "../core/inbox.ts"
import { privateReading, transient } from "../core/private-read.ts"
import { bounded, key, minute, requireThat } from "../core/util.ts"
import type { Context } from "../core/runtime.ts"
import type { Run, Outcome } from "../core/types.ts"
import { historyLimit, type ChatLine } from "../adapters/direct-chat.ts"
import { mailLine } from "../adapters/mail.ts"
import { chatBinding, textOperation, type Recipient } from "../adapters/messages.ts"
import { operationDigest, type Effect } from "../work/authority.ts"
import type { Outgoing } from "../work/outgoing.ts"

type Question = { kind: "reply" | "mine" | "theirs" | "when"; name?: string; contextual?: boolean }
export type Anchor = { id: string; digest: string; version?: string }
type Reference = { person: string; mine?: Anchor; theirs?: Anchor; until: number }
type View = Reference & { answer: string }
const fail = (text: string): Outcome => ({ text, failed: true, private: true })
const pronoun = /^(?:he|she|they|him|her|them)$/i
const clean = (text: string) =>
  text
    .replaceAll("’", "'")
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[.?!]+$/, "")
    .replace(/^(?:(?:can|could|would) you )?(?:please )?/i, "")
    .replace(/,? please$/i, "")
function question(text: string): Question | undefined {
  const q = clean(text)
  const reply =
    /^(?:did (.{1,80}?) (?:reply|respond|(?:text|write|message)(?: me)? back|get back to me)|(?:has|have) (.{1,80}?) (?:replied|responded|(?:texted|written|messaged)(?: me)? back|gotten back to me))(?: (to (?:that|it|my (?:text|message))))?(?: yet)?$/i.exec(
      q,
    )
  if (reply)
    return { kind: "reply", name: reply[1] ?? reply[2], contextual: /^to (that|it)$/i.test(reply[3] ?? "") }
  const incoming =
    /^(?:what (?:was|is)|what's|read(?: me)?|show(?: me)?) (?:the )?(?:last|latest|most recent) (?:text|message)(?: i got)? from (.{1,80})$/i.exec(
      q,
    ) ??
    /^(?:what (?:was|is)|what's|read(?: me)?|show(?: me)?) (.{1,80}?)'s (?:last|latest|most recent) (?:text|message)$/i.exec(
      q,
    ) ??
    /^what did (.{1,80}?) (?:last )?(?:text|message|send|write) me(?: last)?$/i.exec(q)
  if (incoming) return { kind: "theirs", name: incoming[1] }
  const outgoing =
    /^(?:what (?:was|is)|what's|read(?: me)?|show(?: me)?) my (?:last|latest|most recent) (?:text|message) to (.{1,80})$/i.exec(
      q,
    ) ?? /^what did i (?:last )?(?:text|message|send|write to) (.{1,80}?)(?: last)?$/i.exec(q)
  if (outgoing) return { kind: "mine", name: outgoing[1] }
  if (/^what did (?:he|she|they) say(?: back)?$|^(?:show|read)(?: me)? (?:the|their|his|her) reply$/i.test(q))
    return { kind: "theirs", contextual: true }
  if (/^what did i (?:(?:say|write|send|text)|ask (?:him|her|them))(?: again| exactly)?$/i.test(q))
    return { kind: "mine", contextual: true }
  if (/^when did (?:they|he|she) (?:send that|reply|text(?: me)?(?: back)?)$/i.test(q))
    return { kind: "when", contextual: true }
}
const pin = (row?: ChatLine): Anchor | undefined =>
  row && { id: row.id, digest: row.digest, version: row.version }
export const selectChat = (people: Recipient[] | undefined, hash: string) => {
  const matches = people?.filter((p) => !p.held && chatBinding(p) === hash)
  return matches?.length === 1 ? matches[0] : undefined
}
export function chatCurrent(run: Run, out: Outgoing) {
  const view = run.payload?.chatView as View | undefined
  return !view || (!!out.binding?.read && !!selectChat(out.binding.people, view.person))
}
export function chatReference(
  ctx: Pick<Context, "runtime">,
  out: Outgoing,
  old?: Run,
): Reference | undefined {
  if (!old) return
  const { store } = ctx.runtime
  const now = store.clock.now()
  const view = old.payload?.chatView as View | undefined
  if (view) return now < view.until && view.answer === key(old.outcome?.text) ? view : undefined
  if (old.updated + 5 * minute <= now) return
  const effects = store
    .rows<Effect>("effect", { group: old.id, status: "verified" })
    .map((r) => r.data)
    .filter(
      (e) =>
        e.revision === old.revision &&
        e.scope.action === "direct-text" &&
        e.proof?.state === "accepted" &&
        old.outcome?.evidence?.includes(e.proof.ref) &&
        !e.retired,
    )
  if (effects.length !== 1) return
  const e = effects[0],
    body = e.scope.args.text
  if (typeof body !== "string") return
  const people = out.binding?.people.filter(
    (p) => !p.held && operationDigest(textOperation(p, body)) === operationDigest(e.scope),
  )
  if (people?.length !== 1) return
  return {
    person: chatBinding(people[0]),
    mine: { id: key(e.proof!.ref), digest: key(body) },
    until: old.updated + 5 * minute,
  }
}
function latest(rows: ChatLine[]) {
  requireThat(!rows[1] || rows[0].at > rows[1].at, "partial")
  return rows[0] as ChatLine | undefined
}
export function pickedText(rows: ChatLine[], wanted: Anchor) {
  const found = rows.find((row) => row.id === wanted.id)
  requireThat(
    found && found.digest === wanted.digest && (!wanted.version || found.version === wanted.version),
    "expired",
  )
  return found
}
function describe(
  q: Question,
  rows: ChatLine[],
  target: Recipient,
  prior: Reference | undefined,
  zone: string,
) {
  const mine = rows.filter((r) => r.mine),
    theirs = rows.filter((r) => !r.mine)
  const owner = prior?.mine ? pickedText(mine, prior.mine) : latest(mine)
  const label = mailLine(target.label, 80)
  const time = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  })
  const stamp = (r: ChatLine) => time.format(r.at)
  const after = owner ? theirs.filter((r) => r.at > owner.at) : []
  const responding = !!owner && (q.kind === "reply" || (prior?.mine && !prior.theirs))
  if (responding) requireThat(!theirs.some((r) => r.at === owner.at), "partial")
  const answer =
    q.kind === "mine"
      ? undefined
      : prior?.theirs && q.kind !== "reply"
        ? pickedText(theirs, prior.theirs)
        : responding
          ? (latest(after.filter((r) => r.linked === owner!.id)) ?? latest(after))
          : latest(theirs)
  const refs = { mine: pin(owner), theirs: q.kind === "mine" ? prior?.theirs : pin(answer) }
  if (q.kind === "reply" || q.kind === "mine" || prior?.mine) {
    if (!owner) return { text: "I couldn’t find your text to " + label + " in the last 14 days." }
    if (!owner.confirmed) return { text: "I couldn’t confirm that your text to " + label + " went through." }
  }
  if (q.kind !== "mine" && !answer)
    return {
      ...refs,
      text: responding
        ? "I don’t see a text from " + label + " after yours on " + stamp(owner!) + "."
        : "I don’t see a text from " + label + " in the last 14 days.",
    }
  if (q.kind === "reply" || q.kind === "when") {
    const verb = answer!.linked === owner?.id && owner ? " replied to that message" : " texted"
    const qualification =
      owner && answer!.linked && answer!.linked !== owner.id
        ? " It was a reply to a different message."
        : owner && !answer!.linked && answer!.at > owner.at
          ? " It came after yours, with no direct reply link."
          : ""
    return { ...refs, text: label + verb + " on " + stamp(answer!) + "." + qualification }
  }
  const selected = q.kind === "mine" ? owner! : answer!
  const whose = q.kind === "mine" ? "You to " + label : label
  if (!selected.preview)
    return { ...refs, text: whose + " · " + stamp(selected) + ". I can’t safely show that text here." }
  return { ...refs, text: whose + " · " + stamp(selected) + "\n“" + selected.preview + "”" }
}

export async function chatTurn(ctx: Context, out: Outgoing): Promise<Outcome | undefined> {
  const { turn, run, runtime, fence } = ctx
  if (run.media.length || turn.attachmentCount) return
  const q = question(run.text)
  if (!q) return
  const named = q.name && !pronoun.test(q.name) ? q.name : undefined
  const old = !named || q.contextual || turn.reply ? previousAnswer(ctx) : undefined
  const prior = chatReference(ctx, out, old)
  if (q.contextual && !q.name && !prior && !old?.payload?.chatView) return
  if (
    !turn.direct ||
    turn.audience !== "owner" ||
    turn.actor !== runtime.settings.profile.principalRef ||
    (isVoice(turn.source) && !turn.consent)
  ) {
    transient(ctx)
    return { text: "I can check texts in a private conversation with you.", failed: true }
  }
  privateReading(ctx)
  if (isVoice(turn.source)) {
    const current = runtime.inbox.current(fence)!
    current.payload = { ...current.payload, privateDelivery: true }
    runtime.inbox.save(current)
  }
  const messaging = out.binding
  const to = named ? out.resolve(named) : prior && selectChat(messaging?.people, prior.person)
  if (
    !messaging?.read ||
    !to ||
    ((q.contextual || turn.reply) && !prior) ||
    (prior && prior.person !== chatBinding(to))
  )
    return fail("I couldn’t match one current private chat. Use the full name and the message you mean.")
  const now = runtime.store.clock.now(),
    until = prior?.until ?? now + 5 * minute
  privateReading(ctx, until)
  const person = chatBinding(to)
  try {
    const history = await bounded(5000, (s) => messaging.read!(to, now, s), ctx.signal)
    requireThat(
      selectChat(out.binding?.people, person) === to &&
        out.binding?.read === messaging.read &&
        (!named || out.resolve(named) === to) &&
        !ctx.signal.aborted &&
        runtime.store.clock.now() < until,
      "expired",
    )
    if (old) requireThat(runtime.inbox.get(old.id)?.revision === old.revision, "expired")
    requireThat(
      history.every((r) => r.at <= now && r.at >= now - historyLimit) &&
        new Set(history.map((r) => r.id)).size === history.length,
      "partial",
    )
    const result = describe(
      q,
      history.slice().sort((a, b) => b.at - a.at),
      to,
      prior,
      runtime.settings.profile.timeZone,
    )
    const text = (runtime.settings.mode === "fixture" ? "Sample only · " : "") + result.text
    const current = runtime.inbox.current(fence)
    requireThat(current && current.state === "running", "cancelled")
    if ("mine" in result) {
      const view: View = { person, mine: result.mine, theirs: result.theirs, until, answer: key(text) }
      current.payload = { ...current.payload, chatView: view }
      runtime.inbox.save(current)
    }
    return { text, private: true, evidence: [key(person, now, result)] }
  } catch {
    return fail("I couldn’t verify the same conversation and message order. Check the chat directly.")
  }
}
