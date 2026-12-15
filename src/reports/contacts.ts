import { day, hour, key, sensitive } from "../core/util.ts"
import type { Store } from "../core/store.ts"

type Exchange = {
  at: number
  direction: "sent" | "received" | "together"
  groupSize: number
  blast?: boolean
  reply?: boolean
  ref: string
}
export type Contact = {
  id: string
  label: string
  circle: string
  tier: "family" | "close" | "community" | "unknown"
  resolved: boolean
  checked: number
  exchanges: Exchange[]
  draft: string
  reason: string
  ref: string
  work?: boolean
  dating?: boolean
  hold?: boolean
  conflict?: boolean
  space?: boolean
  knownSilence?: boolean
  strongerEvidence?: boolean
  feedback?: number
  authored?: string[]
  interests?: string[]
}
export type Nomination = { contact: Contact; care: number; staleness: number; score: number; gap: number }
const clamp = (value: number) => Math.max(0, Math.min(1, value))
export function rank(c: Contact, now: number): Nomination | undefined {
  if (
    !c.resolved ||
    !c.id ||
    !c.ref ||
    !c.draft.trim() ||
    !c.reason.trim() ||
    c.work ||
    c.dating ||
    c.hold ||
    c.conflict ||
    c.space ||
    c.knownSilence ||
    !Number.isFinite(c.checked) ||
    c.checked > now ||
    now - c.checked > 48 * hour ||
    sensitive(c.label + c.draft + c.reason)
  )
    return
  if (
    new Set(c.exchanges.map((x) => x.ref)).size !== c.exchanges.length ||
    c.exchanges.some((x) => !Number.isFinite(x.at) || x.at > c.checked || !x.ref || x.groupSize < 1)
  )
    return
  const recent = c.exchanges
    .filter((r) => now - r.at <= 730 * day && r.groupSize <= 6 && (!r.blast || r.reply))
    .sort((a, b) => a.at - b.at)
  const sent = recent.filter((r) => r.direction !== "received")
  const received = recent.filter((r) => r.direction !== "sent")
  // Scan each ordered stream once, even for a long one-sided history.
  const cursor = { sent: 0, received: 0 }
  const reciprocal = recent.filter((r) => {
    if (r.direction === "together") return true
    const other = r.direction === "sent" ? received : sent
    let i = cursor[r.direction]
    while (i < other.length && other[i].at < r.at - 3 * day) i++
    cursor[r.direction] = i
    return i < other.length && other[i].at <= r.at + 3 * day
  })
  if (!reciprocal.length) return
  const months = new Set(reciprocal.map((r) => new Date(r.at).toISOString().slice(0, 7))).size
  const tier = { family: 1, close: 0.85, community: 0.35, unknown: 0.15 }[c.tier]
  const care =
    0.3 * clamp(Math.log10(1 + Math.min(sent.length, received.length)) / 3) +
    0.3 * clamp(months / 12) +
    0.4 * tier
  if (care < (c.tier === "unknown" ? 0.45 : 0.3)) return
  const days = [...new Set(reciprocal.map((r) => Math.floor(r.at / day)))]
  const gaps = days
    .slice(1)
    .map((d, i) => d - days[i])
    .sort((a, b) => a - b)
  const median = gaps.length
    ? (gaps[Math.floor((gaps.length - 1) / 2)] + gaps[Math.floor(gaps.length / 2)]) / 2
    : 0
  const threshold = Math.max(2 * median, ["close", "family"].includes(c.tier) ? 14 : 21)
  const gap = (now - reciprocal.at(-1)!.at) / day
  if (gap < threshold || (gap > 400 && c.tier !== "family" && !c.strongerEvidence)) return
  const staleness = 0.4 + 0.6 * clamp((gap - threshold) / 90)
  const score = care * staleness * Math.max(0, Math.min(2, c.feedback ?? 1))
  if (score > 0) return { contact: c, care, staleness, score, gap }
}
type Picked = { id: string; at: number; circle: string; acted?: number }
export class Contacts {
  store: Store
  cooldown: { acted: number; noAction: number }
  constructor(store: Store, cooldown = { acted: 21, noAction: 45 }) {
    this.store = store
    this.cooldown = cooldown
  }
  select(
    pool: Contact[],
    holdsReconciled: boolean,
    now = this.store.clock.now(),
    eligible: (c: Contact) => boolean = () => true,
  ) {
    if (!holdsReconciled) return
    const past = this.store
      .rows<Picked>("contact-pick", { newest: true })
      .map((x) => x.data)
      .filter((x) => x.at <= now)
      .sort((a, b) => b.at - a.at)
    return pool
      .filter((c) => {
        if (!eligible(c)) return false
        const previous = past.find((p) => p.id === c.id)
        if (previous) {
          const exchange = c.exchanges
            .filter(
              (e) =>
                e.direction !== "received" &&
                e.at >= previous.at &&
                e.at <= c.checked &&
                e.at <= now &&
                e.groupSize <= 6 &&
                (!e.blast || e.reply),
            )
            .reduce((last, e) => Math.max(last, e.at), 0)
          const acted = Math.max(previous.acted ?? 0, exchange)
          if (now - (acted || previous.at) < day * (acted ? this.cooldown.acted : this.cooldown.noAction))
            return false
        }
        return past.length < 2 || past.slice(0, 2).some((p) => p.circle !== c.circle)
      })
      .map((c) => rank(c, now))
      .filter((x): x is Nomination => !!x)
      .sort((a, b) => b.score - a.score || a.contact.id.localeCompare(b.contact.id))[0]
  }
  shown(c: Pick<Contact, "id" | "circle">, report: string) {
    this.store.add(
      "contact-pick",
      key(c.id, report),
      { id: c.id, circle: c.circle, at: this.store.clock.now() },
      { group: c.id },
    )
  }
  acted(id: string, at: number) {
    const picked = this.store.rows<Picked>("contact-pick", { group: id, newest: true, limit: 1 })[0]
    if (picked && at >= picked.data.at && at > (picked.data.acted ?? 0) && at <= this.store.clock.now())
      this.store.put("contact-pick", picked.id, { ...picked.data, acted: at }, { group: id })
  }
}
