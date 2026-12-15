import { z } from "zod"
import { dateAt, day, hour, key, minute, nextLocal, requireThat, safeURL, sensitive } from "../core/util.ts"
import type { Context, Runtime } from "../core/runtime.ts"
import type { Outcome } from "../core/types.ts"
import { parseWake } from "../ops/wakes.ts"
import { cleanURL } from "../delivery/render.ts"
import { isCalendarReply } from "../work/openings.ts"
import { Attention, type Card, type Decision } from "./attention.ts"

const plain = (size: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(size)
    .refine((x) => !sensitive(x) && !/(?:[\p{Cc}\p{Cf}]|<[@#]|@everyone|@here|https?:\/\/|www\.)/iu.test(x))
const name = plain(120)
const time = z.int().positive()
const flag = z.boolean().optional()
const proposal = z
  .object({
    event: name,
    subject: name,
    question: plain(240),
    reason: plain(240),
    recommendation: plain(240),
    link: z
      .string()
      .max(512)
      .refine((x) => safeURL(x) && cleanURL(x) === x && !/[\s<>]/.test(x))
      .optional(),
    ready: z.literal(true),
    needsOwner: z.literal(true),
    searched: z.literal(true),
    evidence: z.array(name).min(1).max(8),
    waiting: flag,
    blocked: flag,
    irreversible: flag,
    value: z.number().nonnegative().optional(),
    deadline: time.optional(),
    harmBeforeGoodnight: flag,
    expires: time,
  })
  .strict()
const withdrawal = z.object({ event: name }).strict()
const disposition = z.enum(["yes", "pass", "ignore", "kill", "resolved", "later"])
type Choice = z.infer<typeof disposition>
type Occasion = "urgent" | "goodnight" | "requested"
type Ticket = {
  id: string
  card: string
  text: string
  occasion: Occasion
  date: string
  at: number
  until: number
  attempts: number
}
type Answer = { choice: Choice; at: number; after?: number; ownerEvent: string; dispatch: string }
type Result = { delivered?: string; quiet?: boolean; pending?: boolean; failed?: boolean }
const closes = (card: Card) => Math.min(card.decision.deadline ?? Infinity, card.decision.expires)

// A source can supply a decision and retract its own evidence. Even a verified
// "yes" here is an owner preference only. It does not mint an effect grant.
// An optional source of a single, private, verified opening. The shared
// attention queue owns limits, transport, replies and receipt reconciliation.
export interface NightSource {
  refresh(): Promise<void>
  reserve(attention: Attention): Decision | undefined
  check(id: string): Promise<boolean>
  current(id: string): boolean
  finish(id: string, dispatch: string, delivery: "verified" | "uncertain" | "absent"): void
}
export class DecisionDesk {
  openings?: NightSource
  attention: Attention
  runtime: Runtime
  goodnight: string
  constructor(runtime: Runtime, attention: Attention, goodnight = "22:00") {
    this.attention = attention
    this.runtime = runtime
    this.goodnight = goodnight
  }
  get store() {
    return this.runtime.store
  }
  get now() {
    return this.store.clock.now()
  }
  get date() {
    return dateAt(this.now, this.attention.zone)
  }
  offer(source: string, body: unknown) {
    const { event, evidence, ...d } = proposal.parse(body)
    const id = key("attention", source, event),
      digest = key(evidence, d)
    return this.store.tx(() => {
      const prior = this.store.get<{ digest: string; accepted: boolean }>("decision-source", id)
      if (prior) {
        requireThat(prior.digest === digest, "conflict")
        return { accepted: prior.accepted }
      }
      const now = this.now
      requireThat(
        d.expires > now && d.expires <= now + 90 * day && (!d.deadline || d.deadline > now),
        "expired",
      )
      // No interrupt solely because a source asserted urgency. There must
      // also be a named consequence and a window ending before goodnight.
      const urgent =
        d.harmBeforeGoodnight &&
        d.deadline !== undefined &&
        d.deadline <= nextLocal(now, this.attention.zone, this.goodnight) &&
        !!(d.waiting || d.irreversible || d.blocked || (d.value ?? 0) >= 50)
      const accepted = this.attention.offer({
        ...d,
        id,
        harmBeforeGoodnight: !!urgent,
        answer: "Reply yes, pass or later.",
      })
      this.store.add(
        "decision-source",
        id,
        { source, evidence, digest, accepted },
        { due: d.expires + 14 * day },
      )
      if (accepted) this.store.put("decision-expiry", id, true, { due: d.expires + 14 * day })
      return { accepted }
    })
  }
  withdraw(source: string, body: unknown) {
    const { event } = withdrawal.parse(body),
      id = key("attention", source, event)
    return this.store.tx(() => {
      const c = this.store.get<Card>("card", id)
      if (c && ["queued", "pending", "asked", "later"].includes(c.state))
        this.store.put("card", id, { ...c, state: "expired" }, { status: "expired" })
      return { withdrawn: true }
    })
  }
  private reserve(occasion: Occasion, allowOpening = false) {
    const { store, attention, date, now } = this
    return store.tx(() => {
      const d =
        attention.candidates(occasion)[0] ??
        (allowOpening && occasion === "goodnight" && attention.available(occasion)
          ? this.openings?.reserve(attention)
          : undefined)
      if (!d) return
      const c = store.get<Card>("card", d.id)!
      const id = key("ask", d.id, date, now, c.dispatch)
      const text = [d.question, d.recommendation, d.reason, d.link, d.answer]
        .filter(Boolean)
        .join(" ")
        .replace(/\s+/g, " ")
      const ticket: Ticket = {
        id,
        card: d.id,
        text,
        occasion,
        date,
        at: now,
        attempts: 0,
        until: Math.min(closes(c), now + (occasion === "goodnight" ? 90 * minute : hour)),
      }
      store.put("card", d.id, { ...c, state: "pending", dispatch: id }, { status: "pending", due: d.expires })
      store.put("attention-hold", id, ticket, { status: occasion, group: date, due: now })
      if (occasion === "goodnight") store.put("goodnight-slot", date, id, { due: now + 2 * day })
      return ticket
    })
  }
  private eligible(t: Ticket) {
    const c = this.store.get<Card>("card", t.card)
    return !!(
      c?.dispatch === t.id &&
      c.state === "pending" &&
      t.date === this.date &&
      this.now < t.until &&
      !this.attention.muted(c.decision.subject) &&
      this.runtime.open &&
      (!c.decision.opening || this.openings?.current(t.card))
    )
  }
  private async send(t: Ticket): Promise<Result> {
    const { store, runtime } = this,
      { outbox, settings } = runtime
    const origin = {
      installation: settings.installation,
      principal: settings.profile.principalRef,
      surface: "discord" as const,
      venue: settings.privateVenue,
      audience: "owner" as const,
      message: t.id,
    }
    const group = outbox.stage({
      ref: t.id,
      revision: 1,
      origin,
      text: t.text,
      kind: "report",
      edition: "attention",
    })
    const card = store.get<Card>("card", t.card)
    const opening = card?.decision.opening
    // A failed availability check invalidates only a new send. An existing
    // delivery still has to be reconciled, even after the window closes.
    const verified =
      !opening ||
      (card?.state === "pending" &&
        card.dispatch === t.id &&
        t.until > this.now &&
        !this.attention.muted(card.decision.subject) &&
        !!(await this.openings?.check(t.card).catch(() => false)))
    const state = await outbox.flush(group, () => verified && this.eligible(t))
    return store.tx(() => {
      const receipt = store.get<{ proof: string }>("attention-receipt", t.id)
      if (receipt) return { delivered: receipt.proof }
      if (!store.get("attention-hold", t.id)) return this.finished(t.id)
      const now = this.now,
        c = store.get<Card>("card", t.card)!
      const retire = () => store.put("ask-expiry", t.id, { group }, { due: now + 14 * day })
      if (state === "delivered") {
        const proof = key(
          t.id,
          outbox.letters(group).map((x) => x.receipt),
        )
        if (opening) this.openings?.finish(t.card, t.id, "verified")
        store.put(
          "attention-receipt",
          t.id,
          { card: t.card, occasion: t.occasion, at: now, proof },
          { group: t.date },
        )
        if (c.dispatch === t.id && c.state === "pending")
          store.put(
            "card",
            t.card,
            { ...c, state: "asked", posted: now },
            { status: "asked", due: closes(c) },
          )
        store.remove("attention-hold", t.id)
        retire()
        return { delivered: proof }
      }
      if (["stale", "failed"].includes(state) || !verified || !this.eligible(t)) {
        if (opening) this.openings?.finish(t.card, t.id, state === "unknown" ? "uncertain" : "absent")
        if (c.state === "pending" && c.dispatch === t.id)
          store.put("card", t.card, { ...c, state: "expired" }, { status: "expired" })
        store.remove("attention-hold", t.id)
        retire()
        // A verified withdrawal or mute before sending is an intentional stop.
        // Unknown delivery may have reached the owner. Keep its budget slot.
        const stopped =
          state === "stale" && (opening || c.state === "expired" || this.attention.muted(c.decision.subject))
        if (state === "unknown")
          store.put(
            "attention-uncertain",
            t.id,
            { occasion: t.occasion },
            { group: t.date, due: now + 2 * day },
          )
        if (!stopped) store.metric(t.id, "decision-delivery-unverified", { state })
        const result = stopped ? { quiet: true } : { failed: true }
        store.put("ask-ended", t.id, result, { due: now + 2 * day })
        return result
      }
      const due = now + Math.min(5 * minute, 5000 * 2 ** Math.min(6, t.attempts))
      store.put(
        "attention-hold",
        t.id,
        { ...t, attempts: t.attempts + 1 },
        { status: t.occasion, group: t.date, due },
      )
      return { pending: true }
    })
  }
  private finished(id: string): Result {
    return this.store.get<Result>("ask-ended", id) ?? { failed: true }
  }
  async night(): Promise<Result> {
    const slot = this.store.get<string>("goodnight-slot", this.date)
    if (slot) {
      const receipt = this.store.get<{ proof: string }>("attention-receipt", slot)
      if (receipt) return { delivered: receipt.proof }
      const t = this.store.get<Ticket>("attention-hold", slot)
      return t ? this.send(t) : this.finished(slot)
    }
    let t = this.reserve("goodnight")
    if (!t && this.openings && this.attention.available("goodnight")) {
      await this.openings.refresh()
      if (this.store.get("goodnight-slot", this.date)) return this.night()
      t = this.reserve("goodnight", true)
    }
    return t ? this.send(t) : { quiet: true }
  }
  private retire() {
    const { store, now } = this
    store.tx(() => {
      for (const { id } of store.rows("decision-expiry", { due: now, limit: 100 })) {
        if (store.get<Card>("card", id)?.state === "pending") continue
        store.remove("card", id)
        store.remove("decision-expiry", id)
      }
      for (const { id, data } of store.rows<{ group: string }>("ask-expiry", { due: now, limit: 100 })) {
        for (const letter of this.runtime.outbox.letters(data.group)) {
          if (letter.message.ref !== id || letter.message.edition !== "attention") continue
          this.runtime.outbox.save({
            ...letter,
            trimmed: true,
            message: { ...letter.message, text: "", media: [] },
          })
        }
        store.remove("ask-expiry", id)
      }
    })
  }
  async poll() {
    this.retire()
    for (const row of this.store.rows<Ticket>("attention-hold", { due: this.now })) await this.send(row.data)
    for (const kind of ["requested", "urgent"] as const) {
      const t = this.reserve(kind)
      if (t) await this.send(t)
    }
  }
  private choose(id: string, dispatch: string, choice: Choice, ownerEvent: string, after?: number): Outcome {
    const { store, now } = this
    return store.tx(() => {
      const c = store.get<Card>("card", id)
      const old = store.get<Answer>("decision-answer", id)
      if (
        !c ||
        c.dispatch !== dispatch ||
        now >= closes(c) ||
        !["asked", "later", "resolved", "ignored"].includes(c.state) ||
        (c.state !== "asked" && old?.dispatch !== dispatch)
      )
        return { text: "That decision has closed or changed. I left it alone.", failed: true }
      if (after && after >= closes(c))
        return { text: "That’s after the decision closes. I haven’t set a reminder.", failed: true }
      if (c.state !== "asked")
        store.put("card", id, { ...c, state: "asked" }, { status: "asked", due: closes(c) })
      this.attention.respond(id, choice === "pass" || choice === "yes" ? "resolved" : choice, after)
      const answer: Answer = { choice, at: now, after, ownerEvent, dispatch }
      store.put("decision-answer", id, answer, { group: dispatch, status: choice, due: closes(c) + 14 * day })
      const result = {
        yes: "I recorded your yes. No action was taken.",
        pass: "I’ll pass on this one.",
        ignore: "I won’t ask again.",
        kill: "I closed that proposal.",
        resolved: "Marked as resolved.",
        later: after
          ? "I’ll bring this back " +
            new Intl.DateTimeFormat("en-US", {
              timeZone: this.attention.zone,
              weekday: "long",
              hour: "numeric",
              minute: "2-digit",
            }).format(after) +
            "."
          : "Set aside. I won’t remind you unless you ask.",
      }
      return { text: result[choice], evidence: [dispatch] }
    })
  }
  handle(ctx: Context): Outcome | undefined {
    const { turn } = ctx,
      r = turn.reply
    if (!r || turn.source !== "discord") return
    const match = this.store.get<{ run: string; edition?: string }>(
      "sent-detail",
      key(turn.actor, turn.source, r.venue, r.thread, r.message),
    )
    if (match?.edition !== "attention") return
    const receipt = this.store.get<{ card: string }>("attention-receipt", match.run)
    if (
      !receipt ||
      turn.venue !== this.runtime.settings.privateVenue ||
      turn.thread ||
      turn.venue !== r.venue ||
      r.thread ||
      turn.audience !== "owner" ||
      !turn.direct ||
      turn.actor !== this.runtime.settings.profile.principalRef
    )
      return { text: "I can only record a reply on the current private decision.", failed: true }
    const value = turn.text
      .trim()
      .toLowerCase()
      .replace(/[.!]$/, "")
      .replace(/^actually[,\s]+/, "")
    const card = this.store.get<Card>("card", receipt.card)
    if (
      card?.decision.opening &&
      card.state === "asked" &&
      card.dispatch === match.run &&
      this.now < closes(card)
    ) {
      if (isCalendarReply(turn.text)) return
      if (value === "yes")
        return { text: "Reply “put it on my calendar” to save that time. I’ve left your calendar alone." }
    }
    const later = value.match(/^(?:later[,\s]+(?:remind me )?|remind me )(.+)$/)
    let after: number | undefined
    if (later) {
      const wake = parseWake(
        "remind me " + later[1] + " to review this decision",
        this.now,
        this.attention.zone,
      )
      if (!wake || wake.kind !== "reminder")
        return { text: "What time should I bring this back?", failed: true }
      after = wake.at
    }
    const action = disposition.safeParse(
      after ? "later" : value === "no" ? "pass" : value === "kill it" ? "kill" : value,
    )
    if (!action.success)
      return {
        text: "I can record yes, pass, later, ignore, kill it or resolved. Send any action as a separate request.",
        failed: true,
      }
    return this.choose(receipt.card, match.run, action.data, ctx.run.current, after)
  }
}
