import { z } from "zod"
import type { Context, Runtime } from "../core/runtime.ts"
import type { Message, Outcome } from "../core/types.ts"
import { bounded, day, failure, key, minute, requireThat, sensitive } from "../core/util.ts"
import { revisionOf } from "../core/inbox.ts"
import { activity, type Agreement, type Peers, type Slot } from "./peer.ts"
import { openingRequest, openTimes } from "./openings.ts"
import type { CalendarBinding } from "./plans.ts"

const norm = (name: string) => name.normalize("NFC").toLowerCase().trim().replace(/\s+/g, " ")
export const contacts = z
  .array(
    z
      .object({
        id: z.string().regex(/^[\w-]{1,100}$/),
        name: z
          .string()
          .regex(/^[\p{L}][\p{L} ’'.-]{0,59}$/u)
          .refine((s) => !sensitive(s)),
        activities: z.array(activity).nonempty(),
        held: z.boolean().default(true),
      })
      .strict(),
  )
  .max(100)
  .refine(
    (v) =>
      new Set(v.map((x) => x.id)).size === v.length && new Set(v.map((x) => norm(x.name))).size === v.length,
  )
export type Coordination = { peers: Peers; people: z.output<typeof contacts>; admit?: () => void }
type Template = {
  correlation: string
  round: number
  request: string
  revision: number
  slot: Slot
  expires: number
}
type Approval = Template & { decision: string; version: number; event: string }
const ask =
  /^(?:please )?(?:(?:can|could|would) you )?(?:ask|have) (.{1,60}?)['’]s (?:assistant|agent) (?:to )?(?:find (?:a )?(?:time|slot) for|coordinate|arrange|plan|set up) (.{1,150})$/i
const alternative =
  /^(?:please )?coordinate (pickleball|coffee|lunch|dinner|tennis|a walk|a call) with (.{1,60}?)['’]s (?:assistant|agent) (.{1,100})$/i
const relevant =
  /^(?:please )?(?:(?:can|could|would) you )?(?:ask|have|coordinate|plan|arrange|schedule|set up)\b.{0,120}['’]s (?:assistant|agent)\b/i
const close =
  /^(?:please )?(?:withdraw|cancel|stop) (?:the )?(.{1,40}?) (?:offer|request) (?:to|with) (.{1,60}?)['’]s (?:assistant|agent)[.!]?$/i
const status =
  /^(?:(?:what['’]s|what is) (?:the )?status of|check on|any (?:update|news) (?:on|about)) (?:the )?(.{1,40}?) (?:offer |request )?(?:to|with) (.{1,60}?)['’]s (?:assistant|agent)[.!?]?$/i
const answer = /^(confirm|withdraw|decline)(?: it| that time| that slot)?[.!]?$/i
const reject = (text: string): Outcome => ({ text, failed: true, private: true })
const formatSlot = (w: Slot, zone: string) => {
  const clock = new Intl.DateTimeFormat("en-US", {
    hour: "numeric",
    minute: "2-digit",
    timeZone: zone,
    timeZoneName: "short",
  })
  return (
    new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      weekday: "long",
      month: "short",
      day: "numeric",
    }).format(w.start) +
    " at " +
    clock.format(w.start) +
    " for " +
    (w.end - w.start) / minute +
    " minutes"
  )
}
function confirmed(a: Agreement): Outcome {
  return {
    text:
      "Confirmed " +
      a.scope.activity +
      " for " +
      formatSlot(a.chosen!, a.scope.zone) +
      " with the other assistant. I didn’t book anything or message anyone.",
    evidence: [a.proof!],
  }
}
const changed = (a: Agreement): Outcome =>
  a.state === "proposed"
    ? {
        text: "That time stopped working. There’s a new set of options for the other assistant. I’ll check any new match with you.",
      }
    : reject("There’s no longer a verified match. Nothing was confirmed.")
const context = (a: Agreement) => a.id + "." + a.round
const edition = (a: Agreement) => "peer." + context(a)

// Each peer fetches only the proposals addressed to it. Private messages and
// calendars remain here. Every final approval refers to one delivered slot.
export class Negotiations {
  runtime: Runtime
  wire?: Coordination
  calendar?: CalendarBinding
  constructor(runtime: Runtime, wire?: Coordination, calendar?: CalendarBinding) {
    this.runtime = runtime
    this.wire = wire
    this.calendar = calendar
    if (wire)
      wire.peers.authorized = (a) => {
        const link = a.invitation
        if (!link) return false
        const person = wire.people.find((p) => p.id === a.scope.peer)
        const r = runtime.inbox.get(link.request)
        return !!(
          person &&
          !person.held &&
          key(person) === link.binding &&
          r &&
          r.revision === link.revision &&
          r.origin.audience === "owner" &&
          r.origin.surface === "discord" &&
          r.origin.venue === runtime.settings.privateVenue &&
          r.state !== "failed" &&
          r.state !== "cancelled"
        )
      }
  }
  private resolve(name: string, job: string) {
    return this.wire?.people.find(
      (p) => !p.held && norm(p.name) === norm(name) && p.activities.some((s) => s === norm(job)),
    )
  }
  private templates(id: string) {
    return this.runtime.store.get<Template>("peer-question", id)
  }
  private matching(t: Template) {
    if (!this.wire) return
    const a = this.wire.peers.get(t.correlation)
    if (
      a.state === "awaiting-owner" &&
      a.round === t.round &&
      a.chosen &&
      key(a.chosen) === key(t.slot) &&
      a.invitation?.request === t.request &&
      a.invitation.revision === t.revision &&
      this.runtime.store.clock.now() < t.expires
    )
      return a
  }
  eligible(m: Message) {
    if (!m.edition?.startsWith("peer.")) return true
    const t = this.templates(m.edition)
    if (!t || !this.wire) return false
    return !!this.matching(t) && m.ref === t.request && m.revision === t.revision
  }
  async handle(ctx: Context): Promise<Outcome | undefined> {
    const { turn, run, runtime, signal } = ctx,
      { store } = runtime
    const text = run.text.trim()
    const request = ask.exec(text),
      other = alternative.exec(text),
      stop = close.exec(text),
      query = status.exec(text),
      decision = answer.exec(text)
    const ref =
      turn.reply && key(turn.actor, turn.source, turn.reply.venue, turn.reply.thread, turn.reply.message)
    const sent =
      ref && store.get<{ run: string; revision: number; edition?: string; kind: string }>("sent-detail", ref)
    const target =
      sent && sent.kind === "notice" && sent.edition?.startsWith("peer.") ? sent.edition : undefined
    if (!request && !other && !stop && !query && !(decision && target) && !relevant.test(text)) return
    if (
      turn.source !== "discord" ||
      turn.venue !== runtime.settings.privateVenue ||
      turn.audience !== "owner" ||
      turn.actor !== runtime.settings.profile.principalRef ||
      !turn.direct ||
      turn.media.length ||
      run.media.length
    )
      return reject("Use our private Discord DM for a request to another assistant.")
    if (!this.wire || !this.calendar) return reject("I don’t have a verified assistant connection for that.")
    this.wire.admit?.()
    const peers = this.wire.peers
    const now = store.clock.now()
    if (now - turn.at > 5 * minute || turn.at > now + minute)
      return reject("That request is too old to share a time.")
    if (decision && target && sent && turn.reply) {
      const t = this.templates(target)
      if (
        !t ||
        sent.run !== t.request ||
        sent.revision !== t.revision ||
        turn.reply.venue !== turn.venue ||
        turn.reply.thread !== turn.thread ||
        (turn.reply.revision !== undefined && turn.reply.revision !== t.revision)
      )
        return reject("That reply doesn’t match an active time.")
      const a = peers.get(t.correlation)
      if (a.state === "confirmed" && a.confirmedBy === revisionOf(run)) return confirmed(a)
      if (!this.matching(t)) return reject("That time is no longer awaiting your answer.")
      if (norm(decision[1]) !== "confirm") return this.withdraw(a)
      const permission: Approval = {
        ...t,
        event: revisionOf(run),
        decision: run.id,
        version: run.revision,
        expires: Math.min(t.expires, now + 5 * minute),
      }
      const previous = store.get<Approval>("peer-approval", target)
      if (previous && previous.event !== permission.event && this.valid(previous))
        return { text: "I already have your approval for that time. I’m waiting on fresh availability." }
      store.put("peer-approval", target, permission, { status: "checking", due: now + minute })
      const result = await this.attempt(target, permission)
      if (result) {
        this.resolveApproval(target, permission)
        return result
      }
      store.put("peer-approval", target, permission, { status: "pending", due: now + 5000 })
      return {
        text: "I saved your approval for up to five minutes while I recheck both calendars. Nothing is confirmed yet.",
      }
    }
    if (query) {
      const person = this.resolve(query[2], query[1])
      const last =
        person &&
        store
          .rows<Agreement>("agreement", { group: person.id, newest: true })
          .find((r) => r.data.invitation && r.data.scope.activity === norm(query[1]))
      if (!last) return reject("I couldn’t find a matching request.")
      const a = peers.get(last.id)
      if (a.state === "confirmed") return confirmed(a)
      if (a.state === "awaiting-owner" && a.chosen)
        return {
          text:
            "They picked " +
            formatSlot(a.chosen, a.scope.zone) +
            (store.get("peer-approval", edition(a))
              ? ". I’m waiting for fresh availability."
              : ". Reply to the original proposal to confirm or withdraw."),
        }
      if (a.state === "proposed")
        return {
          text:
            "Your " +
            a.scope.activity +
            " request is open. I’m waiting for " +
            person.name +
            "’s assistant to choose a time.",
        }
      return { text: "That request closed without a confirmed match." }
    }
    if (stop) {
      const person = this.resolve(stop[2], stop[1])
      if (!person) return reject("I couldn’t match that open request.")
      const current = store
        .rows<Agreement>("agreement", { group: person.id })
        .filter((r) => r.data.invitation && r.data.scope.activity === norm(stop[1]))
        .map((r) => peers.get(r.id))
        .filter((a) => a.state === "proposed" || a.state === "awaiting-owner")
      if (current.length !== 1) return reject("I couldn’t identify one open request to withdraw.")
      return this.withdraw(current[0])
    }
    if (!request && !other)
      return reject(
        "Name the other assistant, the activity and a day. I’ll check times without making a booking.",
      )
    const name = other ? other[2] : request![1],
      description = other ? other[1] + " " + other[3] : request![2]
    const zone = runtime.settings.profile.timeZone,
      plan = openingRequest("plan " + description, turn.at, zone)
    if (!plan || plan.length > 240 || plan.windows.length !== 1)
      return reject("I need one day and a duration of up to four hours before I can share openings.")
    const person = this.resolve(name, plan.title)
    if (!person)
      return reject(
        "I couldn’t verify an assistant authorized for that activity. I haven’t shared any times.",
      )
    const existing = store
      .rows<Agreement>("agreement", { group: person.id })
      .filter((r) => r.data.invitation && r.data.scope.activity === norm(plan.title))
      .map((r) => peers.get(r.id))
      .find((a) => a.state === "proposed" || a.state === "awaiting-owner")
    if (existing)
      return {
        text:
          "There’s already an open " +
          existing.scope.activity +
          " request with " +
          person.name +
          "’s assistant. I kept that one.",
      }
    const { start: from, end: through } = plan.windows[0]
    const cal = await bounded(5000, (s) => this.calendar!.read(from, through, s), signal)
    const checked = store.clock.now()
    if (!cal.complete || cal.checked > checked || checked - cal.checked >= minute)
      return reject("I couldn’t verify all your calendars, so I held the request.")
    const choices = openTimes(plan.windows, cal.events, plan.length, checked).slice(0, peers.limits.slots)
    if (!choices.length)
      return reject("I couldn’t find a free opening in that window. I didn’t share any times.")
    this.wire.admit?.()
    requireThat(runtime.inbox.current(ctx.fence)?.state === "running" && !signal.aborted, "cancelled")
    const a = store.tx(() => {
      const pending = store
        .rows<Agreement>("agreement", { group: person.id })
        .find(
          (r) =>
            r.data.invitation &&
            r.data.scope.activity === norm(plan.title) &&
            (r.status === "proposed" || r.status === "awaiting-owner"),
        )
      requireThat(!pending, "conflict")
      return peers.invite(
        {
          peer: person.id,
          activity: norm(plan.title),
          zone,
          duration: plan.length,
          from,
          through,
          expires: Math.min(through, checked + day),
          fields: ["activity", "duration", "zone", "slots"],
        },
        revisionOf(run),
        { request: run.id, revision: run.revision, binding: key(person) },
        choices,
      )
    })
    return {
      text:
        "I offered " +
        person.name +
        "’s assistant " +
        choices.length +
        " opening" +
        (choices.length === 1 ? "" : "s") +
        " for " +
        a.scope.activity +
        ". I’ll bring you the match before confirming.",
      evidence: [a.id],
    }
  }
  private resolveApproval(id: string, p: Approval) {
    const { store } = this.runtime
    if (store.get<Approval>("peer-approval", id)?.event !== p.event) return
    store.remove("peer-approval", id)
    const a = this.wire!.peers.get(p.correlation)
    if (a.state !== "proposed" && a.state !== "awaiting-owner") store.put("peer-closed", a.id, true)
  }
  async poll() {
    if (!this.wire) return
    const { store } = this.runtime,
      peers = this.wire.peers,
      now = store.clock.now()
    this.wire.admit?.()
    // Start by reconciling owner approvals left in flight across a restart.
    for (const row of store.rows<Approval>("peer-approval", { due: now })) {
      const p = row.data
      const owner = this.runtime.inbox.get(p.decision)
      if (!owner || owner.revision !== p.version || ["failed", "cancelled"].includes(owner.state)) {
        this.resolveApproval(row.id, p)
        continue
      }
      if (owner.state !== "done" || !owner.proof) continue
      const result = await this.attempt(row.id, p)
      if (store.get<Approval>("peer-approval", row.id)?.event !== p.event) continue
      if (!result) {
        store.put("peer-approval", row.id, p, { status: "pending", due: Math.min(p.expires, now + 10_000) })
        continue
      }
      const group = store.tx(() => {
        const group = this.runtime.outbox.stage({
          ref: owner.id,
          revision: owner.revision,
          origin: owner.origin,
          kind: "notice",
          edition: "peer-result." + p.event,
          text: result.text,
        })
        this.resolveApproval(row.id, p)
        return group
      })
      await this.runtime.outbox.flush(group, (m) => this.runtime.eligible(m))
    }
    for (const row of store.rows<Agreement>("agreement", { status: "awaiting-owner" })) {
      if (!row.data.invitation) continue
      const a = peers.get(row.id),
        link = a.invitation!
      if (a.state !== "awaiting-owner" || !a.chosen || a.chosen.start <= now) continue
      const source = this.runtime.inbox.get(link.request),
        id = edition(a)
      if (!source?.proof || source.state !== "done" || this.templates(id)) continue
      const person = this.wire.people.find((x) => x.id === a.scope.peer)!
      const group = store.tx(() => {
        const t: Template = {
          correlation: a.id,
          round: a.round,
          slot: a.chosen!,
          request: source.id,
          revision: source.revision,
          expires: Math.min(a.scope.expires, a.chosen!.start),
        }
        store.put("peer-question", id, t, { due: t.expires })
        return this.runtime.outbox.stage({
          ref: source.id,
          revision: source.revision,
          origin: source.origin,
          kind: "notice",
          edition: id,
          text:
            person.name +
            "’s assistant picked " +
            formatSlot(a.chosen!, a.scope.zone) +
            " for " +
            a.scope.activity +
            ". Reply to this message with “confirm” or “withdraw”. I’ll check both calendars again before confirming.",
        })
      })
      await this.runtime.outbox.flush(group, (m) => this.runtime.eligible(m))
    }
    for (const row of store.rows<Agreement>("agreement", { status: "proposed", due: now })) peers.get(row.id)
    for (const status of ["expired", "withdrawn", "conflict"]) {
      for (const row of store.rows<Agreement>("agreement", { status })) {
        const a = row.data,
          link = a.invitation
        if (!link || store.get("peer-closed", a.id) || store.get("peer-approval", edition(a))) continue
        const original = this.runtime.inbox.get(link.request)
        if (
          original?.state !== "done" ||
          !original.proof ||
          original.revision !== link.revision ||
          now > a.scope.expires + day
        ) {
          store.put("peer-closed", a.id, true)
          continue
        }
        const group = store.tx(() => {
          store.put("peer-closed", a.id, true)
          return this.runtime.outbox.stage({
            ref: original.id,
            revision: original.revision,
            origin: original.origin,
            kind: "notice",
            edition: "peer-ended." + a.id,
            text: "The " + a.scope.activity + " request closed without a confirmed match.",
          })
        })
        await this.runtime.outbox.flush(group, (m) => this.runtime.eligible(m))
      }
    }
  }
  private withdraw(a: Agreement) {
    this.wire!.peers.withdraw(a.id)
    this.runtime.store.put("peer-closed", a.id, true)
    return { text: "I withdrew the " + a.scope.activity + " request." }
  }
  private valid(p: Approval) {
    const r = this.runtime.inbox.get(p.decision)
    return (
      !!r && r.revision === p.version && r.state !== "failed" && r.state !== "cancelled" && !!this.matching(p)
    )
  }
  private async attempt(id: string, p: Approval): Promise<Outcome | undefined> {
    const { store } = this.runtime,
      peers = this.wire!.peers
    const valid = () => {
      this.wire!.admit?.()
      return this.valid(p) && store.get<Approval>("peer-approval", id)?.event === p.event
    }
    const current = peers.get(p.correlation)
    if (current.state === "confirmed" && current.confirmedBy === p.event) return confirmed(current)
    if (!valid()) return reject("Your approval lapsed before I could verify the match. I didn’t confirm it.")
    try {
      this.wire!.admit?.()
      await peers.confirm(p.correlation, p.slot, p.event, valid)
      const a = peers.get(p.correlation)
      return a.state === "confirmed" ? confirmed(a) : changed(a)
    } catch (error) {
      if (!["expired", "unavailable", "partial", "quota"].includes(failure(error)) || !valid())
        return reject("I couldn’t verify that time. I didn’t confirm it.")
      return
    }
  }
}
