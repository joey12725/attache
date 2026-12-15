import { dateAt, day, hour, key, requireThat, safeURL, sensitive } from "../core/util.ts"
import type { Store } from "../core/store.ts"

export type Material = {
  subject: string
  facts: Record<string, string | number | boolean>
  deadline?: number
  reminder?: boolean
  decision?: boolean
}
export type Exposure = "shown" | "supplied" | "reacted" | "acknowledged" | "down" | "ignored" | "handled"
type Seen = { at: number; state: Exposure; count: number; final: boolean; direct?: boolean }
function normal(s: string) {
  return s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim()
}
export function factHash(subject: string, facts: Material["facts"]) {
  const values = Object.entries(facts).map(([k, v]) => [normal(k), typeof v === "string" ? normal(v) : v])
  return key(normal(subject), Object.fromEntries(values))
}
export type Decision = {
  id: string
  subject: string
  question: string
  reason: string
  recommendation: string
  answer: string
  link?: string
  ready: boolean
  needsOwner: boolean
  searched: boolean
  waiting?: boolean
  blocked?: boolean
  irreversible?: boolean
  value?: number
  deadline?: number
  harmBeforeGoodnight?: boolean
  expires: number
  work?: string
  opening?: boolean
}
export type Card = {
  decision: Decision
  dispatch?: string
  state: "queued" | "pending" | "asked" | "later" | "ignored" | "killed" | "resolved" | "expired"
  posted?: number
  after?: number
}
export class Attention {
  store: Store
  zone: string
  cap: number
  constructor(store: Store, zone: string, cap = 3) {
    this.store = store
    this.zone = zone
    this.cap = Math.min(cap, 3)
  }
  mute(subject: string, on = true) {
    const id = key(normal(subject))
    if (on) this.store.put("mute", id, { at: this.store.clock.now() })
    else this.store.remove("mute", id)
  }
  seen(m: Material, state: Exposure, via: string) {
    const id = factHash(m.subject, m.facts),
      previous = this.store.get<Seen>("exposure", id),
      now = this.store.clock.now()
    const shown = state === "shown"
    if (!this.store.add("exposure-receipt", key(id, via, state), { at: now })) return false
    const final =
      !!previous?.final ||
      (shown && m.deadline !== undefined && m.deadline <= now + (m.reminder ? 0 : 72 * hour))
    const strong = previous && ["down", "handled", "ignored"].includes(previous.state)
    this.store.put(
      "exposure",
      id,
      {
        state: strong ? previous.state : state,
        at: now,
        count: (previous?.count ?? 0) + Number(shown),
        final,
      },
      { group: key(normal(m.subject)) },
    )
    return true
  }
  why(m: Material, at = this.store.clock.now()) {
    if (this.store.get("mute", key(normal(m.subject)))) return "muted"
    const prior = this.store.get<Seen>("exposure", factHash(m.subject, m.facts))
    if (!prior) return
    if (["handled", "down", "ignored"].includes(prior.state)) return prior.state
    if (m.decision) return "asked"
    if (prior.state !== "shown" && at - prior.at < 14 * day) return "known"
    if (
      m.deadline !== undefined &&
      !prior.final &&
      prior.count < 2 &&
      (m.reminder
        ? m.deadline <= at && at - m.deadline <= day
        : m.deadline >= at && m.deadline <= at + 72 * hour)
    )
      return
    return "unchanged"
  }
  offer(d: Decision) {
    const now = this.store.clock.now()
    if (
      !d.id ||
      !d.subject.trim() ||
      (d.deadline !== undefined && d.deadline <= now) ||
      !d.question.trim() ||
      !d.recommendation.trim() ||
      !d.answer.trim() ||
      !d.reason.trim() ||
      !d.searched ||
      !d.ready ||
      !d.needsOwner ||
      d.expires <= now ||
      (d.link && !safeURL(d.link)) ||
      sensitive(JSON.stringify(d))
    )
      return false
    if (!(
      d.harmBeforeGoodnight ||
      d.blocked ||
      d.waiting ||
      d.irreversible ||
      (d.value ?? 0) >= 50 ||
      (d.deadline && d.deadline - now <= 72 * hour && d.deadline > now)
    ))
      return false
    if (this.store.get("mute", key(normal(d.subject)))) return false
    const natural = key(normal(d.subject), normal(d.question), d.deadline, normal(d.recommendation))
    return this.store.tx(() => {
      if (this.store.get("card", d.id) || !this.store.add("card-identity", natural, { id: d.id }))
        return false
      return this.store.add(
        "card",
        d.id,
        { state: "queued", decision: d },
        { status: "queued", due: d.expires },
      )
    })
  }
  available(occasion: "goodnight" | "urgent" | "requested") {
    const today = dateAt(this.store.clock.now(), this.zone)
    const posts = ["attention-receipt", "attention-hold", "attention-uncertain"]
      .flatMap((bucket) => this.store.rows<{ occasion: string }>(bucket, { group: today }))
      .filter((x) => x.data.occasion !== "requested")
    return (
      occasion === "requested" ||
      (posts.length < this.cap &&
        !(occasion === "goodnight" && posts.some((x) => x.data.occasion === "goodnight")))
    )
  }
  candidates(occasion: "goodnight" | "urgent" | "requested") {
    if (!this.available(occasion)) return []
    const now = this.store.clock.now()
    const choices: Decision[] = []
    const status = occasion === "requested" ? "later" : "queued"
    for (const { data: c } of this.store.rows<Card>("card", { status })) {
      const d = c.decision
      if (d.expires <= now || (d.deadline !== undefined && d.deadline <= now)) {
        this.store.put("card", d.id, { ...c, state: "expired" }, { status: "expired" })
        continue
      }
      if (
        c.state !== status ||
        (occasion === "requested" && (c.after ?? Infinity) > now) ||
        this.muted(d.subject)
      )
        continue
      if (occasion === "urgent" && !d.harmBeforeGoodnight) continue
      choices.push(d)
    }
    return choices.sort(
      (a, b) =>
        Number(!!b.harmBeforeGoodnight) - Number(!!a.harmBeforeGoodnight) ||
        (a.deadline ?? Infinity) - (b.deadline ?? Infinity),
    )
  }
  muted(subject: string) {
    return !!this.store.get("mute", key(normal(subject)))
  }
  respond(id: string, action: "later" | "ignore" | "kill" | "resolved", after?: number) {
    const c = this.store.get<Card>("card", id),
      now = this.store.clock.now()
    requireThat(
      c && c.state === "asked" && Math.min(c.decision.expires, c.decision.deadline ?? Infinity) > now,
      "expired",
    )
    requireThat(
      after === undefined ||
        (action === "later" &&
          now < after &&
          after < Math.min(c.decision.expires, c.decision.deadline ?? Infinity)),
    )
    const state = action === "ignore" ? "ignored" : action === "kill" ? "killed" : action
    this.store.put("card", id, { ...c, state, after }, { status: state, due: after })
    return { id, action, work: action === "kill" ? c.decision.work : undefined, after }
  }
}
