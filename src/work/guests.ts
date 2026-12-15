import { z } from "zod"
import { readProjection } from "../adapters/lenses.ts"
import { bounded, day, key, minute, parallel, requireThat, sensitive, sha } from "../core/util.ts"
import type { Context } from "../core/runtime.ts"
import { isVoice } from "../core/inbox.ts"
import { previousAnswer } from "../core/previous.ts"
import { privateReading, transient } from "../core/private-read.ts"
import type { Store } from "../core/store.ts"
import { guestQuestion, renderGuests } from "./guest-questions.ts"
import type { Outcome, Run } from "../core/types.ts"
import { guestList, type GuestReply } from "../tools/daily.ts"
import { recipient, verifiedChat, type Recipient } from "../adapters/messages.ts"
import type { Beeper } from "../adapters/communication.ts"
import type { MemoryStore } from "../adapters/memory-store.ts"

const text = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine((v) => !sensitive(v) && !/[\p{Cc}\p{Cf}<>@]|https?:|www\.|[\x60*_[\]]/iu.test(v))
const time = z.int().positive()
const choice = z
  .object({
    rsvp: z.enum(["yes", "no", "maybe"]).optional(),
    plusOnes: z.int().min(0).max(20).optional(),
    food: text.optional(),
    drink: text.optional(),
    exchange: text.optional(),
  })
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined))
const pin = z
  .object({ id: text, sha256: z.string().regex(/^[0-9a-f]{64}$/), verified: z.literal(true), values: choice })
  .strict()
const member = z.object({ person: text, label: text, replies: z.array(pin).max(30).default([]) }).strict()
const event = z
  .object({
    id: text,
    title: text,
    known: time,
    checked: time,
    expires: time,
    since: time,
    complete: z.literal(true),
    guests: z.array(member).min(1).max(150),
  })
  .strict()
  .refine((e) => new Set(e.guests.map((g) => g.person)).size === e.guests.length)
export const guestBinding = z
  .object({
    lens: z.string().regex(/^[a-z][a-z0-9_]*$/),
    contacts: z.array(recipient).min(1).max(300),
  })
  .strict()
  .refine(
    (c) =>
      new Set(c.contacts.map((p) => p.chat)).size === c.contacts.length &&
      new Set(c.contacts.map((p) => p.person)).size === c.contacts.length &&
      new Set(c.contacts.map((p) => key(p.account, p.peer))).size === c.contacts.length,
  )
export type Gathering = z.output<typeof event>
export type GuestPort = {
  events: (signal: AbortSignal, cutoff: number) => Promise<Gathering[]>
  replies: (
    e: Gathering,
    g: Gathering["guests"][number],
    at: number,
    signal: AbortSignal,
    distinctTitle: boolean,
  ) => Promise<GuestReply[]>
}
const clean = (v: string) => v.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase()
const parts = {
  rsvp: "rsvp",
  "plus ones": "plusOnes",
  "plus one": "plusOnes",
  "plus-ones": "plusOnes",
  "plus-one": "plusOnes",
  food: "food",
  drink: "drink",
  exchange: "exchange",
}
// Free prose can be represented by a reviewed claim in the roster. Parse a
// live update directly only when it explicitly names this event and fields.
function structured(title: string, body: string, distinctTitle: boolean) {
  const [header, ...fields] = body.split(/\s*(?:\||\n)\s*/)
  if (!fields.length || clean(header) !== clean(title)) return
  requireThat(distinctTitle, "partial")
  const record: Record<string, unknown> = {}
  for (const field of fields) {
    const m = field.match(/^([^:]+):\s*(.+)$/)
    requireThat(m && Object.hasOwn(parts, clean(m[1])), "partial")
    const name = parts[clean(m[1]) as keyof typeof parts]
    requireThat(!Object.hasOwn(record, name), "partial")
    const value = m[2].trim()
    record[name] =
      name === "rsvp" ? clean(value) : name === "plusOnes" && /^\d{1,2}$/.test(value) ? Number(value) : value
  }
  return choice.parse(record)
}

export function guestPort(
  tl: Pick<MemoryStore, "lens">,
  chats: Beeper,
  config: z.output<typeof guestBinding>,
): GuestPort {
  const people = new Map<string, Recipient>(config.contacts.map((p) => [p.person, p]))
  return {
    events: async (signal) => {
      const result = await readProjection(tl, config.lens, "guest", signal)
      const rows = result.map(({ value, available }) => {
        const r = event.parse(value)
        return { ...r, known: Math.max(r.known, available) }
      })
      requireThat(new Set(rows.map((e) => e.id)).size === rows.length, "partial")
      return rows
    },
    replies: async (e, member, at, signal, distinctTitle) => {
      const p = people.get(member.person)
      requireThat(p && !p.held && chats.chats.get(p.person)?.has(p.chat), "auth")
      requireThat((await verifiedChat(chats.api, p, signal)).ok, "auth")
      const history = await chats.history(p.person, p.chat, e.since, signal, { ...p, until: at })
      const refs = new Set<string>()
      for (const r of member.replies) {
        const source = history.find((h) => h.id === r.id)
        requireThat(
          !refs.has(r.id) &&
            source &&
            source.actor === p.peer &&
            source.at <= at &&
            sha(source.text) === r.sha256,
          "partial",
        )
        refs.add(r.id)
      }
      const result: GuestReply[] = []
      for (const message of history) {
        if (message.at > at || message.at < e.since || message.actor !== p.peer) continue
        const entry = member.replies.find((r) => r.id === message.id)
        const row = entry?.values ?? structured(e.title, message.text, distinctTitle)
        if (!row) continue
        const evidence = key(p.chat, message.id, sha(message.text))
        result.push({
          ...row,
          id: member.person,
          event: e.id,
          confirmed: true,
          ref: evidence,
          at: message.at,
        })
      }
      // Ambiguous ties need review. No ordering inferred from page position.
      requireThat(new Set(result.map((r) => r.at)).size === result.length, "conflict")
      return result
    },
  }
}

type GuestView = { event: string; stamp: string; display: string }
type Reading = { order: number; roster: string; stamp?: string }
const identity = (e: Gathering) => key(e.id, e.since, clean(e.title))
const roster = (e: Gathering, distinct: boolean) => key(identity(e), e.guests, distinct)
const bucket = "guest-check"
function isFresh(e: Gathering, at: number) {
  return (
    e.known <= at &&
    e.since <= at &&
    e.checked <= at &&
    e.since >= at - 60 * day &&
    e.expires > at &&
    e.checked + 30 * minute > at
  )
}

// A subsequent lens read may withdraw or change an event. Only keep
// digests, and never let a late query overwrite a newer check.
function checkEvents(store: Store, events: Gathering[], at: number, order: number) {
  const views = events.map((e) => {
    const distinct = !events.some((other) => other !== e && clean(other.title) === clean(e.title))
    return { e, distinct, id: identity(e), roster: roster(e, distinct) }
  })
  for (const row of store.rows<Reading>(bucket, { group: "event" })) {
    if (order < row.data.order) continue
    const view = views.find((v) => v.id === row.id)
    if (!view || view.roster !== row.data.roster || !isFresh(view.e, at)) {
      store.put(bucket, row.id, { order, roster: "" }, { group: "event", due: at + 5 * minute })
    }
  }
  return views
}

export class Guests {
  port: GuestPort
  constructor(port: GuestPort) {
    this.port = port
  }
  eligible(run: Run, store: Store) {
    if (!run.payload?.roster) return true
    const view = run.payload.guestView as GuestView | undefined
    return (
      !!view?.stamp &&
      Number(run.payload.roster) > store.clock.now() &&
      view.display === key(run.outcome?.text) &&
      store.get<Reading>(bucket, view.event)?.stamp === view.stamp
    )
  }
  async handle(ctx: Context): Promise<Outcome | undefined> {
    const { runtime, run, turn, signal } = ctx,
      { store } = runtime
    if (run.media.length || turn.media.length || turn.attachmentCount || run.intent !== "turn") return
    const question = guestQuestion(run.text)
    if (!question) return
    const now = () => store.clock.now(),
      start = now()
    const prior = !question.event ? previousAnswer(ctx) : undefined
    const view = prior?.payload?.guestView as GuestView | undefined
    if (!question.event && !view) return
    const fail = (text: string) => ({ text, private: true, failed: true })
    if (
      turn.audience !== "owner" ||
      !turn.direct ||
      turn.actor !== runtime.settings.profile.principalRef ||
      (isVoice(turn.source) && !turn.consent) ||
      turn.text.trim() !== run.text.trim()
    ) {
      transient(ctx)
      return fail("I can check guest replies privately.")
    }
    privateReading(ctx)
    if (isVoice(turn.source)) {
      const live = runtime.inbox.current(ctx.fence)
      requireThat(live && !signal.aborted, "cancelled")
      live.payload = { ...live.payload, privateDelivery: true }
      runtime.inbox.save(live)
    }
    if (view && (Number(prior?.payload?.roster ?? 0) <= start || view.display !== key(prior?.outcome?.text)))
      return fail("That guest check expired. Which event should I check?")
    const order = (store.get<number>(bucket, "order") ?? 0) + 1
    store.put(bucket, "order", order, { due: start + 5 * minute })
    const events = await bounded(3500, (s) => this.port.events(s, start), signal).catch(() => undefined)
    requireThat(runtime.inbox.current(ctx.fence)?.state === "running" && !signal.aborted, "cancelled")
    const views = checkEvents(store, events ?? [], now(), order)
    if (!events) return fail("I couldn’t verify the event roster.")
    const named = views.filter(({ id, e }) =>
      view ? id === view.event : clean(e.title) === clean(question.event!) || e.id === question.event,
    )
    if (named.length !== 1)
      return fail(
        named.length
          ? "Which event ID should I use? " + named.map(({ e }) => e.id).join(" or ") + "."
          : view
            ? "That event changed. Which guest list should I check?"
            : "Which event is that on your guest list?",
      )
    const { e, distinct, id, roster: version } = named[0],
      until = Math.min(e.expires, e.checked + 30 * minute, start + 5 * minute)
    const changed = () => fail("The guest list changed while I was checking. I don’t have a current count.")
    if (!isFresh(e, start)) return fail("The guest list needs a fresh sync. I don’t have a verified count.")
    if ((store.get<Reading>(bucket, id)?.order ?? 0) > order) return changed()
    store.put(bucket, id, { order, roster: version }, { group: "event", due: until })
    const missing = new Set<string>(),
      responses = new Map<string, GuestReply[]>()
    const members = e.guests.map((g) => ({ id: g.person, label: g.label, aliases: [] }))
    const controller = AbortSignal.any([signal, AbortSignal.timeout(25_000)])
    await parallel(e.guests, 6, async (g) => {
      if (controller.aborted) {
        missing.add(g.person)
        return
      }
      try {
        const rows = await bounded(5000, (s) => this.port.replies(e, g, start, s, distinct), controller)
        responses.set(g.person, rows)
      } catch {
        missing.add(g.person)
      }
    })
    const list = await guestList(members, e.id, async (ids) => ids.flatMap((id) => responses.get(id) ?? []))
    const current = runtime.inbox.current(ctx.fence)
    requireThat(current?.state === "running" && !signal.aborted, "cancelled")
    if (until <= now() || store.get<Reading>(bucket, id)?.order !== order) return changed()
    const text = renderGuests(e.title, list, missing, question)
    const stamp = key(version, list, [...missing].sort())
    const guestView: GuestView = { event: id, stamp, display: key(text) }
    store.put(bucket, id, { order, roster: version, stamp }, { group: "event", due: until })
    current.payload = { ...current.payload, roster: until, guestView }
    runtime.inbox.save(current)
    return { text, private: true, evidence: [key(e), ...list.flatMap((g) => g.evidence)] }
  }
}
