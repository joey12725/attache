import { type Style, writeMessage } from "../delivery/writing.ts"
import type { Agent } from "../providers/agent.ts"
import { clean } from "../delivery/render.ts"
import { previousAnswer } from "../core/previous.ts"
import { revisionOf } from "../core/inbox.ts"
import { matchesReceipt } from "../delivery/outbox.ts"
import type { ChatReader } from "../adapters/direct-chat.ts"
import { type Recipient, chatBinding as binding, messageArgs, textOperation } from "../adapters/messages.ts"
import type { Context } from "../core/runtime.ts"
import type { Outcome, Run } from "../core/types.ts"
import { bounded, key, minute, requireThat, sensitive } from "../core/util.ts"
import { type Effect, operationDigest } from "./authority.ts"
import { lateReceipts, waitForReceipt } from "./receipts.ts"
import { Errands, type ErrandPort } from "./errands.ts"

const direct =
  /^(?:please\s+)?(?:text|message|send (?:a )?(?:message|text)(?: to)?)\s+([^:\n"“”]{1,80}?)(?::\s*([\s\S]+)|\s+["“]([^"“”\n]+)["”][.!]?)$/i
const candidate = /^(?:please\s+)?(?:text|message|send (?:a )?(?:message|text) to)\s+/i
const draft = /^(?:please\s+)?draft (?:a )?(?:message|text)(?: to| for)?\s+([^:\n]{1,80}):\s*([\s\S]+)$/i
const compose =
  /^(?:(?:please|can you|could you|help me)\s+)*(?:draft|compose|write|word) (?:me )?(?:a )?(?:(?:short|quick|casual|polite|warm|friendly) )?(?:message|text|reply) (?:to|for) ([^:\n"“”]{1,80}?)(?:\s+(?=(?:saying|asking|telling|that|about|to |letting|thanking|inviting|apologizing|explaining|checking|confirming)\b)|:\s*)([\s\S]+)$/i
const revision =
  /^(?:(?:please|can you|could you)\s+)*(?:(?:make (?:it|that|the (?:draft|text|message))|rewrite (?:it|that|the (?:draft|text|message))|shorten (?:it|that)|reword (?:it|that))(?:\s+[\s\S]+)?|(?:a (?:little|bit) )?(?:shorter|warmer|friendlier|more casual|less formal|less wordy|more direct))[.!]?$/i
const confirm = /^(?:please )?send (?:it|that|that text|the message)(?: now)?[.!]?$/i
const name = (s: string) => s.trim().toLocaleLowerCase("en-US").replace(/\s+/g, " ")
type DraftPin = { recipient: string; binding: string; digest: string }
type Saved = DraftPin & { id: string; revision: number; at: number; body: string; remote: string }
const draftRef = (d: Saved) => key(d.id, d.revision, d.binding, d.digest)
export type Messaging = {
  people: Recipient[]
  read?: ChatReader
  port: ErrandPort
  sample?: (recipient: Recipient, signal: AbortSignal) => Promise<Style | undefined>
}
export class Outgoing {
  binding?: Messaging
  contactAction?: (person: string, at: number) => void
  constructor(binding?: Messaging) {
    this.binding = binding
  }
  private observed = (e: Effect) => {
    const { person } = e.scope.args
    if (
      e.state === "verified" &&
      e.scope.action === "direct-text" &&
      e.proof?.state === "accepted" &&
      typeof person === "string"
    )
      this.contactAction?.(person, e.proof.at)
  }
  async reconcile(runtime: Context["runtime"]) {
    if (this.binding)
      await lateReceipts(runtime, new Map([["direct-text", this.binding.port]]), this.observed)
  }
  resolve(label: string) {
    const rows =
      this.binding?.people.filter((p) => [p.label, ...p.aliases].some((x) => name(x) === name(label))) ?? []
    return rows.length === 1 && !rows[0].held ? rows[0] : undefined
  }
  // Resolve a pronoun or alias while admitting the owner's instruction.
  // A worker or queued turn may start much later, after newer drafts arrived.
  bind(runtime: Context["runtime"], run: Run) {
    const text = run.text.trim()
    const exact = direct.exec(text)
    if (!exact && !confirm.test(text) && !revision.test(text)) return
    const turn = runtime.inbox.source(run)
    if (
      !turn ||
      !turn.direct ||
      turn.audience !== "owner" ||
      turn.media.length ||
      turn.attachmentCount ||
      !["discord", "t3"].includes(turn.source) ||
      turn.text.trim() !== text ||
      runtime.inbox.focus(run.focus)?.session !== run.session
    )
      return
    if (exact) {
      const to = this.resolve(exact[1])
      if (to)
        runtime.store.add("message-binding", revisionOf(run), binding(to), { due: turn.at + 30 * minute })
      return
    }
    const item = runtime.store.get<Saved>("outgoing-draft", run.session)
    const prior = item && previousAnswer({ runtime, run, turn })
    if (
      !item ||
      !prior ||
      prior.id !== item.id ||
      prior.revision !== item.revision ||
      (turn.reply && turn.reply.message !== item.remote) ||
      item.at > turn.at ||
      !prior.proof
    )
      return
    runtime.store.add("message-binding", revisionOf(run), key(item, prior.proof), {
      due: item.at + 10 * minute,
    })
  }
  current(ctx: Context) {
    const { run, turn, runtime } = ctx,
      { store } = runtime
    const item = store.get<Saved>("outgoing-draft", run.session)
    const source = item && runtime.inbox.get(item.id)
    if (
      !item ||
      !source ||
      !source.proof ||
      source.state !== "done" ||
      source.revision !== item.revision ||
      source.focus !== run.focus ||
      source.session !== run.session ||
      store.get<string>("message-binding", revisionOf(run)) !== key(item, source.proof) ||
      item.at + 10 * minute <= store.clock.now() ||
      source.outcome?.text !== item.body ||
      item.digest !== key(item.body)
    )
      return
    const to = this.resolve(item.recipient)
    if (!to || binding(to) !== item.binding) return
    const requested = store.get<{ request: string; revision: number }>("draft-send", draftRef(item))
    if (requested && (requested.request !== run.id || requested.revision !== run.revision)) return
    if (turn.reply) {
      if (
        turn.reply.venue !== source.origin.venue ||
        turn.reply.thread !== source.origin.thread ||
        turn.reply.message !== item.remote ||
        (turn.reply.revision !== undefined && turn.reply.revision !== item.revision)
      )
        return
    }
    return item
  }
  handle = async (ctx: Context, agent: Agent): Promise<Outcome | undefined> => {
    const { run, turn, runtime, signal, fence } = ctx
    const { store } = runtime
    const text = run.text.trim(),
      now = store.clock.now()
    const exact = direct.exec(text),
      offer = draft.exec(text),
      reply = confirm.test(text)
    const request = !offer ? compose.exec(text) : null
    const edit = revision.test(text) ? this.current(ctx) : undefined
    if (!exact && !offer && !reply && !request && !edit && !candidate.test(text) && run.intent !== "errand")
      return
    if (
      !turn.direct ||
      turn.actor !== runtime.settings.profile.principalRef ||
      turn.audience !== "owner" ||
      !["discord", "t3"].includes(turn.source) ||
      turn.media.length ||
      turn.attachmentCount ||
      turn.text.trim() !== text ||
      sensitive(text) ||
      /\[removed\]|\[authorization removed\]|\[private key removed\]/i.test(text)
    )
      return {
        text: "I need the exact message and recipient in a private conversation. Nothing sent.",
        failed: true,
        private: true,
      }
    // A delayed receipt belongs to the original operation, even when a new
    // topic or another draft has since replaced the conversational reference.
    if (reply || exact || run.payload?.errand === "message") {
      const stored = store
        .rows<Effect>("effect", { group: run.id })
        .filter(
          (r) =>
            r.data.revision === run.revision &&
            r.data.scope.action === "direct-text" &&
            r.data.state !== "reserved",
        )
      if (stored.length || run.payload?.errand === "message") {
        const previous = stored[0]?.data
        if (
          !this.binding ||
          stored.length !== 1 ||
          !previous ||
          previous.id !== key(run.id, "main", operationDigest(previous.scope)) ||
          (run.payload?.effect !== undefined && run.payload.effect !== previous.id)
        )
          return {
            text: "I couldn’t match the original send receipt. I won’t send again.",
            failed: true,
            private: true,
          }
        const args = messageArgs.parse(previous.scope.args)
        const matches = this.binding.people.filter(
          (p) => !p.held && operationDigest(textOperation(p, args.text)) === operationDigest(previous.scope),
        )
        if (matches.length !== 1)
          return {
            text: "The recipient binding changed while I was checking. I won’t send again.",
            failed: true,
            private: true,
          }
        const verified = ["submitted", "ambiguous"].includes(previous.state)
          ? await runtime.authority.reconcile(previous, this.binding.port)
          : previous
        return this.result(ctx, verified, matches[0])
      }
    }
    if (offer || request || edit) {
      const label = offer?.[1] ?? request?.[1] ?? edit!.recipient
      const recipient = this.resolve(label),
        target = recipient && binding(recipient)
      const style =
        !offer && recipient && this.binding?.sample
          ? await bounded(1200, (s) => this.binding!.sample!(recipient, s), signal).catch(() => undefined)
          : undefined
      const offset = request ? text.lastIndexOf(label, text.length - request[2].length - 1) : -1
      const instruction =
        offset < 0 ? text : text.slice(0, offset) + "the recipient" + text.slice(offset + label.length)
      const answer: Outcome = offer
        ? { text: offer[2].trim(), private: true }
        : await writeMessage(agent, ctx, {
            instruction,
            register: recipient?.register,
            style,
            prior: edit?.body,
          })
      const current = runtime.inbox.current(fence)
      requireThat(current && !signal.aborted, "cancelled")
      if (!answer.failed && target && answer.text.length <= 1800 && clean(answer.text) === answer.text) {
        const pin: DraftPin = { recipient: label, binding: target, digest: key(answer.text) }
        current.payload = { ...current.payload, draftPin: pin }
        runtime.inbox.save(current)
      }
      return answer
    }
    const draftItem = reply ? this.current(ctx) : undefined
    if (reply && !draftItem)
      return {
        text: "I don’t have one current draft and recipient to send. Which message did you mean?",
        failed: true,
        private: true,
      }
    const visible = async () => {
      if (!draftItem) return false
      const original = runtime.inbox.get(draftItem.id)
      const [letter] = runtime.outbox.letters(String(original?.payload?.group))
      const observed = letter && (await runtime.outbox.inspect(letter.message))
      return (
        observed &&
        typeof observed !== "string" &&
        matchesReceipt(letter.message, observed) &&
        observed.remote === draftItem.remote &&
        this.current(ctx)?.id === draftItem.id
      )
    }
    if (draftItem && !(await visible()))
      return {
        text: "I can’t verify that the same draft is still visible. Nothing sent.",
        failed: true,
        private: true,
      }
    const label = exact?.[1] ?? draftItem?.recipient,
      body = (exact?.[2] ?? exact?.[3] ?? draftItem?.body)?.trim()
    if (
      !label ||
      !body ||
      body.length > 1800 ||
      /\b(?:your password|verification code|one.time code|api key|access token)\b/i.test(body)
    )
      return {
        text: "Give me the recipient and exact text in one private message. Nothing sent.",
        failed: true,
        private: true,
      }
    const to = this.resolve(label)
    if (
      !this.binding ||
      !to ||
      (exact && store.get<string>("message-binding", revisionOf(run)) !== binding(to))
    )
      return {
        text: "I can’t verify one enabled chat for that name. Nothing sent.",
        failed: true,
        private: true,
      }
    const op = textOperation(to, body),
      effectID = key(run.id, "main", operationDigest(op))
    if (now - turn.at > 30 * minute || turn.at > now + minute || signal.aborted)
      return { text: "That send request is out of date. Nothing sent.", failed: true }
    const port = this.binding.port
    const scoped: ErrandPort = {
      prepare: (op, s) => port.prepare(op, s),
      reconcile: (id, op, s) => port.reconcile(id, op, s),
      commit: (id, op, g, s, eligible) => {
        const current = () => {
          const recipient = this.resolve(label)
          if (
            !recipient ||
            key(textOperation(recipient, body)) !== key(op) ||
            eligible?.() === false ||
            this.binding?.port !== port
          )
            return false
          if (!draftItem) return store.get<string>("message-binding", revisionOf(run)) === binding(recipient)
          return (
            this.current(ctx)?.id === draftItem.id &&
            store.get<{ effect: string }>("draft-send", draftRef(draftItem))?.effect === id
          )
        }
        requireThat(current(), "expired")
        return port.commit(
          id,
          op,
          g,
          s,
          current,
          draftItem
            ? async () => {
                requireThat(current() && (await visible()) && current(), "expired")
              }
            : undefined,
        )
      },
    }
    const errand = new Errands(runtime.authority)
    const grant = runtime.authority.issue(run, op, "explicit", run.current, turn.at + 30 * minute)
    if (draftItem) {
      const ref = draftRef(draftItem)
      const acquired = store.add(
        "draft-send",
        ref,
        { request: run.id, revision: run.revision, effect: effectID },
        { due: draftItem.at + 30 * minute },
      )
      requireThat(
        acquired || store.get<{ effect: string }>("draft-send", ref)?.effect === effectID,
        "conflict",
      )
    }
    try {
      const plan = errand.plan(run, op)
      const result = await errand.advance(plan, fence, scoped, grant, 0, signal)
      const verified = store.get<Effect>("effect", effectID)
      if (!verified)
        return {
          text: result.reason ?? "I couldn’t verify that chat. Nothing sent.",
          failed: true,
          private: true,
        }
      return this.result(ctx, verified, to)
    } finally {
      if (
        draftItem &&
        !store.get("effect", effectID) &&
        store.get<{ effect: string }>("draft-send", draftRef(draftItem))?.effect === effectID
      )
        store.remove("draft-send", draftRef(draftItem))
    }
  }
  private async result(ctx: Context, verified: Effect, to: Recipient): Promise<Outcome | undefined> {
    const { runtime, run, signal, fence } = ctx,
      { store } = runtime
    requireThat(runtime.inbox.current(fence) && !signal.aborted, "cancelled")
    if (verified.state === "verified" && verified.proof?.state === "accepted") {
      this.observed(verified)
      const item = store.get<Saved>("outgoing-draft", run.session)
      if (item && store.get<{ effect: string }>("draft-send", draftRef(item))?.effect === verified.id)
        store.remove("outgoing-draft", run.session)
      return {
        text: (runtime.settings.mode === "fixture" ? "Simulated send to " : "Sent to ") + to.label + ".",
        private: true,
        evidence: [verified.proof.ref],
      }
    }
    if (verified.state === "failed")
      return { text: "I couldn’t confirm a successful send. I won’t repeat it.", failed: true, private: true }
    if (run.deadline !== undefined && store.clock.now() >= run.deadline)
      return {
        text: "The chat still hasn’t confirmed this message. Check its history before sending again.",
        failed: true,
        private: true,
      }
    await waitForReceipt(ctx, {
      effect: verified.id,
      action: "message",
      progress: "Submission unconfirmed",
      next: "Read back the original message without repeating it",
      notice: "I’m checking the original send. I won’t send it twice.",
    })
  }
  delivered(run: Run, ctx: Context["runtime"]) {
    const pin = run.payload?.draftPin as DraftPin | undefined
    if (
      !pin ||
      !run.proof ||
      run.state !== "done" ||
      run.origin.audience !== "owner" ||
      !run.outcome ||
      pin.digest !== key(run.outcome.text)
    )
      return
    const recipient = this.resolve(pin.recipient)
    if (!recipient || binding(recipient) !== pin.binding) return
    const letters = ctx.outbox.letters(String(run.payload!.group))
    if (
      letters.length !== 1 ||
      letters[0].state !== "delivered" ||
      !letters[0].receipt ||
      letters[0].message.text !== run.outcome.text
    )
      return
    const item: Saved = {
      ...pin,
      id: run.id,
      revision: run.revision,
      at: run.updated,
      body: run.outcome.text,
      remote: letters[0].receipt.remote,
    }
    ctx.store.put("outgoing-draft", run.session, item, { due: item.at + 10 * minute })
  }
}
