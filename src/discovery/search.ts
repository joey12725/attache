import { bounded, key, requireThat, sensitive } from "../core/util.ts"
import { unsupportedAction } from "../providers/claims.ts"
import type { Store } from "../core/store.ts"
import { disposition, type Change, type Pass } from "../memory/learning.ts"

export type Fact = {
  ref: string
  rev: number
  source: string
  domain: string
  owner: string
  known: number
  observed: number
  expires: number
  offers: string[]
  needs: string[]
  constraints: string[]
  deleted?: boolean
  hypothetical?: boolean
  privateOnly?: boolean
}
export type Goal = {
  id: string
  owner: string
  scope: string
  occasion: string
  needs: string[]
  checks: string[]
  deadline: number
  benefit: number
  urgency: number
  effort: number
  attention: number
  alternative: number
  held?: boolean
}
type Check = {
  name: string
  cost: number
  run: (
    facts: Fact[],
    signal: AbortSignal,
  ) => Promise<{ state: "yes" | "no" | "unknown"; ref: string; expires: number }>
}
export type Candidate = {
  id: string
  subject: string
  dependencies: string[]
  expires: number
  score: number
  idea: string
  decision?: string
}
export type Search = {
  checks: Check[]
  describe: (goal: Goal, facts: Fact[], signal: AbortSignal) => Promise<string>
  history: Pass[]
  changes: Change[]
  handled: (goal: Goal) => boolean
  version?: string
}

import { alternatives, catalogue, necessary } from "./alternatives.ts"

type Frontier = {
  version: string
  next: number[]
  done: boolean
  expires: number
  best?: { signature: string; refs: string[] }
}
// A possibility has no completed action, authority or durable undertaking.
// Revalidate retained wording as well as newly composed suggestions.
export function suggestion(text: unknown): text is string {
  if (typeof text !== "string" || !text.trim() || text.length > 360 || sensitive(text)) return false
  const plain = text
    .normalize("NFKC")
    .replaceAll("’", "'")
    .replace(/[*_~\x60]/g, "")
  if (/[\p{Cc}\p{Cf}]|<[@#]|https?:|@(?:everyone|here)\b/iu.test(plain)) return false
  if (
    /\b(?:(?:i|we)(?:'ll|\s+(?:will|shall))|(?:i(?:'m|\s+am)|we(?:'re|\s+are))\s+(?:going|about)\s+to)\b/i.test(
      plain,
    )
  )
    return false
  return !unsupportedAction(plain, [], false)
}

const groupOf = (g: Goal) => key(g.owner, g.id, g.scope, g.occasion)
const domains = (facts: Fact[]) => new Set(facts.map((f) => f.domain)).size
export function combinations(goal: Goal, input: Fact[], at: number) {
  const { offers } = catalogue(goal, input, at)
  const sets: Fact[][] = [],
    seen = new Set<string>()
  let budget = 256
  for (const step of alternatives(goal, offers)) {
    if (step.facts) {
      const ref = key(step.facts.map((f) => f.ref).sort())
      if (!seen.has(ref)) {
        seen.add(ref)
        sets.push(step.facts)
      }
    }
    if (sets.length >= 64 || !--budget) break
  }
  return sets.sort((a, b) => domains(b) - domains(a))
}
export class Discovery {
  store: Store
  constructor(store: Store) {
    this.store = store
  }
  invalidate(edits: string[]) {
    if (!edits.length) return
    const refs = new Set(edits)
    for (const row of this.store.rows<Candidate>("hypothesis")) {
      if (row.data.dependencies.some((id) => refs.has(id))) {
        this.store.remove("hypothesis", row.id)
        this.store.remove("discovery-progress", row.group)
      }
    }
    this.store.put("discovery", "revision", (this.store.get<number>("discovery", "revision") ?? 0) + 1)
  }
  async consume(
    source: string,
    cursor: string,
    previous: string | undefined,
    edits: string[],
    apply: () => Promise<void>,
  ) {
    const saved = this.store.get<string>("discovery-cursor", source)
    if (saved === cursor) return false
    requireThat(saved === previous, "conflict")
    this.invalidate(edits)
    await apply()
    return this.store.tx(() => {
      requireThat(this.store.get("discovery-cursor", source) === previous, "conflict")
      this.store.put("discovery-cursor", source, cursor)
      return true
    })
  }
  rotate(goals: Goal[], limit = 4) {
    if (!goals.length) return []
    const i = this.store.get<number>("discovery", "next") ?? 0
    const result = Array.from(
      { length: Math.min(limit, goals.length) },
      (_, j) => goals[(i + j) % goals.length],
    )
    this.store.put("discovery", "next", (i + result.length) % goals.length)
    return result
  }
  async find(goal: Goal, pool: Fact[], search: Search, signal: AbortSignal) {
    const now = () => this.store.clock.now()
    const revision = this.store.get<number>("discovery", "revision")
    const invalid = () => signal.aborted || this.store.get<number>("discovery", "revision") !== revision
    if (goal.held || goal.deadline <= now() || !goal.needs.length || search.handled(goal) || signal.aborted)
      return
    const scope = key(goal.owner, goal.id, goal.scope, goal.occasion)
    const prior = disposition(search.history, goal.id, goal.scope, goal.occasion, search.changes, now())
    if (!["open", "reconsider"].includes(prior.state) || this.store.get("idea-handled", scope)) return
    if (prior.state === "reconsider" && this.store.get("reconsidered", prior.decision)) return
    const graph = catalogue(goal, pool, now())
    const version = key(graph.signature, goal, prior.refs, search.version ?? revision)
    const oldCursor = this.store.get<Frontier>("discovery-progress", scope)
    const signatureOf = (facts: Fact[]) => key(scope, goal, facts, prior.refs, search.version)
    let best: Candidate | undefined
    let winner: Frontier["best"]
    if (oldCursor?.best) {
      const retained = oldCursor.best.refs.map((ref) => graph.byRef.get(ref)).filter((f): f is Fact => !!f)
      const witness = this.store.get<Candidate>("hypothesis", oldCursor.best.signature)
      if (
        witness &&
        suggestion(witness.idea) &&
        witness.expires > now() &&
        retained.length === oldCursor.best.refs.length &&
        necessary(goal, retained) &&
        oldCursor.best.signature === signatureOf(retained)
      ) {
        best = witness
        winner = oldCursor.best
      }
    }
    const resume = oldCursor?.version === version && oldCursor.expires > now() && (!oldCursor.best || best)
    const frontier: Frontier = resume
      ? { ...oldCursor }
      : { version, next: [], done: false, expires: goal.deadline }
    if (frontier.done) return best
    let budget = 8,
      steps = 256
    frontier.done = true
    const record = (candidate: Candidate, facts: Fact[], signature: string) => {
      frontier.expires = Math.min(frontier.expires, candidate.expires)
      if (suggestion(candidate.idea) && (!best || best.expires <= now() || candidate.score > best.score)) {
        best = candidate
        winner = { signature, refs: facts.map((f) => f.ref) }
      }
    }
    for (const step of alternatives(goal, graph.offers, frontier.next)) {
      if (invalid()) return
      if (!budget || steps-- === 0) {
        frontier.done = false
        break
      }
      frontier.next = step.next
      const facts = step.facts
      if (!facts) continue
      const domains = new Set(facts.map((f) => f.domain)).size
      if (domains < 2) continue
      const score = goal.benefit + goal.urgency + 0.5 * (domains - 1) - goal.effort - goal.attention
      if (score <= Math.max(0, goal.alternative)) continue
      const refs = [...facts.map((x) => x.ref), ...prior.refs]
      const reopened = new Set<string>(prior.refs)
      let expires = Math.min(
        goal.deadline,
        ...facts.map((f) => f.expires),
        ...search.changes.filter((x) => reopened.has(x.ref)).map((x) => x.expires),
      )
      const names = [...new Set([...goal.checks, ...facts.flatMap((f) => f.constraints)])]
      const checks = names
        .map((n) => search.checks.find((c) => c.name === n))
        .sort((a, b) => (a?.cost ?? 0) - (b?.cost ?? 0))
      const signature = signatureOf(facts)
      const old = this.store.get<Candidate>("hypothesis", signature)
      if (old && old.expires > now()) {
        record(old, facts, signature)
        continue
      }
      budget--
      let usable = true
      for (const check of checks) {
        if (!check) {
          usable = false
          break
        }
        const observation = await bounded(1200, (s) => check.run(facts, s), signal).catch(() => undefined)
        if (invalid()) return
        if (observation?.ref) {
          refs.push(observation.ref)
          expires = Math.min(expires, observation.expires)
        }
        if (!observation) expires = Math.min(expires, now() + 60_000)
        if (!observation || observation.state !== "yes" || !observation.ref || expires <= now()) {
          usable = false
          break
        }
      }
      const idea = usable
        ? await bounded(2000, (s) => search.describe(goal, facts, s), signal).catch(() => "")
        : ""
      if (invalid() || search.handled(goal)) return
      if (usable && !idea) expires = Math.min(expires, now() + 60_000)
      if (expires <= now()) {
        frontier.expires = now()
        continue
      }
      const candidate: Candidate = {
        id: scope,
        subject: goal.id,
        dependencies: refs,
        expires,
        score,
        idea: suggestion(idea) ? idea.trim() : "",
        decision: prior.state === "reconsider" ? prior.decision : undefined,
      }
      this.store.put("hypothesis", signature, candidate, {
        group: scope,
        status: candidate.idea ? "ready" : "pending",
        due: expires,
      })
      record(candidate, facts, signature)
    }
    if (invalid() || search.handled(goal) || this.store.get("idea-handled", scope)) return
    frontier.best = winner
    this.store.put("discovery-progress", scope, frontier, {
      due: goal.deadline,
      status: frontier.done ? "complete" : "pending",
    })
    return best && best.expires > now() ? best : undefined
  }
  pending(goal: Goal) {
    if (this.store.get("idea-handled", groupOf(goal))) return false
    const state = this.store.get<Frontier>("discovery-progress", groupOf(goal))
    return !!state && !state.done && state.expires > this.store.clock.now()
  }
  handled(candidate: Candidate, state: "offered" | "ignored" | "accepted" | "done") {
    requireThat(
      this.store
        .rows<Candidate>("hypothesis", { group: candidate.id })
        .some((r) => key(r.data) === key(candidate) && candidate.expires > this.store.clock.now()),
      "expired",
    )
    this.store.tx(() => {
      if (candidate.decision)
        this.store.add("reconsidered", candidate.decision, { refs: candidate.dependencies })
      this.store.put("idea-handled", candidate.id, { state, at: this.store.clock.now() })
    })
  }
}
