import {
  activeCommitment,
  discardTaskIndex,
  headID,
  type Head,
  type Tracking,
  type IntakeRecord,
  type Closed,
} from "./commitment-state.ts"
import { confirmsTask } from "./task-selection.ts"
import type { Context, Runtime } from "../core/runtime.ts"
import type { Run } from "../core/types.ts"
import type { Memory } from "../memory/service.ts"
import { bounded, day, excerpt, hour, key, minute, redact, requireThat, sensitive } from "../core/util.ts"

export type Utterance = { text: string; speaker?: string; id?: string; at?: number }
type Recording = {
  session: string
  recorded: number
  known: number
  transcript: string | Array<Utterance | string> | { utterances: Utterance[] }
}
export function wave(recordings: Recording[], asOf: number, after = 0) {
  const seen = new Set<string>()
  const rows = []
  let count = 0
  for (const session of recordings.sort((a, b) => a.recorded - b.recorded)) {
    if (
      session.known > asOf ||
      session.recorded > asOf ||
      (session.recorded < after && session.known < after)
    )
      continue
    count++
    const data = session.transcript
    const parts = typeof data === "string" ? [data] : Array.isArray(data) ? data : data.utterances
    for (const [index, p] of parts.entries()) {
      const item = typeof p === "string" ? { text: p } : p
      const ref = key(session.session, item.id ?? index)
      if (!item.text?.trim() || seen.has(ref) || (item.at ?? 0) > asOf) continue
      rows.push({
        ref,
        session: session.session,
        observed: item.at ?? session.recorded,
        known: session.known,
        speaker: item.speaker,
        text: redact(item.text.trim()),
      })
      seen.add(ref)
    }
  }
  return { rows, investigate: count > 0 && rows.reduce((n, r) => n + r.text.length, 0) < 1000 }
}

export type Commitment = {
  ref: string
  version: number
  source: "wave" | "sms" | "mail" | "chat" | "voice"
  observed: number
  known: number
  principal: string
  actor: string
  counterparty: string
  action: string
  acceptance: string
  topic: string
  occasion: string
  waitingOn: string
  due?: number
  remind?: boolean
  confidence: number
  quoted?: boolean
  accepted: boolean
}
export type Resolution = {
  ref: string
  actor: string
  topic: string
  occasion: string
  observed: number
  known: number
  kind: "fulfilled" | "answered" | "cancelled"
  verified: boolean
}
export type ResolutionPort = (
  item: Commitment,
  signal: AbortSignal,
) => Promise<{ complete: boolean; through: number; rows: Resolution[] }>
export function isResolved(c: Commitment, lookup: Awaited<ReturnType<ResolutionPort>>) {
  return lookup.rows
    .filter(
      (r) =>
        r.verified &&
        r.ref &&
        r.topic === c.topic &&
        r.occasion === c.occasion &&
        r.observed >= c.observed &&
        r.known >= r.observed &&
        r.known <= lookup.through &&
        (r.actor === c.principal || r.actor === c.counterparty) &&
        (r.kind !== "answered" || r.actor === c.waitingOn),
    )
    .sort((a, b) => b.observed - a.observed)[0]
}

export class Intake {
  runtime: Runtime
  memory: Memory
  check: ResolutionPort
  current?: (c: Commitment) => boolean
  verifyAcceptance?: (c: Commitment, signal: AbortSignal) => Promise<boolean>
  async inspect(c: Commitment, signal: AbortSignal) {
    const checked = await this.check(c, signal)
    if (!checked.complete || !this.verifyAcceptance || (await this.verifyAcceptance(c, signal)))
      return checked
    return { complete: false, through: 0, rows: [] }
  }
  constructor(runtime: Runtime, memory: Memory, check: ResolutionPort) {
    this.runtime = runtime
    this.memory = memory
    this.check = check
  }
  add(c: Commitment) {
    const { store, settings } = this.runtime,
      now = store.clock.now()
    if (
      c.principal !== settings.profile.principalRef ||
      !Number.isSafeInteger(c.version) ||
      c.version < 1 ||
      !c.ref?.trim() ||
      !Number.isSafeInteger(c.known) ||
      !Number.isSafeInteger(c.observed) ||
      c.observed < 0 ||
      c.known > now ||
      c.observed > c.known ||
      sensitive(JSON.stringify(c))
    )
      return
    const id = key("obligation", c.principal, c.counterparty, c.topic, c.occasion)
    return store.tx(() => {
      const head = headID(c),
        old = store.get<Head>("intake-head", head),
        digest = key(c)
      if (old && old.version >= c.version)
        return !old.withdrawn && old.version === c.version && old.id === id && old.digest === digest
          ? id
          : undefined
      // The authenticated source can correct an attribution. Keep a fence
      // for that revision even if the original arrives after its withdrawal.
      if (
        c.actor !== c.principal ||
        !c.accepted ||
        c.quoted ||
        !c.acceptance?.trim() ||
        !c.topic?.trim() ||
        !c.occasion?.trim() ||
        !c.counterparty?.trim() ||
        !c.action?.trim() ||
        ![c.principal, c.counterparty].includes(c.waitingOn) ||
        !Number.isFinite(c.confidence) ||
        c.confidence < 0.9 ||
        c.confidence > 1
      ) {
        store.put("intake-head", head, {
          id: old?.id ?? id,
          version: c.version,
          digest,
          withdrawn: true,
        } satisfies Head)
        if (old && !old.withdrawn) this.hold(old.id, head)
        return
      }
      if (old && old.id !== id) this.hold(old.id, head)
      store.put("intake-head", head, { id, version: c.version, digest } satisfies Head)
      const previous = store.get<IntakeRecord>("intake", id)
      // A copy that arrives through a different channel after closure
      // cannot reopen a promise made before the verified resolution.
      if (previous?.resolution && previous.resolution.observed >= c.observed) return id
      const prior = previous?.resolution ? undefined : previous
      const refs = [...new Set([...(prior?.refs ?? []), c.ref])]
      const replace =
        !prior ||
        c.observed > prior.item.observed ||
        (headID(prior.item) === head && c.version > prior.item.version)
      const item = replace ? c : prior.item
      store.put(
        "intake",
        id,
        {
          item,
          refs,
          reminded: prior?.item.due === item.due ? prior?.reminded : undefined,
          generation: (previous?.generation ?? 0) + 1,
          afterResolution: previous?.resolution?.observed ?? prior?.afterResolution,
          revision: !replace ? prior?.revision : undefined,
        } satisfies Tracking,
        { status: "pending", due: now },
      )
      return id
    })
  }
  async confirm(id: string, ctx: Context) {
    const run = this.runtime.inbox.get(id)
    const item = run && activeCommitment(this.runtime.store, run)?.item
    requireThat(
      item &&
        run?.intent === "obligation" &&
        run.state === "waiting" &&
        ctx.runtime === this.runtime &&
        ctx.runtime.inbox.current(ctx.fence) &&
        ctx.turn.actor === item.principal &&
        ctx.turn.direct &&
        ctx.turn.audience === "owner" &&
        this.current?.(item) !== false &&
        ctx.turn.at >= item.known &&
        !ctx.turn.media.length &&
        ctx.turn.text.trim() === ctx.run.text.trim() &&
        ctx.turn.at <= this.runtime.store.clock.now() &&
        run.plane?.key &&
        (ctx.turn.text.toUpperCase().includes(run.plane.key) ||
          confirmsTask(ctx, run.plane.key, run.plane.id)),
      "auth",
    )
    if (this.verifyAcceptance) {
      const live = await bounded(3000, (s) => this.verifyAcceptance!(item, s), ctx.signal)
      requireThat(
        live &&
          !ctx.signal.aborted &&
          ctx.runtime.inbox.current(ctx.fence) &&
          key(activeCommitment(this.runtime.store, run)?.item) === key(item),
        "conflict",
      )
    }
    return this.reconcile(id, {
      actor: item.principal,
      verified: true,
      kind: "fulfilled",
      ref: ctx.run.current,
      observed: ctx.turn.at,
      known: this.runtime.store.clock.now(),
      topic: item.topic,
      occasion: item.occasion,
    })
  }
  async reconcile(id: string, explicit?: Resolution) {
    const { runtime: rt } = this,
      { store, inbox, plane } = rt
    const data = store.get<IntakeRecord>("intake", id)
    if (!data || data.resolution) return
    const { item: c } = data
    const valid = () => {
      const head = store.get<Head>("intake-head", headID(c))
      return (
        head &&
        !head.withdrawn &&
        head.id === id &&
        head.version === c.version &&
        head.digest === key(c) &&
        this.current?.(c) !== false
      )
    }
    if (!valid()) {
      this.hold(id, headID(c))
      return
    }
    const lookup = explicit
      ? { complete: true, through: store.clock.now(), rows: [explicit] }
      : await bounded(3000, (s) => this.inspect(c, s)).catch(() => undefined)
    const now = store.clock.now()
    if (key(store.get("intake", id)) !== key(data)) return
    if (!valid()) {
      this.hold(id, headID(c))
      return
    }
    if (
      !lookup?.complete ||
      lookup.through > now ||
      now - lookup.through > 5 * minute ||
      lookup.through < c.known
    ) {
      store.put("intake", id, { ...data, revision: undefined }, { status: "pending", due: now + 5 * minute })
      return
    }
    const resolved = isResolved(c, lookup)
    const existing = inbox.get(id)
    if (existing?.state === "cancelled" && data.afterResolution === undefined) {
      this.hold(id, headID(c))
      return
    }
    const due = c.due ?? now + day
    const next = Math.min(now + 6 * hour, due > now ? due : Infinity)
    const prior = store.get<{ ref: string; version: number; source: string }>("obligation-source", id)
    const changed = prior?.source !== c.source || prior.ref !== c.ref || prior.version !== c.version
    const rev = (existing?.revision ?? 0) + (changed || resolved ? 1 : 0)
    const run: Run = {
      id,
      media: [],
      revision: rev,
      source: c.ref,
      current: c.ref,
      focus: id,
      session: id,
      created: c.observed,
      updated: now,
      attempt: 0,
      generation: 0,
      origin: {
        installation: rt.settings.installation,
        principal: c.principal,
        surface: c.source === "wave" ? "wave" : "event",
        venue: c.source,
        message: c.ref,
        audience: "owner",
      },
      text: excerpt(c.action + " — “" + c.acceptance + "”", 1000),
      deadline: c.due,
      plane: existing?.plane,
      intent: "obligation",
      state: resolved ? (resolved.kind === "cancelled" ? "cancelled" : "done") : "waiting",
      proof: resolved?.ref,
      progress: resolved ? "Resolution verified" : "Accepted commitment",
      due: resolved ? undefined : next,
      remaining: resolved ? "" : "Waiting on " + c.waitingOn,
    }
    // The source and Plane retain their own receipts. The reader only
    // needs a cutoff and a digest after closing, including when the promise
    // was already fulfilled before any local task was necessary.
    const saved: Tracking | Closed = resolved
      ? {
          generation: data.generation ?? 1,
          resolution: { observed: resolved.observed, kind: resolved.kind, receipt: key(resolved) },
        }
      : { ...data, revision: rev }
    const notify = !resolved && c.remind && c.due && c.due <= now && !data.reminded
    store.tx(() => {
      store.put(
        "intake",
        id,
        saved,
        // Keep a due notice runnable until a real receiving-side proof is
        // saved. This transaction may be the last step before a process loss.
        { status: resolved ? "closed" : "pending", due: notify ? now : next },
      )
      if (!existing && resolved) return
      if (changed || resolved) discardTaskIndex(store)
      store.put("obligation-source", id, { ref: c.ref, version: c.version, source: c.source })
      inbox.save(run)
      plane.stage(run)
      if (changed || resolved)
        this.memory.queue({
          id,
          version: rev,
          kind: "obligation",
          channel: "attache.obligations",
          thread: id,
          actor: c.actor,
          content: run.text,
          confidence: c.confidence,
          visibility: "private",
          observed: c.observed,
          known: now,
          attributes: {
            refs: data.refs,
            waitingOn: c.waitingOn,
            counterparty: c.counterparty,
            due: c.due,
            resolution: resolved?.ref,
            plane: run.plane?.key,
          },
        })
    })
    if (!existing && resolved) return
    if (notify) {
      const group = rt.outbox.stage({
        ref: run.id,
        revision: run.revision,
        origin: rt.privateOrigin(run),
        text: c.action,
        kind: "notice",
      })
      const eligible = () =>
        key(store.get("intake", id)) === key(saved) &&
        !!activeCommitment(store, run) &&
        store.clock.now() - lookup.through <= 5 * minute &&
        this.current?.(c) !== false
      // A prior send fenced before submission can be resumed *only* after a
      // new complete check. Keep the same message ID and reconcile any attempt.
      if (eligible())
        for (const letter of rt.outbox.letters(group)) {
          if (letter.state === "stale" && letter.message.ref === id && letter.message.revision === rev)
            rt.outbox.save({ ...letter, state: "ready" })
        }
      const sent = await rt.outbox.flush(group, (m) => rt.eligible(m) && eligible())
      if (inbox.get(id)?.revision === rev && key(store.get("intake", id)) === key(saved))
        store.put(
          "intake",
          id,
          { ...saved, reminded: sent === "delivered" },
          { status: "pending", due: sent === "delivered" ? next : now + minute },
        )
    }
    await plane.flush(id)
    return run
  }
  async poll() {
    const { store } = this.runtime
    for (const r of store.rows("intake", { status: "pending", due: store.clock.now(), limit: 50 }))
      await this.reconcile(r.id)
  }
  private hold(id: string, source: string) {
    const { store } = this.runtime
    const row = store.get<IntakeRecord>("intake", id)
    if (!row || row.resolution || headID(row.item) !== source) return
    store.put(
      "intake",
      id,
      { ...row, generation: (row.generation ?? 0) + 1, revision: undefined },
      { status: "held" },
    )
    discardTaskIndex(store)
  }
  invalidate(id: string) {
    const { store } = this.runtime,
      row = store.get<IntakeRecord>("intake", id)
    requireThat(row, "bad-input")
    if (!row.resolution)
      store.put(
        "intake",
        id,
        { ...row, generation: (row.generation ?? 0) + 1, revision: undefined },
        { status: "pending", due: store.clock.now() },
      )
  }
}
