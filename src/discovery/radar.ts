import { sourceAvailable } from "./source-health.ts"
import { setImmediate as letForegroundRun } from "node:timers/promises"
import {
  availability,
  inventory,
  interest,
  bindSharedSource,
  SharedTime,
  sharedRequest,
} from "./shared-time.ts"
import type { NightSource } from "../reports/decisions.ts"
import type { Decision } from "../reports/attention.ts"
import { z } from "zod"
import type { Context } from "../core/runtime.ts"
import type { Outcome, Run } from "../core/types.ts"
import { revisionOf } from "../core/inbox.ts"
import { rememberOptions, type Selected } from "../work/openings.ts"
import type { CalendarBinding, Plan } from "../work/plans.ts"
import { bounded, dateAt, day, key, minute, requireThat, sensitive } from "../core/util.ts"
import { condition, type Signals } from "../memory/signals.ts"
import { disposition, type Change } from "../memory/learning.ts"
import { suggestion, type Candidate, type Discovery, type Fact, type Goal, type Search } from "./search.ts"

const label = z
  .string()
  .trim()
  .min(1)
  .max(85)
  .refine((v) => !sensitive(v) && !/[<>\p{Cc}]|https?:|@everyone|@here/iu.test(v))
const id = z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_./:-]{0,115}$/)
const time = z.int().nonnegative()
const revision = z.int().positive()
const weight = z.number().min(0).max(10)
const tags = z.array(id).max(12)
const checks = z.array(condition).max(12)
const dates = { ref: id, rev: revision, known: time, observed: time }
const scope = { scope: id, occasion: id }
const slot = z
  .object({ ...scope, subject: id, start: time, end: time })
  .strict()
  .refine(
    (t) =>
      t.start < t.end && t.end - t.start <= 6 * 60 * minute && t.start % minute === 0 && t.end % minute === 0,
  )
const hold = z.object({ title: label, minutes: z.int().min(10).max(360) }).strict()
const resource = z
  .object({
    ...dates,
    kind: z.literal("fact"),
    expires: time,
    label,
    offers: tags.min(1),
    opening: slot.optional(),
    needs: tags.default([]),
    constraints: checks.default([]),
    hypothetical: z.boolean().default(false),
  })
  .strict()
const verification = z
  .object({
    ...dates,
    ...scope,
    kind: z.literal("check"),
    expires: time,
    subject: id,
    name: condition,
    state: z.enum(["yes", "no", "unknown"]),
    cost: weight.default(0),
  })
  .strict()
const deletion = z.object({ ...dates, kind: z.literal("remove") }).strict()
export const projection = z.discriminatedUnion("kind", [
  resource,
  verification,
  deletion,
  availability,
  inventory,
  interest,
])
const delta = z
  .object({ previous: id.optional(), cursor: id, entries: z.array(projection).min(1).max(80) })
  .strict()
const objective = z
  .object({
    id,
    ...scope,
    title: label,
    rev: revision,
    needs: tags.min(1),
    checks: checks.min(1),
    deadline: time,
    hold: hold.optional(),
    benefit: weight,
    urgency: weight,
    effort: weight,
    attention: weight,
    alternative: weight,
    held: z.boolean().default(false),
  })
  .strict()
type Target = z.infer<typeof objective> & Goal
type Entry = z.infer<typeof projection>
type Row = { item: Entry; source: string }
type Signal = Change & { cost: number; state: "yes" | "no" | "unknown" }
type Offer = { idea: Candidate; rev: number; version: string }
type Option = {
  offer: Offer
  plan: Plan
  checked: number
  until: number
  calendar: number
  target?: string
  epoch?: number
}
type Claim = { run: string; digest: string; expires: number }
const identity = (g: Goal) => key(g.owner, g.id, g.scope, g.occasion)
const joins = (labels: string[]) =>
  labels.length === 2 ? labels.join(" and ") : labels.slice(0, -1).join(", ") + ", and " + labels.at(-1)
const asks =
  /^(?:\/ideas|(?:any|what) (?:useful |new )?(?:ideas|opportunities|connections)(?: (?:for me|right now|today|worth considering))?|what (?:could|can|should) i do (?:right now|with (?:this|my) (?:free |spare )?time))[?!. ]*$/i

// An expendable private index of short, scoped memory projections. Cursors,
// revision fences and user decisions survive removal of the working set.
export class Radar {
  shared?: SharedTime
  search: Discovery
  signals: Signals
  running?: Promise<void>
  controller?: AbortController
  constructor(search: Discovery, signals: Signals) {
    this.search = search
    this.signals = signals
  }
  get store() {
    return this.search.store
  }
  get owner() {
    return this.signals.owner
  }
  stop() {
    this.controller?.abort()
  }
  private dirty(refs: string[]) {
    this.stop()
    this.search.invalidate(refs)
    for (const row of this.store.rows<Offer>("radar-offer")) {
      if (row.data.idea.dependencies.some((r) => refs.includes(r))) this.store.remove("radar-offer", row.id)
    }
    this.store.put("radar", "due", this.store.clock.now())
  }
  invalidate(ref: string) {
    const ids = [ref, ...this.store.rows<Row>("radar-fact", { group: ref }).map((row) => row.id)]
    this.store.tx(() => {
      for (const id of ids) this.store.remove("radar-fact", id)
      this.dirty(ids)
    })
  }
  goal(input: unknown) {
    const row = objective.parse(input),
      now = this.store.clock.now()
    requireThat(!row.hold || row.checks.some((c) => c.startsWith("calendar:")), "missing-capability")
    requireThat(row.held || (row.deadline > now && row.deadline <= now + 365 * day), "expired")
    const g: Target = { ...row, owner: this.owner },
      ref = identity(g)
    const last = this.store.get<{ rev: number; digest: string }>("radar-goal-version", ref)
    if (last?.rev === g.rev) {
      requireThat(last.digest === key(g), "conflict")
      return { reference: ref, duplicate: true }
    }
    requireThat(!last || last.rev < g.rev, "conflict")
    this.store.tx(() => {
      this.store.put("radar-goal-version", ref, { rev: g.rev, digest: key(g) })
      this.store.put("radar-goal", ref, g, { due: g.deadline, group: g.id })
      this.store.remove("radar-offer", ref)
      this.store.remove("discovery-progress", ref)
      for (const r of this.store.rows("hypothesis", { group: ref })) this.store.remove("hypothesis", r.id)
      this.dirty([ref])
    })
    return { reference: ref, duplicate: false }
  }
  update(source: string, input: unknown) {
    requireThat(/^[a-z][a-z0-9_-]{0,39}$/.test(source), "auth")
    const batch = delta.parse(input),
      cursor = "radar." + source,
      now = this.store.clock.now()
    return this.store.tx(() => {
      const head = this.store.get<{ cursor: string; digest: string }>("discovery-cursor", cursor)
      if (head?.cursor === batch.cursor) {
        requireThat(head.digest === key(batch), "conflict")
        return { cursor: head.cursor, duplicate: true }
      }
      requireThat(
        batch.previous === head?.cursor && !this.store.get("radar-offset", key(cursor, batch.cursor)),
        "conflict",
      )
      const edits: string[] = []
      for (const item of batch.entries) {
        const ref = key(this.owner, source, item.ref)
        requireThat(item.observed <= item.known && item.known <= now, "expired")
        if (item.kind === "check") requireThat(item.name.startsWith(source + ":"), "auth")
        if (item.kind === "fact" && item.opening)
          requireThat(source === "calendar" && item.opening.start > item.known, "auth")
        if (item.kind !== "remove")
          requireThat(item.expires > item.known && item.expires <= now + 90 * day, "expired")
        const shared = item.kind === "interest" || item.kind === "inventory" || item.kind === "availability"
        if (shared) bindSharedSource(this.store, source, ref, item)
        else if (item.kind !== "remove") requireThat(!this.store.get("shared-source", ref), "conflict")
        const prior = this.store.get<{ rev: number; digest: string; known: number; observed?: number }>(
          "radar-version",
          ref,
        )
        if (prior?.rev === item.rev) {
          requireThat(prior.digest === key(item), "conflict")
          continue
        }
        requireThat(!prior || (item.rev > prior.rev && item.known >= prior.known), "conflict")
        if (shared || this.store.get("shared-source", ref))
          requireThat(item.observed >= (prior?.observed ?? 0), "conflict")
        this.store.put("radar-version", ref, {
          rev: item.rev,
          digest: key(item),
          known: item.known,
          observed: item.observed,
        })
        this.store.remove("radar-fact", ref)
        edits.push(ref)
        if (item.kind === "check") {
          // A later failure (even if subsequently expired or removed) must
          // never revive a superseded availability reading.
          const alias = key(item.name, item.subject, item.scope, item.occasion)
          const latest = this.store.get<{ ref: string; observed: number; known: number; cleared: boolean }>(
            "radar-condition",
            alias,
          )
          if (latest) {
            if (
              latest.observed > item.observed ||
              (latest.observed === item.observed &&
                (latest.known > item.known ||
                  (latest.known === item.known &&
                    latest.ref !== ref &&
                    !latest.cleared &&
                    item.state === "yes")))
            )
              continue
            if (latest.ref !== ref) {
              this.store.remove("radar-fact", latest.ref)
              edits.push(latest.ref)
            }
          }
          this.store.put("radar-condition", alias, {
            ref,
            observed: item.observed,
            known: item.known,
            cleared: item.state === "yes",
          })
        }
        if (item.kind !== "remove" && item.expires > now)
          this.store.put(
            "radar-fact",
            ref,
            { source, item },
            { group: item.ref, due: item.expires, status: shared ? "shared" : "" },
          )
      }
      if (edits.length) {
        requireThat(this.store.rows("radar-fact", { limit: 2001 }).length <= 2000, "conflict")
        this.dirty(edits)
      }
      this.store.put("discovery-cursor", cursor, { cursor: batch.cursor, digest: key(batch) })
      this.store.add("radar-offset", key(cursor, batch.cursor), true, { due: now + 90 * day })
      return { cursor: batch.cursor, duplicate: false }
    })
  }
  async decision(input: unknown) {
    // The decision and pending memory entry are durable before network I/O.
    const result = this.signals.decision(input)
    this.stop()
    this.store.put("radar", "due", this.store.clock.now())
    const saved = await result
    const record = this.store.get<{ pass: { subject: string; scope: string; kind: string } }>(
      "owner-pass",
      saved.reference,
    )!.pass
    for (const row of this.store.rows<Target>("radar-goal", { group: record.subject })) {
      if (record.scope !== "*" && row.data.scope !== record.scope) continue
      this.store.remove("radar-offer", row.id)
      if (record.kind === "conditional" || record.kind === "reversal") {
        const old = this.store.get<{ at: number }>("idea-handled", row.id)
        const pass = this.signals.history(record.subject).find((p) => p.ref === saved.reference)!
        if (old && old.at < pass.observed) this.store.remove("idea-handled", row.id)
      }
    }
    this.store.put("radar", "due", this.store.clock.now())
    return saved
  }
  private pool() {
    const now = this.store.clock.now()
    const facts: Fact[] = [],
      labels = new Map<string, string>(),
      checks: { ref: string; item: z.infer<typeof verification> }[] = []
    const visible = new Map<string, boolean>()
    for (const {
      id,
      data: { source, item },
    } of this.store.rows<Row>("radar-fact")) {
      if (!visible.has(source)) visible.set(source, sourceAvailable(this.store, source))
      if (
        !visible.get(source) ||
        item.kind === "remove" ||
        item.expires <= now ||
        item.known > now ||
        item.observed > now
      )
        continue
      if (item.kind === "check") {
        checks.push({ ref: id, item })
        continue
      }
      if (item.kind !== "fact") continue
      labels.set(id, item.label)
      facts.push({ ...item, ref: id, source, owner: this.owner, domain: source, privateOnly: true })
    }
    return { facts, labels, checks }
  }
  private rules(goal: Target, pool: ReturnType<Radar["pool"]>) {
    const current = new Map<string, Signal>()
    for (const { ref, item } of pool.checks) {
      if (item.subject !== goal.id || item.scope !== goal.scope || item.occasion !== goal.occasion) continue
      const old = current.get(item.name)
      if (old && (old.observed > item.observed || (old.observed === item.observed && old.known > item.known)))
        continue
      // On an unresolved conflict the safer observation wins.
      if (
        old &&
        old.observed === item.observed &&
        old.known === item.known &&
        old.state !== "yes" &&
        item.state === "yes"
      )
        continue
      current.set(item.name, {
        condition: item.name,
        state: item.state,
        cleared: item.state === "yes",
        observed: item.observed,
        known: item.known,
        expires: item.expires,
        cost: item.cost,
        ref,
      })
    }
    const history = this.signals.history(goal.id),
      changes = [...current.values()]
    const rules: Search = {
      history,
      changes,
      version: key(goal.rev, changes, history),
      handled: (g) => !!this.store.get("idea-handled", identity(g)),
      checks: changes.map((x) => ({ name: x.condition, cost: x.cost, run: async () => x })),
      describe: async (_, facts) =>
        goal.title.replace(/[.?!]+$/, "") +
        ". " +
        joins(facts.map((f) => pool.labels.get(f.ref)!.replace(/[.?!]+$/, ""))) +
        ".",
    }
    return rules
  }
  private valid(row: Offer, g: Target, pool: ReturnType<Radar["pool"]>) {
    const now = this.store.clock.now(),
      c = row.idea
    if (
      g.held ||
      g.deadline <= now ||
      row.rev !== g.rev ||
      c.id !== identity(g) ||
      c.expires <= now ||
      !suggestion(c.idea)
    )
      return false
    const rules = this.rules(g, pool)
    if (rules.handled(g) || rules.version !== row.version) return false
    const d = disposition(rules.history, g.id, g.scope, g.occasion, rules.changes, now)
    if (
      (d.state !== "open" && d.state !== "reconsider") ||
      (d.state === "reconsider" && this.store.get("reconsidered", d.decision))
    )
      return false
    const verified = new Set([
      ...pool.facts.map((x) => x.ref),
      ...rules.changes.filter((x) => x.cleared).map((x) => x.ref),
    ])
    return (
      c.dependencies.every((ref) => verified.has(ref)) &&
      this.store.rows<Candidate>("hypothesis", { group: c.id }).some((x) => key(x.data) === key(c))
    )
  }
  async sweep(force = false) {
    if (this.running) return this.running
    const now = this.store.clock.now()
    if (!force && (this.store.get<number>("radar", "due") ?? Infinity) > now) return
    const task = new AbortController()
    this.controller = task
    this.running = this.scan(task.signal).finally(() => {
      this.controller = undefined
      this.running = undefined
    })
    return this.running
  }
  private async scan(signal: AbortSignal) {
    const now = this.store.clock.now()
    this.store.expire("radar-fact", now)
    this.store.expire("radar-goal", now)
    this.store.expire("discovery-progress", now)
    this.shared?.scan()
    const goals = this.store
      .rows<Target>("radar-goal")
      .map((r) => r.data)
      .filter((g) => !g.held)
    const selected = this.search.rotate(goals, Math.min(8, goals.length)) as Target[]
    const pool = this.pool()
    for (const [index, goal] of selected.entries()) {
      if (index > 0) await letForegroundRun()
      if (signal.aborted) return
      const rules = this.rules(goal, pool)
      const idea = await this.search.find(goal, pool.facts, rules, signal)
      if (signal.aborted) return
      if (idea)
        this.store.put(
          "radar-offer",
          idea.id,
          { idea, rev: goal.rev, version: rules.version },
          { due: idea.expires },
        )
      else this.store.remove("radar-offer", identity(goal))
    }
    if (!signal.aborted) {
      const remaining = goals.some((g) => this.search.pending(g))
      this.store.put(
        "radar",
        "due",
        now + (remaining ? 5000 : goals.length > selected.length ? minute : 10 * minute),
      )
    }
  }
  private claim(c: Candidate, run: Run) {
    const current = this.store.get<Claim>("radar-claim", c.id),
      ref = revisionOf(run)
    if (current && current.run !== ref && current.expires > this.store.clock.now()) return false
    this.store.put("radar-claim", c.id, { run: ref, digest: key(c), expires: c.expires }, { due: c.expires })
    return true
  }
  private opening(g: Target, c: Candidate) {
    if (!suggestion(c.idea)) return
    const plans = c.dependencies.flatMap((ref) => {
      const item = this.store.get<Row>("radar-fact", ref)?.item
      return item?.kind === "fact" && item.opening ? [item.opening] : []
    })
    if (!g.hold || plans.length !== 1) return
    const { start, end, subject, scope, occasion } = plans[0]
    if (
      subject !== g.id ||
      g.scope !== scope ||
      g.occasion !== occasion ||
      end - start !== g.hold.minutes * minute ||
      start <= this.store.clock.now()
    )
      return
    return { title: g.hold.title, start, end }
  }
  // A delivered suggestion cannot be pitched again. Its single private
  // calendar option may still be selected while all its original facts hold.
  currentOption(pick: Selected) {
    const now = this.store.clock.now()
    const option = this.store.get<Option>("radar-option", key(pick.source, pick.revision))
    if (
      !pick.offer ||
      !option ||
      option.until <= now ||
      pick.offer !== option.offer.idea.id ||
      key(option.plan) !== key(pick.choice)
    )
      return false
    const goal = this.store.get<Target>("radar-goal", pick.offer)
    if (!goal || goal.held || goal.rev !== option.offer.rev || goal.deadline <= now) return false
    const c = option.offer.idea
    const pool = this.pool(),
      rules = this.rules(goal, pool)
    const available = new Set([
      ...pool.facts.map((f) => f.ref),
      ...rules.changes.filter((f) => f.cleared).map((f) => f.ref),
    ])
    if (
      c.expires <= now ||
      !c.dependencies.every((ref) => available.has(ref)) ||
      rules.version !== option.offer.version ||
      key(this.opening(goal, c)) !== key(pick.choice)
    )
      return false
    if (this.store.get<{ state: string }>("idea-handled", pick.offer)?.state !== "offered") return false
    return this.store.rows<Candidate>("hypothesis", { group: pick.offer }).some((r) => key(r.data) === key(c))
  }
  // Ordinary discretionary ideas can fill a vacant goodnight slot. They
  // never compete with a queued decision or trigger an urgent interruption.
  goodnight(calendar: () => CalendarBinding | undefined, zone: string): NightSource {
    const store = this.store
    const ref = (id: string) => key(id, 1)
    const read = (id: string) => store.get<Option>("radar-option", ref(id))
    const sequence = () => store.get<number>("itinerary", "sequence") ?? 0
    const epoch = () => store.get<{ revision: number }>("read-epoch", "calendar")?.revision ?? 0
    const current = (id: string, option: Option | undefined) => {
      const binding = calendar()
      if (!option || !binding || option.target !== binding.target || option.until <= store.clock.now())
        return false
      const c = option.offer.idea
      const goal = store.get<Target>("radar-goal", c.id)
      if (!goal || key(this.opening(goal, c)) !== key(option.plan)) return false
      // Only an explicitly requested "later" may reopen a shown idea.
      if (store.get("idea-handled", c.id))
        return this.currentOption({
          source: id,
          revision: 1,
          offer: c.id,
          choice: option.plan,
          scope: "",
          digest: "",
        })
      const claim = store.get<Claim>("radar-claim", c.id)
      return claim?.run === ref(id) && claim.digest === key(c) && this.valid(option.offer, goal, this.pool())
    }
    return {
      refresh: async () => {
        if (calendar() && store.rows("radar-goal", { limit: 1 }).length) await this.sweep(true)
      },
      reserve: (attention) => {
        const binding = calendar()
        if (!binding) return
        const pool = this.pool(),
          now = store.clock.now()
        for (const { id, data } of store
          .rows<Offer>("radar-offer")
          .sort((a, b) => b.data.idea.score - a.data.idea.score)) {
          const goal = store.get<Target>("radar-goal", id),
            c = data.idea
          if (
            !goal?.hold ||
            goal.benefit < 6 ||
            c.score < 5 ||
            attention.muted(goal.id) ||
            !this.valid(data, goal, pool)
          )
            continue
          const plan = this.opening(goal, c)
          if (!plan || plan.start > now + 3 * day) continue
          const until = Math.min(plan.start, goal.deadline, c.expires)
          if (until < now + 10 * minute) continue
          const existing = store.get<Claim>("radar-claim", c.id)
          if (existing && existing.expires > now) continue
          const card = key("opening", id, data.rev, data.version, plan)
          const when = (date: number, full: boolean) =>
            new Intl.DateTimeFormat("en-US", {
              timeZone: zone,
              hour: "numeric",
              minute: "2-digit",
              ...(full ? { weekday: "short", month: "short", day: "numeric" } : { timeZoneName: "short" }),
            }).format(date)
          const d: Decision = {
            id: card,
            subject: goal.id,
            question:
              "Save " + when(plan.start, true) + " – " + when(plan.end, false) + " for “" + plan.title + "”?",
            recommendation: c.idea,
            reason: "The calendar is clear for those " + goal.hold.minutes + " minutes.",
            answer: "Reply “put it on my calendar” or “pass”.",
            searched: true,
            ready: true,
            needsOwner: true,
            opening: true,
            deadline: until,
            expires: until,
          }
          if (!attention.offer(d)) continue
          store.put("decision-expiry", card, true, { due: until + 14 * day })
          store.put("radar-claim", c.id, { run: ref(card), digest: key(c), expires: until }, { due: until })
          store.put(
            "radar-option",
            ref(card),
            { offer: data, plan, checked: 0, calendar: -1, until, target: binding.target },
            { due: until },
          )
          return d
        }
      },
      check: async (id) => {
        const option = read(id),
          binding = calendar()
        if (!option || !binding || !current(id, option)) return false
        const calendarRev = sequence(),
          localRev = epoch()
        const { start, end } = option.plan
        const cal = await bounded(3500, (signal) => binding.read(start, end, signal))
        const now = store.clock.now()
        if (
          !cal.complete ||
          !Number.isSafeInteger(cal.checked) ||
          cal.checked > now ||
          now - cal.checked >= minute ||
          cal.events.some(
            (e) =>
              !Number.isSafeInteger(e.start) ||
              !Number.isSafeInteger(e.end) ||
              e.start >= e.end ||
              (!e.transparent && e.start < end && e.end > start),
          ) ||
          sequence() !== calendarRev ||
          epoch() !== localRev ||
          !current(id, option)
        )
          return false
        store.put(
          "radar-option",
          ref(id),
          { ...option, checked: cal.checked, calendar: calendarRev, epoch: localRev },
          { due: option.until },
        )
        return true
      },
      current: (id) => {
        const o = read(id),
          now = store.clock.now()
        return (
          !!o &&
          o.calendar === sequence() &&
          o.epoch === epoch() &&
          o.checked <= now &&
          now - o.checked < minute &&
          current(id, o)
        )
      },
      finish: (id, dispatch, delivery) => {
        const option = read(id)
        if (!option) return
        const c = option.offer.idea
        if (store.get<Claim>("radar-claim", c.id)?.run === ref(id)) {
          if (delivery !== "absent") {
            if (current(id, option)) this.search.handled(c, "offered")
            else store.put("idea-handled", c.id, { state: "offered", at: store.clock.now() })
            store.remove("radar-offer", c.id)
          }
          store.remove("radar-claim", c.id)
        }
        if (delivery === "verified" && option.until > store.clock.now()) {
          const pick: Selected = {
            dispatch,
            source: id,
            revision: 1,
            offer: c.id,
            choice: option.plan,
            scope: key(option.target, dispatch),
            digest: key(id, dispatch, option.plan, c.id),
          }
          store.put("attention-choice", dispatch, pick, { due: option.until })
        }
      },
    }
  }
  private async withOpening(ctx: Context, binding: CalendarBinding, data: Offer, goal: Target) {
    const plan = this.opening(goal, data.idea)
    if (!plan) return
    const { run, runtime, turn, signal, fence } = ctx
    const now = this.store.clock.now()
    if (/right now/i.test(run.text) && plan.start > now + 90 * minute) return
    if (turn.at > now + minute || now - turn.at > 10 * minute) return
    if (
      /today/i.test(run.text) &&
      dateAt(plan.start, runtime.settings.profile.timeZone) !== dateAt(now, runtime.settings.profile.timeZone)
    )
      return
    const calendar = this.store.get<number>("itinerary", "sequence") ?? 0
    const cal = await bounded(3500, (s) => binding.read(plan.start, plan.end, s), signal).catch(
      () => undefined,
    )
    requireThat(runtime.inbox.current(fence) && !signal.aborted, "cancelled")
    const current = this.store.clock.now(),
      latestGoal = this.store.get<Target>("radar-goal", data.idea.id)
    if (
      calendar !== (this.store.get<number>("itinerary", "sequence") ?? 0) ||
      !cal?.complete ||
      cal.checked > current ||
      current - cal.checked >= minute ||
      !Number.isSafeInteger(cal.checked) ||
      cal.events.some((e) => !e.transparent && e.start < plan.end && e.end > plan.start) ||
      plan.start <= current ||
      !latestGoal ||
      !this.valid(data, latestGoal, this.pool()) ||
      !this.claim(data.idea, run)
    )
      return
    const fmt = (at: number, full = false) =>
      new Intl.DateTimeFormat("en-US", {
        timeZone: runtime.settings.profile.timeZone,
        ...(full ? ({ weekday: "short", month: "short", day: "numeric" } as const) : {}),
        hour: "numeric",
        minute: "2-digit",
        timeZoneName: "short",
      }).format(at)
    const text =
      data.idea.idea +
      "\n" +
      plan.title +
      " · " +
      fmt(plan.start, true) +
      " – " +
      fmt(plan.end) +
      ". I can put this on your private calendar."
    const until = Math.min(current + 10 * minute, plan.start, data.idea.expires)
    this.store.put(
      "radar-option",
      revisionOf(run),
      { offer: data, plan, checked: cal.checked, until, calendar },
      { due: until },
    )
    rememberOptions(ctx, binding.target, text, [plan], cal.checked, until, data.idea.id)
    return {
      text,
      evidence: [...data.idea.dependencies, key(plan, cal.checked)],
      private: true,
      offer: data.idea.id,
    }
  }
  async answer(ctx: Context, binding?: CalendarBinding): Promise<Outcome | undefined> {
    const { turn, run } = ctx
    const shared = sharedRequest(run.text)
    if (!shared && !asks.test(run.text.trim())) return
    if (
      !turn.direct ||
      turn.actor !== this.owner ||
      turn.audience !== "owner" ||
      !["discord", "t3"].includes(turn.source)
    )
      return { text: "Ask me privately for personal suggestions." }
    await this.sweep(true)
    if (ctx.signal.aborted || !ctx.runtime.inbox.current(ctx.fence)) return
    if (binding && this.shared && (shared || /right now|spare time|free time/i.test(run.text))) {
      const answer = await this.shared.answer(ctx, binding, shared?.event)
      if (answer || ctx.signal.aborted || !ctx.runtime.inbox.current(ctx.fence)) return answer
    }
    if (shared) return { text: "I couldn’t verify anything you can both fit in right now.", private: true }
    const pool = this.pool()
    let reads = 0
    for (const { id, data } of this.store
      .rows<Offer>("radar-offer")
      .sort((a, b) => b.data.idea.score - a.data.idea.score)) {
      const goal = this.store.get<Target>("radar-goal", id)
      if (!goal || !this.valid(data, goal, pool)) continue
      if (goal.hold) {
        if (!binding || reads >= 2) continue
        reads++
        const offer = await this.withOpening(ctx, binding, data, goal)
        if (offer) return offer
        continue
      }
      if (!this.claim(data.idea, run)) continue
      return { text: data.idea.idea, evidence: data.idea.dependencies, private: true, offer: id }
    }
    return { text: "I don’t see a new opportunity I can verify right now." }
  }
  eligible(run: Run) {
    if (run.payload?.sharedDetail) return this.shared?.eligible(run) === true
    const ref = run.outcome?.offer
    if (!ref) return true
    if (ref.startsWith("shared-")) return this.shared?.eligible(run) === true
    const claim = this.store.get<Claim>("radar-claim", ref),
      row = this.store.get<Offer>("radar-offer", ref),
      g = this.store.get<Target>("radar-goal", ref)
    if (g?.hold) {
      const option = this.store.get<Option>("radar-option", revisionOf(run))
      if (
        !option ||
        option.calendar !== (this.store.get<number>("itinerary", "sequence") ?? 0) ||
        option.until <= this.store.clock.now() ||
        option.checked + minute <= this.store.clock.now() ||
        key(option.offer) !== key(row)
      )
        return false
    }
    return !!(
      row &&
      g &&
      claim?.run === revisionOf(run) &&
      claim.digest === key(row.idea) &&
      this.valid(row, g, this.pool())
    )
  }
  delivered(run: Run) {
    const ref = run.outcome?.offer
    if (!ref) return
    if (ref.startsWith("shared-")) return this.shared?.delivered(run)
    const claim = this.store.get<Claim>("radar-claim", ref)
    if (claim?.run !== revisionOf(run)) return
    if (run.proof) {
      const row = this.store.get<Offer>("radar-offer", ref)
      if (row && this.eligible(run)) this.search.handled(row.idea, "offered")
      else this.store.put("idea-handled", ref, { state: "offered", at: this.store.clock.now() })
      this.store.remove("radar-offer", ref)
    }
    this.store.remove("radar-claim", ref)
  }
}
