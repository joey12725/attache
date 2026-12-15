import { z } from "zod"
import { bounded, key, matches, minute, Mutex, requireThat, sensitive } from "../core/util.ts"
import type { Store } from "../core/store.ts"
import { zone } from "../core/settings.ts"

const id = z.string().regex(/^[\w-]{1,100}$/)
const time = z.int().nonnegative()
export const slot = z
  .object({ start: time, end: time })
  .strict()
  .refine((s) => s.end > s.start)
export type Slot = z.infer<typeof slot>
const incoming = z.discriminatedUnion("type", [
  z.object({ type: z.literal("capabilities") }).strict(),
  z.object({ type: z.literal("propose") }).strict(),
  z.object({ type: z.literal("counter"), slots: z.array(slot).min(1).max(3) }).strict(),
  z.object({ type: z.literal("select"), slot }).strict(),
  z.object({ type: z.literal("withdraw") }).strict(),
  z.object({ type: z.literal("status") }).strict(),
])
export const peerMessage = z
  .object({ version: z.literal(1), correlation: id, event: id, at: time, request: incoming })
  .strict()
export const activity = z.enum(["pickleball", "tennis", "coffee", "lunch", "dinner", "a walk", "a call"])
export const purpose = z
  .object({
    peer: id,
    activity: z.string().min(1).max(80),
    zone,
    duration: z.int().min(5).max(240),
    from: time,
    through: time,
    expires: time,
    fields: z
      .array(z.enum(["slots", "duration", "zone", "area", "activity"]))
      .min(1)
      .max(5),
    area: z.string().max(60).optional(),
  })
  .strict()
  .refine(
    (s) =>
      new Set(s.fields).size === s.fields.length &&
      !sensitive(JSON.stringify(s)) &&
      (!s.fields.includes("activity") || activity.safeParse(s.activity).success) &&
      (!s.fields.includes("area") || (!!s.area && /^[\p{L}][\p{L} .'-]*$/u.test(s.area))),
  )
export type Scope = z.infer<typeof purpose>
export type Agreement = {
  id: string
  scope: Scope
  source: string
  round: number
  state: "ready" | "proposed" | "withdrawn" | "expired" | "awaiting-owner" | "confirmed" | "conflict"
  offered: Slot[]
  chosen?: Slot
  confirmedBy?: string
  proof?: string
  invitation?: { request: string; revision: number; binding: string }
}
type Availability = { owner: Slot[]; peer: Slot[]; priceCents: number; at: number }
export type CalendarCheck = (scope: Scope, signal: AbortSignal, correlation: string) => Promise<Availability>
function free(w: Slot, availability: Slot[]) {
  return availability.some((x) => w.start >= x.start && w.end <= x.end)
}
export function windows(
  scope: Scope,
  availability: Availability,
  now: number,
  max: number,
  requested?: Slot[],
) {
  const size = scope.duration * minute,
    step = 15 * minute,
    choices: Slot[] = []
  for (const a of availability.owner)
    for (const b of availability.peer) {
      const begins = Math.max(now, scope.from, a.start, b.start),
        end = Math.min(scope.through, a.end, b.end)
      for (let start = Math.ceil(begins / step) * step; start + size <= end; start += step)
        choices.push({ start, end: start + size })
    }
  const valid = (requested ?? choices).filter(
    (x) =>
      x.end - x.start === size &&
      x.start >= Math.max(now, scope.from) &&
      x.end <= scope.through &&
      free(x, availability.owner) &&
      free(x, availability.peer),
  )
  const ranked: Slot[] = []
  for (const w of valid.sort((a, b) => a.start - b.start)) {
    if (!ranked.some((x) => x.end > w.start)) ranked.push({ start: w.start, end: w.end })
    if (ranked.length >= max) break
  }
  return ranked
}
export class Peers {
  store: Store
  keys: Record<string, string>
  check: CalendarCheck
  limits: { rounds: number; slots: number }
  lock = new Mutex()
  authorized?: (a: Agreement) => boolean
  constructor(
    store: Store,
    keys: Record<string, string>,
    check: CalendarCheck,
    limits = { rounds: 3, slots: 3 },
  ) {
    this.store = store
    this.keys = keys
    this.check = check
    this.limits = limits
  }
  authorize(scope: Scope, ownerSource: string) {
    const parsed = purpose.parse(scope),
      now = this.store.clock.now()
    requireThat(
      Object.hasOwn(this.keys, scope.peer) &&
        ownerSource &&
        scope.fields.includes("slots") &&
        scope.expires > now &&
        scope.through > Math.max(now, scope.from) &&
        scope.through - scope.from <= 31 * 24 * 60 * minute,
      "auth",
    )
    const correlation = key(ownerSource, parsed),
      agreement: Agreement = {
        id: correlation,
        scope: parsed,
        source: ownerSource,
        round: 0,
        state: "ready",
        offered: [],
      }
    this.store.add("agreement", correlation, agreement, { group: scope.peer, due: scope.expires })
    return correlation
  }
  get(id: string) {
    const a = this.store.get<Agreement>("agreement", id)
    requireThat(a, "auth")
    if (a.invitation && !["withdrawn", "confirmed"].includes(a.state) && !this.authorized?.(a)) {
      a.state = "withdrawn"
      a.offered = []
      delete a.chosen
      this.save(a)
    }
    const now = this.store.clock.now()
    if (
      !["withdrawn", "confirmed", "expired"].includes(a.state) &&
      (a.scope.expires <= now ||
        a.scope.through <= now ||
        (a.chosen && a.chosen.start <= now) ||
        (a.state === "proposed" && a.offered.every((w) => w.start <= now)))
    ) {
      a.state = "expired"
      a.offered = []
      delete a.chosen
      this.save(a)
    }
    return a
  }
  save(a: Agreement) {
    this.store.put("agreement", a.id, a, { group: a.scope.peer, due: a.scope.expires, status: a.state })
  }
  withdraw(id: string) {
    const a = this.get(id)
    requireThat(a.state !== "confirmed", "conflict")
    a.state = "withdrawn"
    a.offered = []
    delete a.chosen
    this.save(a)
  }
  // Only conversational offers are discoverable. A manually supplied private
  // correlation never enters this list. No names or calendar rows leave it.
  pending(peer: string) {
    const invitations = this.store
      .rows<Agreement>("agreement", { group: peer, status: "proposed" })
      .flatMap((row) => {
        if (!row.data.invitation) return []
        const a = this.get(row.id)
        return a.state === "proposed" ? [this.view(a)] : []
      })
    return { version: 1, invitations }
  }
  invite(scope: Scope, ref: string, invitation: NonNullable<Agreement["invitation"]>, slots: Slot[]) {
    const id = this.authorize(scope, ref),
      a = this.get(id)
    if (a.invitation) {
      requireThat(key(a.invitation) === key(invitation), "conflict")
      return a
    }
    requireThat(
      this.authorized &&
        a.state === "ready" &&
        slots.length > 0 &&
        slots.length <= this.limits.slots &&
        slots.every(
          (w) =>
            w.start > this.store.clock.now() &&
            w.start >= scope.from &&
            w.end <= scope.through &&
            w.end - w.start === scope.duration * minute,
        ),
      "conflict",
    )
    a.invitation = invitation
    a.round = 1
    a.state = "proposed"
    a.offered = slots
    requireThat(this.authorized(a), "auth")
    this.save(a)
    return a
  }
  async availability(a: Agreement) {
    const status = await bounded(3000, (s) => this.check(a.scope, s, a.id))
    const now = this.store.clock.now()
    requireThat(status.at <= now && now - status.at < minute && status.priceCents === 0, "conflict")
    requireThat(this.get(a.id).state === a.state, "expired")
    return status
  }
  view(a: Agreement) {
    const allow = a.scope.fields
    const now = this.store.clock.now()
    const visible = (!a.invitation || this.authorized?.(a)) && a.scope.expires > now
    return {
      version: 1,
      correlation: a.id,
      state: a.state,
      round: a.round,
      ...(visible && ["proposed", "confirmed", "awaiting-owner"].includes(a.state)
        ? {
            slots: (a.chosen ? [a.chosen] : a.offered.filter((w) => w.start > now)).map((w) => ({
              start: w.start,
              end: w.end,
            })),
            ...(allow.includes("activity") ? { activity: a.scope.activity } : {}),
            ...(allow.includes("zone") ? { zone: a.scope.zone } : {}),
            ...(allow.includes("area") ? { area: a.scope.area } : {}),
            ...(allow.includes("duration") ? { duration: a.scope.duration } : {}),
          }
        : {}),
    }
  }
  async receive(peer: string, credential: string, input: unknown) {
    requireThat(Object.hasOwn(this.keys, peer) && matches(credential, this.keys[peer]), "auth")
    const parsed = peerMessage.safeParse(input)
    requireThat(parsed.success, "bad-input")
    const m = parsed.data,
      r = m.request,
      now = this.store.clock.now()
    requireThat(Math.abs(now - m.at) <= 5 * minute, "expired")
    return this.lock.with(m.correlation, async () => {
      const a = this.get(m.correlation)
      requireThat(a.scope.peer === peer, "auth")
      requireThat(this.store.add("replay", key(peer, m.event), true, { due: now + 10 * minute }), "conflict")
      if (r.type === "status") return this.view(a)
      requireThat(!["withdrawn", "expired", "confirmed"].includes(a.state), "expired")
      if (r.type === "withdraw") {
        this.withdraw(a.id)
        return this.view(this.get(a.id))
      }
      if (r.type === "capabilities")
        return {
          version: 1,
          operations: ["propose", "counter", "select", "withdraw", "status"],
          limit: this.limits.slots,
        }
      if (r.type === "select") {
        requireThat(
          r.slot.start >= now && a.state === "proposed" && a.offered.some((x) => key(x) === key(r.slot)),
          "conflict",
        )
        if (a.invitation) {
          const fresh = await this.availability(a)
          if (!windows(a.scope, fresh, this.store.clock.now(), 1, [r.slot]).length) {
            this.reoffer(a, fresh)
            this.save(a)
            return this.view(a)
          }
        }
        a.chosen = r.slot
        a.state = "awaiting-owner"
      } else {
        requireThat(
          a.round < this.limits.rounds &&
            (r.type === "counter"
              ? a.state === "proposed" && r.slots.length <= this.limits.slots
              : a.state === "ready"),
          "conflict",
        )
        const cal = await this.availability(a)
        a.offered = windows(
          a.scope,
          cal,
          this.store.clock.now(),
          this.limits.slots,
          r.type === "counter" ? r.slots : undefined,
        )
        a.state = a.offered.length ? "proposed" : "conflict"
        a.round++
      }
      this.save(a)
      return this.view(a)
    })
  }
  private reoffer(a: Agreement, status: Availability) {
    delete a.chosen
    a.offered =
      a.round < this.limits.rounds ? windows(a.scope, status, this.store.clock.now(), this.limits.slots) : []
    a.state = a.offered.length ? "proposed" : "conflict"
    if (a.offered.length) a.round++
  }
  // Confirmation is a private owner decision. There is no peer API for it.
  // This confirms a slot only. A booking or a human message is another effect.
  async confirm(id: string, choice: Slot, ownerSource: string, valid: () => boolean = () => true) {
    return this.lock.with(id, async () => {
      const a = this.get(id)
      requireThat(
        ownerSource && a.state === "awaiting-owner" && a.chosen && key(choice) === key(a.chosen),
        "auth",
      )
      const status = await this.availability(a),
        now = this.store.clock.now()
      requireThat(valid(), "expired")
      if (!windows(a.scope, status, now, 1, [choice]).length) {
        this.reoffer(a, status)
      } else {
        a.state = "confirmed"
        a.confirmedBy = ownerSource
        a.proof = key(id, choice, status.at, ownerSource)
      }
      this.save(a)
      return this.view(a)
    })
  }
}
