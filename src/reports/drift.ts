import { day } from "../core/util.ts"
import type { ProactivePolicy } from "../work/proactive.ts"

// Reach-out suggestions by drift. Good suggestions are people the owner rarely sees
// in person whose contact is fading against their own baseline, or a warm
// conversation where the other person spoke last and the owner has not answered for
// days. People they see or talk with constantly are not suggestions. This
// never sends anything. The output is a suggestion with its evidence.

export type Tail = { fromOwner: boolean; at: number }
export type DriftPerson = {
  id: string
  label: string
  owner?: boolean
  /** Identity resolved to a known person rather than a provisional handle. */
  resolved?: boolean
  /** Direct conversations across channels. Counts are messages. */
  direct: {
    channels: string[]
    mine: number
    theirs: number
    /** Distinct months in which both sides wrote, over the history window. */
    months: number
    first: number
    lastMine?: number
    lastTheirs?: number
    /** Last 60 days. */
    recent: { mine: number; theirs: number }
    /** Days 60 to 365 back. */
    prior: { mine: number; theirs: number }
    /** Most recent messages of the newest direct thread, oldest first. */
    tail?: Tail[]
    snippet?: string
  }
  /** Signals that they spend time together in person, last 120 days. */
  inPerson: {
    /** Days a recorded in-person conversation has them as a speaker. */
    recordedDays: number
    /** Days a recorded conversation mentions their first name. Weak: it may be
     * talk about them, or a common word. */
    mentionedDays?: number
    calendar: number
    meetups: number
  }
  flags?: { work?: boolean; hold?: boolean; space?: boolean; conflict?: boolean; knownSilence?: boolean }
}
export type Suggestion = {
  id: string
  label: string
  kind: "stalled" | "drifting"
  score: number
  parts: { care: number; seen: number; decline: number; quiet: number; stall: number; busy: number }
  evidence: string[]
}
const clamp = (x: number) => (Number.isFinite(x) ? Math.max(0, Math.min(1, x)) : 0)
const r2 = (x: number) => Math.round(x * 100) / 100

/** Direction switches within the lookback before the newest message. */
export function turns(tail: Tail[], lookbackDays: number) {
  if (!tail.length) return 0
  const end = tail.at(-1)!.at
  const recent = tail.filter((t) => end - t.at <= lookbackDays * day)
  let n = 0
  for (let i = 1; i < recent.length; i++) if (recent[i].fromOwner !== recent[i - 1].fromOwner) n++
  return n
}

export function drift(p: DriftPerson, now: number, cfg: ProactivePolicy["reachout"]): Suggestion | undefined {
  const f = p.flags ?? {}
  if (p.owner || f.work || f.hold || f.space || f.conflict || f.knownSilence) return
  const d = p.direct
  if (!d.mine || !d.theirs) return
  const evidence: string[] = []
  // In-person co-presence: recorded conversations naming them, shared
  // calendar entries and messages arranging to meet.
  const w = cfg.inPersonWeights
  const seenCount =
    w.speaker * p.inPerson.recordedDays +
    w.mentioned * (p.inPerson.mentionedDays ?? 0) +
    w.calendar * p.inPerson.calendar +
    w.meetups * p.inPerson.meetups
  const seen = seenCount > 0 ? clamp(seenCount / (seenCount + cfg.inPersonHalf)) : 0
  // Constant messaging means they are not drifting, whatever the history.
  const perWeek = (d.recent.mine + d.recent.theirs) / (60 / 7)
  const busy = clamp(1 - perWeek / cfg.busyPerWeek)
  const care = 0.6 * clamp(Math.log10(1 + Math.min(d.mine, d.theirs)) / 2.5) + 0.4 * clamp(d.months / 12)
  const baseline = (d.prior.mine + d.prior.theirs) / (305 / 30)
  const recentRate = (d.recent.mine + d.recent.theirs) / 2
  const decline = baseline >= 2 ? clamp(1 - recentRate / baseline) : 0
  const lastTwoWay = Math.max(d.lastMine ?? 0, d.lastTheirs ?? 0)
  const gap = (now - lastTwoWay) / day
  const quiet = gap > 730 ? 0 : clamp((gap - 14) / 120)
  // Stalled: they spoke last in an otherwise warm exchange and the owner has not replied.
  let stall = 0
  const s = cfg.stall
  const waiting = d.lastTheirs && (!d.lastMine || d.lastTheirs > d.lastMine) ? (now - d.lastTheirs) / day : 0
  if (waiting >= s.minDays && waiting <= s.maxDays && d.tail?.length && !d.tail.at(-1)!.fromOwner) {
    const t = turns(d.tail, s.lookbackDays)
    if (t >= s.minTurns) stall = clamp(t / (2 * s.minTurns)) * (1 - 0.5 * clamp(waiting / s.maxDays))
  }
  const established = d.mine + d.theirs >= cfg.minExchanges && d.months >= cfg.minTwoWayMonths
  const fading = established ? care * (cfg.weights.decline * decline * busy + cfg.weights.quiet * quiet) : 0
  const pull = Math.max(fading, cfg.weights.stall * stall)
  if (pull <= 0) return
  if (decline < cfg.declineFloor && quiet === 0 && !stall) return
  // An unresolved handle may be a duplicate account or a stranger.
  const score = (1 - seen) * pull * (p.resolved === false ? cfg.unresolvedFactor : 1)
  if (score <= 0) return
  if (p.resolved === false) evidence.push("identity not resolved")
  if (stall)
    evidence.push(
      `they wrote last ${Math.round(waiting)} days ago after ${turns(d.tail!, s.lookbackDays)} back-and-forth turns`,
    )
  if (decline) evidence.push(`about ${r2(recentRate)} messages a month lately against ${r2(baseline)} before`)
  if (quiet) evidence.push(`last direct exchange ${Math.round(gap)} days ago`)
  evidence.push(
    seenCount
      ? `in-person signals: ${p.inPerson.recordedDays} days speaking in recordings, ${p.inPerson.mentionedDays ?? 0} days named in recordings, ${p.inPerson.calendar} calendar, ${p.inPerson.meetups} meetup messages`
      : "no in-person signals in 120 days",
  )
  evidence.push(
    `${d.mine + d.theirs} direct messages over ${d.months} two-way months (${d.channels.join(", ")})`,
  )
  return {
    id: p.id,
    label: p.label,
    kind: stall && cfg.weights.stall * stall >= fading ? "stalled" : "drifting",
    score: Math.round(score * 1000) / 1000,
    parts: {
      care: r2(care),
      seen: r2(seen),
      decline: r2(decline),
      quiet: r2(quiet),
      stall: r2(stall),
      busy: r2(busy),
    },
    evidence,
  }
}

export function pickReachouts(people: DriftPerson[], now: number, policy: ProactivePolicy) {
  return people
    .map((p) => drift(p, now, policy.reachout))
    .filter((x): x is Suggestion => !!x)
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, policy.reachout.limit)
}
