import type { Context, Runtime } from "../core/runtime.ts"
import type { Run, Turn } from "../core/types.ts"
import { revisionOf } from "../core/inbox.ts"
import { key, requireThat } from "../core/util.ts"
import { pattern, preferred, recordQuestion } from "./patterns.ts"
import { eventDetail, type EventQuestion } from "./outing-questions.ts"
import { outingEpoch } from "./outing-signals.ts"
import type { Forecast, Preparation, ReadOnly, Scope } from "./prepare.ts"

type Info = Parameters<typeof eventDetail>[0] & { id: string; proof: string; until: number }
type Answer = { text: string; arrive?: number; terms: string }
type Link = { source: string; revision: number; proof: string; plan: string }
type Pending = {
  scope: Scope
  item: Info
  link: Link
  terms: string
  skip?: EventQuestion
  expires: number
  version: string
  generation: number
}
type Check = () => string | undefined
const questions = {
  arrival: "When should I get there?",
  doors: "When do doors open?",
  set: "When do they go on?",
  duration: "How long is the show?",
}
type Query = keyof typeof questions
function candidates(item: Info, skip?: EventQuestion): Query[] {
  const output: Query[] = []
  if (item.doors !== undefined || item.likedSet) output.push("arrival")
  if (item.doors !== undefined) output.push("doors")
  // The listing already gave price, location, start and end. An arrival
  // answer also includes the featured set when known.
  if (item.likedSet && skip !== "arrival") output.push("set")
  if (item.end) output.push("duration")
  return output.filter((k) => k !== skip)
}

// The public listing is never a calendar clearance. Cache the wording and
// the target time only. Conflicts are checked when the owner asks.
export class EventPreparation {
  work: Preparation
  current: Check
  buffer: number
  generation = 0
  captures = new Map<string, Pending>()
  constructor(work: Preparation, current: Check, buffer = 15) {
    this.work = work
    this.current = current
    this.buffer = buffer
  }
  incoming() {
    this.generation++
    this.captures.clear()
  }
  private scope(ctx: Context, link: Link, version: string): Scope {
    const { turn, run, runtime } = ctx
    return {
      principal: turn.actor,
      audience: turn.audience,
      subject: key("event", link, run.session, run.focus),
      revision: link.revision,
      place: key(turn.source, turn.venue, turn.thread, turn.room, turn.device),
      source: key(version, runtime.settings.profile.timeZone, this.buffer),
      calendar: key(outingEpoch(this.work.store)),
    }
  }
  remember(
    ctx: Context,
    link: Link,
    item: Info,
    terms: string,
    version: string | undefined,
    expires: number,
    skip?: EventQuestion,
  ) {
    if (
      !version ||
      ctx.turn.audience !== "owner" ||
      !["discord", "t3"].includes(ctx.turn.source) ||
      !ctx.runtime.settings.memory.maxPreparations ||
      this.current() !== version
    )
      return
    const scope = this.scope(ctx, link, version)
    if (this.captures.size >= 12) this.captures.delete(this.captures.keys().next().value!)
    this.captures.set(revisionOf(ctx.run), {
      scope,
      item,
      link,
      terms,
      version,
      skip,
      expires: Math.min(item.until, expires),
      generation: this.generation,
    })
  }
  observe(ctx: Context, link: Link, kind: EventQuestion, text: string, refs: string[], until: number) {
    if (
      !Object.hasOwn(questions, kind) ||
      link.revision !== 1 ||
      !["discord", "t3"].includes(ctx.turn.source)
    )
      return
    const about = pattern(ctx.run, ctx.turn, "outing", "", link.plan)
    recordQuestion(
      ctx,
      about,
      revisionOf({ id: link.source, revision: link.revision }),
      kind,
      until,
      text,
      refs,
    )
  }
  private reader(version: string, read: ReadOnly["read"]): ReadOnly {
    return {
      capability: "passive-read",
      read,
      fresh: (scope, answer) =>
        scope.calendar === key(outingEpoch(this.work.store)) &&
        answer.sourceVersion === version &&
        this.current() === version,
    }
  }
  delivered(runtime: Runtime, run: Run, turn: Turn) {
    const reference = revisionOf(run),
      pending = this.captures.get(reference)
    this.captures.delete(reference)
    if (!run.proof || run.state !== "done" || run.outcome?.failed || turn.audience !== "owner") return
    if (!pending) return
    const { item, terms, version, expires, scope, skip, generation } = pending
    const store = this.work.store,
      zone = runtime.settings.profile.timeZone
    const blocked = () =>
      !store.db.isOpen ||
      !runtime.open ||
      runtime.foreground > 0 ||
      this.generation !== generation ||
      runtime.inbox.focus(run.focus)?.last !== run.id ||
      runtime.inbox.get(run.id)?.revision !== run.revision ||
      store.clock.now() >= expires ||
      this.current() !== version ||
      scope.calendar !== key(outingEpoch(store))
    setImmediate(() => {
      if (blocked()) return
      const link = pending.link
      const about = pattern(run, turn, "outing", "", link.plan)
      const selected = preferred(
        runtime,
        run,
        about,
        candidates(item, skip),
        [],
        revisionOf({ id: link.source, revision: link.revision }),
      )
      const needs: Forecast[] = selected.map((kind, i) => ({
        subject: scope.subject,
        question: questions[kind],
        intent: kind,
        confidence: i ? 0.71 : 0.82,
        expires: Math.min(expires, store.clock.now() + 30000),
        cost: "cache",
        estimatedWait: 480,
        refs: [item.id],
        dependencies: [item.proof, item.id, version, run.id],
      }))
      const reader = this.reader(version, async (n) => {
        requireThat(!blocked() && selected.includes(n.intent as Query), "expired")
        const a = eventDetail(item, n.intent as Query, zone, this.buffer)
        return {
          value: JSON.stringify({ text: a.text, arrive: a.arrive, terms }),
          refs: [item.id, item.proof],
          validUntil: Math.min(n.expires, a.arrive ?? Infinity),
          sourceVersion: version,
        }
      })
      void this.work.prepare(reference, scope, needs, reader, blocked).catch(() => {
        if (store.db.isOpen) store.metric(reference, "forecast-failed")
      })
    }).unref()
  }
  take(ctx: Context, link: Link, kind: EventQuestion) {
    if (
      !Object.hasOwn(questions, kind) ||
      !ctx.runtime.settings.memory.maxPreparations ||
      !["discord", "t3"].includes(ctx.turn.source) ||
      ctx.turn.audience !== "owner"
    )
      return
    const version = this.current()
    if (!version) return
    const scope = this.scope(ctx, link, version)
    if (kind === "arrival") this.work.discard(scope, "set")
    const result = this.work.take(
      scope,
      kind,
      this.reader(version, async () => {
        throw Error()
      }),
      ctx.turn.at,
    )
    if (!result) return
    const answer = JSON.parse(result.value) as Answer
    return { answer, until: result.validUntil, refs: result.refs, version, hit: result.hit }
  }
}
