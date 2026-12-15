import { key } from "../core/util.ts"
import type { Fact, Goal } from "./search.ts"

// Separate evidence availability from the expansion cursor. The cursor never
// indexes a different graph after a revision, expiration or removal.
export function catalogue(goal: Goal, input: Fact[], at: number) {
  const byRef = new Map<string, Fact>()
  for (const fact of input) {
    if (fact.owner !== goal.owner || fact.known > at || fact.observed > at) continue
    const current = byRef.get(fact.ref)
    if (!current || fact.rev > current.rev || (fact.rev === current.rev && fact.known > current.known))
      byRef.set(fact.ref, fact)
  }
  const offers = new Map<string, Fact[]>()
  for (const [ref, fact] of byRef) {
    if (fact.hypothetical || fact.deleted || fact.expires <= at) {
      byRef.delete(ref)
      continue
    }
    for (const tag of new Set(fact.offers)) {
      if (!offers.has(tag)) offers.set(tag, [])
      offers.get(tag)!.push(fact)
    }
  }
  // A busy unrelated source should not push searches back to their first
  // result. Only offered tags reachable in the next three joins can matter.
  const seen = new Set<string>()
  let next = new Set(goal.needs)
  const relevant = new Map<string, Fact>()
  for (let depth = 0; depth < 3 && next.size; depth++) {
    const tags = next
    next = new Set<string>()
    for (const tag of tags) {
      if (seen.has(tag)) continue
      seen.add(tag)
      for (const fact of offers.get(tag) ?? []) {
        relevant.set(fact.ref, fact)
        for (const need of fact.needs) if (!seen.has(need)) next.add(need)
      }
    }
  }
  const compare = (a: Fact, b: Fact) => b.known - a.known || (a.ref < b.ref ? -1 : a.ref === b.ref ? 0 : 1)
  const signature = key([...relevant.values()].sort(compare))
  for (const tag of seen) {
    const group = offers.get(tag)
    if (!group || group.length < 2) continue
    // Give different sources a first look, then alternate newer records
    // with an older record. Every remaining record is still reachable.
    const sources = new Set<string>()
    const head: Fact[] = [],
      tail: Fact[] = []
    for (const fact of group.sort(compare)) {
      if (!sources.has(fact.domain)) {
        sources.add(fact.domain)
        head.push(fact)
      } else tail.push(fact)
    }
    let start = 0,
      end = tail.length - 1
    while (start <= end) head.push(head.length % 5 === 4 ? tail[end--] : tail[start++])
    offers.set(tag, head)
  }
  return { signature, byRef, offers }
}

function unmet(goal: Goal, facts: Fact[]) {
  const provided = new Set(facts.flatMap((f) => f.offers))
  return [...new Set([...goal.needs, ...facts.flatMap((f) => f.needs)])].filter((tag) => !provided.has(tag))
}

export function necessary(goal: Goal, facts: Fact[]) {
  return (
    !!facts.length &&
    !unmet(goal, facts).length &&
    facts.every(
      (fact) =>
        unmet(
          goal,
          facts.filter((other) => other !== fact),
        ).length > 0,
    )
  )
}
type Step = { next: number[]; facts?: Fact[] }
// Yield failed branches as well as matches. Otherwise a large set with no
// valid join could occupy the foreground loop for an unbounded time.
export function* alternatives(
  goal: Goal,
  offers: Map<string, Fact[]>,
  start: number[] = [],
): Generator<Step> {
  function* visit(facts: Fact[], prefix: number[], from: number[]): Generator<Step> {
    const remaining = unmet(goal, facts)
    if (!remaining.length || facts.length === 3) {
      const next = [...prefix.slice(0, -1), prefix.at(-1)! + 1]
      yield { next, facts: necessary(goal, facts) ? facts : undefined }
      return
    }
    const required = remaining.reduce((a, b) =>
      (offers.get(a)?.length ?? 0) <= (offers.get(b)?.length ?? 0) ? a : b,
    )
    const choices = offers.get(required) ?? []
    if (!choices.length) {
      if (prefix.length) yield { next: [...prefix.slice(0, -1), prefix.at(-1)! + 1] }
      return
    }
    for (let i = from[0] ?? 0; i < choices.length; i++) {
      const candidate = choices[i]
      if (facts.includes(candidate)) continue
      yield* visit([...facts, candidate], [...prefix, i], i === from[0] ? from.slice(1) : [])
    }
  }
  if (goal.needs.length) yield* visit([], [], start)
}
