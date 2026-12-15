import { isVoice, revisionOf } from "../core/inbox.ts"
import type { Context, Runtime } from "../core/runtime.ts"
import type { Outcome, Run } from "../core/types.ts"
import { bounded, hour, key, minute, requireThat } from "../core/util.ts"
import { previousAnswer } from "../core/previous.ts"
import { privateReading, transient } from "../core/private-read.ts"
import { replyRequest, replyTime } from "../core/reply-time.ts"
import { chatReference, selectChat, pickedText, type Anchor } from "../surfaces/texts.ts"
import { historyLimit } from "../adapters/direct-chat.ts"
import { mailLine } from "../adapters/mail.ts"
import { chatBinding } from "../adapters/messages.ts"
import type { Outgoing } from "./outgoing.ts"

type Target = { person: string; mine?: Anchor; until: number }
export type ReplyCheck = {
  person: string
  mine: Anchor
  observed: number
  due: number
  subject: string
  anyText: boolean
}
const gap = (text: string): Outcome => ({ text, private: true, failed: true })
const named = (who: string) => !/^(?:he|she|they|him|her|them)$/i.test(who)

// Freeze what "they" referred to before any other owner turn can arrive.
// Only digests survive the immediate conversation, never the actual text.
export function bindReplyCheck(runtime: Runtime, out: Outgoing, run: Run) {
  const parsed = replyRequest(run.text)
  if (!parsed || run.payload?.replyChange) return
  const turn = runtime.inbox.source(run)
  if (
    !turn ||
    turn.audience !== "owner" ||
    !turn.direct ||
    turn.media.length ||
    turn.attachmentCount ||
    (isVoice(turn.source) && !turn.consent) ||
    runtime.inbox.focus(run.focus)?.session !== run.session
  )
    return
  const prior = chatReference({ runtime }, out, previousAnswer({ runtime, run, turn }))
  const to = named(parsed.who)
    ? out.resolve(parsed.who)
    : prior && selectChat(out.binding?.people, prior.person)
  if (
    !to ||
    (!named(parsed.who) && !prior?.mine) ||
    (turn.reply && (!prior?.mine || prior.person !== chatBinding(to)))
  )
    return
  const person = chatBinding(to)
  const target: Target = {
    person,
    mine: prior?.person === person ? prior.mine : undefined,
    until: Math.min(
      runtime.store.clock.now() + 5 * minute,
      prior?.person === person ? prior.until : Infinity,
    ),
  }
  runtime.store.add("reply-target", revisionOf(run), target, { due: target.until })
}

async function arm(ctx: Context, check: ReplyCheck, ack: boolean): Promise<undefined> {
  const { runtime, fence, signal, turn } = ctx,
    { store } = runtime
  const r = store.tx(() => {
    const live = runtime.inbox.current(fence),
      now = store.clock.now()
    requireThat(
      live && !signal.aborted && check.due > now && check.due < check.observed + historyLimit,
      "expired",
    )
    live.state = "waiting"
    live.intent = "reminder"
    live.lease = undefined
    live.updated = now
    live.due = live.deadline = check.due
    live.progress = "Scheduled a private reply check"
    live.remaining = "Recheck the same message once"
    live.payload = { privateReading: true, privateDelivery: isVoice(turn.source), replyCheck: check }
    runtime.inbox.save(live)
    runtime.inbox.activate(live)
    runtime.plane.stage(live)
    store.remove("reply-target", revisionOf(live))
    return live
  })
  if (!ack) return
  const time = new Intl.DateTimeFormat("en-US", {
    timeZone: runtime.settings.profile.timeZone,
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(check.due)
  await runtime.notice(
    r,
    "I’ll check on " +
      time +
      (check.anyText
        ? " and remind you unless I see a text from them after yours."
        : " and remind you unless I can verify a reply to that text."),
    "ack",
  )
}

export function replyCheckCurrent(run: Run, out: Outgoing, now: number) {
  const checked = run.payload?.replyChecked as number | undefined
  const check = run.payload?.replyCheck as ReplyCheck | undefined
  return (
    !checked ||
    !!(
      check &&
      checked <= now &&
      now - checked < minute &&
      out.binding?.read &&
      selectChat(out.binding.people, check.person)
    )
  )
}

export async function checkForReply(ctx: Context, out: Outgoing): Promise<Outcome | undefined> {
  const { runtime, turn, run, fence, signal } = ctx,
    { store } = runtime
  const parsed = replyRequest(run.text)
  const active = run.payload?.replyCheck as ReplyCheck | undefined
  const change = run.payload?.replyChange as ReplyCheck | undefined
  if (!parsed && !active && !change) return
  if (
    turn.audience !== "owner" ||
    !turn.direct ||
    turn.actor !== runtime.settings.profile.principalRef ||
    turn.media.length ||
    turn.attachmentCount ||
    (isVoice(turn.source) && !turn.consent)
  ) {
    transient(ctx)
    return { text: "I need a private request to check for a reply.", failed: true }
  }
  const now = store.clock.now()
  if (active && now < active.due) return arm(ctx, active, false)
  privateReading(ctx)
  if (isVoice(turn.source)) {
    const live = runtime.inbox.current(fence)!
    live.payload = { ...live.payload, privateDelivery: true }
    runtime.inbox.save(live)
  }
  if (change) {
    if (!selectChat(out.binding?.people, change.person) || !out.binding?.read || change.due <= now)
      return gap("I couldn’t keep the same private chat and future check time. No reminder is running.")
    return arm(ctx, change, true)
  }
  if (active && now - active.due > hour)
    return gap("I missed the reply check. I didn’t assume the message was unanswered.")
  let due = active?.due
  if (!active) {
    try {
      due = replyTime(run.text, turn.at, runtime.settings.profile.timeZone).at
      if (due <= now) throw new Error()
    } catch {
      return gap("Give me a future check time within seven days. I haven’t set a reminder.")
    }
  }
  const target = active ?? store.get<Target>("reply-target", revisionOf(run))
  const binding = out.binding,
    to = target && selectChat(binding?.people, target.person)
  const unverified = () =>
    gap(
      active
        ? "I couldn’t verify whether that text got a reply. Check the original conversation."
        : "I couldn’t verify one recent, sent text to check. I haven’t set a reminder.",
    )
  if (
    !target ||
    ("until" in target && now >= target.until) ||
    !to ||
    !binding?.read ||
    (!active && parsed && named(parsed.who) && out.resolve(parsed.who) !== to)
  )
    return unverified()
  try {
    const rows = await bounded(5000, (s) => binding.read!(to, now, s), signal)
    const live = runtime.inbox.current(fence)
    requireThat(
      live &&
        !signal.aborted &&
        binding === out.binding &&
        selectChat(binding.people, target.person) === to &&
        (!parsed || active || !named(parsed.who) || out.resolve(parsed.who) === to) &&
        (!("until" in target) || store.clock.now() < target.until) &&
        rows.every((r) => r.at <= now && r.at >= now - historyLimit) &&
        new Set(rows.map((r) => r.id)).size === rows.length,
      "auth",
    )
    const sent = rows.filter((r) => r.mine).sort((a, b) => b.at - a.at)
    const original = target.mine ? pickedText(sent, target.mine) : sent[0]
    requireThat(
      original?.confirmed &&
        original.at <= turn.at &&
        (target.mine || !sent[1] || sent[1].at < original.at) &&
        !rows.some((r) => !r.mine && r.at === original.at),
      "partial",
    )
    const others = rows.filter((r) => !r.mine && r.at > original.at)
    const linked = others.find((r) => r.linked === original.id)
    const proof = key(
      revisionOf(run),
      target.person,
      original.version,
      now,
      rows.map((r) => r.version),
    )
    const satisfied = linked || ((active ?? parsed)?.anyText && others.length)
    if (!active) {
      if (satisfied)
        return {
          text: linked
            ? "There’s already a reply to that text. I didn’t set a reminder."
            : "They already texted after your message. I didn’t set a reminder.",
          private: true,
          evidence: [proof],
        }
      if (!due || due <= store.clock.now() || due >= original.at + historyLimit || !parsed)
        return unverified()
      await arm(
        ctx,
        {
          person: target.person,
          mine: { id: original.id, digest: original.digest, version: original.version },
          observed: original.at,
          due,
          subject: parsed.subject,
          anyText: parsed.anyText,
        },
        true,
      )
      return
    }
    if (satisfied) {
      store.tx(() => {
        live.state = "done"
        live.updated = store.clock.now()
        live.lease = live.due = undefined
        live.progress = linked ? "Verified a reply to the original message" : "Verified a later incoming text"
        live.remaining = ""
        live.proof = proof
        runtime.inbox.save(live)
        runtime.plane.stage(live)
      })
      await runtime.plane.flush(live.id)
      return
    }
    const label = mailLine(to.label, 80)
    const text =
      (runtime.settings.mode === "fixture" ? "Sample only · " : "") +
      (others.length
        ? label + " texted later. I couldn’t verify a reply to the specific message you asked about."
        : "I don’t see a text from " + label + " after your message. You asked me to remind you.")
    live.payload = {
      ...live.payload,
      replyChecked: now,
      chatView: { person: active.person, mine: active.mine, until: now + 5 * minute, answer: key(text) },
    }
    runtime.inbox.save(live)
    return { private: true, evidence: [proof], text }
  } catch {
    return unverified()
  }
}
