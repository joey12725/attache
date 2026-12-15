import { Inbox, revisionOf, type SourceRecord } from "../core/inbox.ts"
import type { Busy, Capability, Grant, Observed, Run, Turn } from "../core/types.ts"
import {
  bounded,
  canonical,
  day,
  failure,
  iso,
  key,
  Mutex,
  requireThat,
  sensitive,
  token,
} from "../core/util.ts"

export type Operation = {
  capability: Capability
  action: string
  target: string
  args: Record<string, unknown>
}
export type Proposal = {
  id: string
  scope: Operation
  run: string
  revision: number
  focus: string
  expires: number
  summary: string
  asked: boolean
}
export type Proof = {
  key: string
  target: string
  state: "applied" | "delivered" | "complete" | "queued" | "accepted" | "partial"
  ref: string
  at: number
}
export type Effect = {
  id: string
  scope: Operation
  run: string
  revision: number
  grant: string
  retired?: string
  state: "reserved" | "submitted" | "ambiguous" | "verified" | "failed" | "cancelled"
  proof?: Proof
  reason?: string
}
export interface Committer {
  commit(
    id: string,
    op: Operation,
    grant: Grant,
    signal: AbortSignal,
    eligible?: () => boolean,
    beforeDispatch?: (signal: AbortSignal) => Promise<void>,
  ): Promise<void>
  reconcile(id: string, op: Operation, signal: AbortSignal): Promise<Observed<Proof>>
}
const standing: Partial<Record<Capability, string[]>> = {
  device: [
    "light",
    "tv",
    "volume",
    "pause",
    "play",
    "resume",
    "skip",
    "previous",
    "mute",
    "unmute",
    "scene",
    "alarm",
    "timer",
    "display",
    "vc",
  ],
  "internal-write": ["plane", "media-add", "remember", "calendar-inferred", "save", "reminder"],
}
export const operationDigest = (op: Operation) => key(op.capability, op.action, op.target, op.args)
function mayGrant(t: Turn | undefined) {
  return t?.direct && !/^(?:>|["“]|forwarded\b|quoted\b|(?:he|she|they) said\b)/i.test(t.text)
}

// These constructors are called only by trusted intent handlers. Model tool
// arguments and untrusted messages never reach a grant constructor directly.
export class Authority {
  inbox: Inbox
  locks = new Mutex()
  constructor(inbox: Inbox) {
    this.inbox = inbox
  }
  issue(run: Run, op: Operation, basis: "explicit" | "standing", source: string, expiresAt?: number) {
    // Only the intent that was actually authenticated may authorize the action.
    // The separate approval path checks and consumes a single concrete offer.
    requireThat(source === run.current, "auth")
    return this.mint(run, op, basis, source, expiresAt)
  }
  private ownerSource(source: string) {
    const record = this.inbox.store.get<SourceRecord>("inbox", source)
    const author = record && this.inbox.get(record.request)
    requireThat(
      record &&
        author &&
        record.revision === author.revision &&
        author.current === source &&
        author.state !== "cancelled" &&
        mayGrant(record.turn) &&
        record.turn.actor === this.inbox.settings.profile.principalRef,
      "auth",
    )
    return record.turn
  }
  private mint(run: Run, op: Operation, basis: "explicit" | "standing", source: string, expiresAt?: number) {
    const now = this.inbox.store.clock.now()
    const origin = this.ownerSource(source)
    if (["communicate", "spend", "publish", "delete", "disclose"].includes(op.capability))
      requireThat(origin.audience === "owner" && basis === "explicit", "auth")
    requireThat(!sensitive(canonical(op)) && op.capability !== "host", "auth")
    const active = this.inbox.get(run.id)
    requireThat(
      active?.revision === run.revision &&
        active.current === run.current &&
        !["done", "failed", "cancelled"].includes(active.state),
      "cancelled",
    )
    if (basis === "standing") requireThat(standing[op.capability]?.includes(op.action), "auth")
    const digest = operationDigest(op),
      id = key(revisionOf(run), source, digest, basis)
    const grant: Grant = {
      id,
      basis,
      source: {
        ref: source,
        revision: String(origin.revision),
        observedAt: iso(origin.at),
        knownAt: iso(now),
        actor: origin.actor,
        source: origin.source,
        visibility: "private",
      },
      principal: origin.actor,
      operation: op.capability,
      resource: op.target,
      argumentsDigest: digest,
      expiresAt: expiresAt === undefined ? undefined : iso(expiresAt),
    }
    this.inbox.store.add("grant", id, grant, { group: revisionOf(run), due: expiresAt })
    return id
  }
  propose(run: Run, scope: Operation, summary: string, until?: number) {
    const store = this.inbox.store
    const expires = Math.min(
      until ?? Infinity,
      store.clock.now() + this.inbox.settings.work.needsOwnerDays * day,
    )
    requireThat(
      !sensitive(summary + canonical(scope)) && summary.trim().length > 0 && expires > store.clock.now(),
    )
    const p: Proposal = {
      id: token(),
      scope,
      summary,
      run: run.id,
      revision: run.revision,
      focus: run.focus,
      expires,
      asked: false,
    }
    store.add("decision", p.id, p, { group: revisionOf(run), due: expires, status: "pending" })
    return p
  }
  markAsked(id: string) {
    const p = this.inbox.store.get<Proposal>("decision", id)
    requireThat(p, "conflict")
    p.asked = true
    this.inbox.store.put("decision", id, p, {
      group: key(p.run, p.revision),
      due: p.expires,
      status: "pending",
    })
  }
  approve(reply: Run, id?: string) {
    const store = this.inbox.store,
      t = this.inbox.source(reply)
    requireThat(mayGrant(t) && /^(?:yes|yep|do it|go ahead|confirm|approved)[.!]?$/i.test(t!.text), "auth")
    return store.tx(() => {
      const options = store
        .rows<Proposal>("decision", { status: "pending" })
        .map((x) => x.data)
        .filter(
          (p) => p.asked && p.focus === reply.focus && p.expires > store.clock.now() && (!id || p.id === id),
        )
      requireThat(options.length === 1, "conflict", "Which offer do you mean?")
      const p = options[0],
        r = this.inbox.get(p.run)
      requireThat(r?.revision === p.revision && r.state === "needs-owner" && r.decision === p.id, "cancelled")
      requireThat(
        reply.session === r.session &&
          reply.created >= r.created &&
          t!.at <= store.clock.now() + 60_000 &&
          store.add("approved-source", reply.current, p.id, { due: p.expires + day }),
        "conflict",
      )
      const grant = this.mint(r, p.scope, "explicit", reply.current, p.expires)
      store.remove("decision", p.id)
      return { run: r, grant, scope: p.scope }
    })
  }
  resolve(fence: Busy, op: Operation, id: string) {
    const store = this.inbox.store
    requireThat(this.inbox.current(fence), "cancelled")
    const grant = store.get<Grant>("grant", id)
    requireThat(
      grant &&
        grant.principal === this.inbox.settings.profile.principalRef &&
        grant.argumentsDigest === operationDigest(op) &&
        grant.operation === op.capability &&
        grant.resource === op.target &&
        !grant.revokedAt &&
        (!grant.expiresAt || Date.parse(grant.expiresAt) > store.clock.now()) &&
        id === key(key(fence.request, fence.revision), grant.source.ref, operationDigest(op), grant.basis),
      "auth",
    )
    this.ownerSource(grant.source.ref)
    return grant
  }
  async execute(
    fence: Busy,
    op: Operation,
    grantId: string,
    adapter: Committer,
    signal?: AbortSignal,
    logicalPart = "main",
  ) {
    const store = this.inbox.store
    return this.locks.with(op.target, async () => {
      const grant = this.resolve(fence, op, grantId)
      // A correction can change the turn revision without changing the original
      // commitment. Carry the original operation key across that revision.
      const id = key(fence.request, logicalPart, operationDigest(op))
      const save = (e: Effect) => {
        store.put("effect", id, e, { group: fence.request, status: e.state })
        return e
      }
      let e = store.get<Effect>("effect", id)
      if (e?.state === "verified" || e?.state === "failed" || e?.state === "cancelled") return e
      for (const row of store.rows<Effect>("effect", { group: fence.request })) {
        if (row.id === id) continue
        const old = row.data
        if (
          (old.state === "ambiguous" || old.state === "submitted") &&
          (old.revision !== fence.revision || old.scope.target === op.target)
        )
          requireThat(false, "unknown", "Prior effect needs reconciliation")
        if (
          old.state === "verified" &&
          old.revision !== fence.revision &&
          ["communicate", "spend", "publish", "delete"].includes(old.scope.capability)
        )
          requireThat(false, "conflict", "The earlier action already went through.")
      }
      if (!e)
        e = save({
          id,
          scope: op,
          run: fence.request,
          revision: fence.revision,
          grant: grant.id,
          state: "reserved",
        })
      if (e.state === "reserved") {
        requireThat(!signal?.aborted, "cancelled")
        this.resolve(fence, op, grantId)
        e.state = "submitted"
        save(e)
        // An adapter may wait on a remote read or authentication. Check the
        // durable grant and generation again after that wait, at dispatch.
        const eligible = () => {
          if (signal?.aborted) return false
          try {
            this.resolve(fence, op, grantId)
            return store.get<Effect>("effect", id)?.state === "submitted"
          } catch {
            return false
          }
        }
        try {
          await bounded(
            op.action === "print" ? 21 * 60_000 : 10_000,
            (s) => adapter.commit(id, op, grant, s, eligible),
            signal,
          )
        } catch (err) {
          const code = failure(err, "unknown")
          if (["auth", "bad-input", "missing-capability", "expired"].includes(code)) {
            e.state = "failed"
            e.reason = code
            return save(e)
          }
        }
      }
      return this.reconcile(e, adapter)
    })
  }
  async reconcile(effect: Effect, adapter: Committer) {
    const store = this.inbox.store,
      e = { ...effect }
    let proof: Observed<Proof>
    try {
      proof = await bounded(5_000, (s) => adapter.reconcile(e.id, e.scope, s))
    } catch {
      proof = "unknown"
    }
    if (
      typeof proof !== "string" &&
      proof.key === e.id &&
      proof.target === e.scope.target &&
      proof.ref &&
      Number.isFinite(proof.at) &&
      proof.at >= 0 &&
      proof.at <= store.clock.now() + 60_000 &&
      !sensitive(proof.ref) &&
      (e.scope.action !== "print" || ["applied", "complete"].includes(proof.state)) &&
      ["applied", "delivered", "complete", "accepted"].includes(proof.state)
    ) {
      e.state = "verified"
      e.proof = proof
    } else if (proof === "absent") {
      e.state = "failed"
      e.reason = "No matching result"
    } else {
      e.state = "ambiguous"
      if (typeof proof !== "string") e.proof = proof
    }
    return store.tx(() => {
      const prior = store.get<Effect>("effect", e.id)
      if (prior && ["verified", "failed", "cancelled"].includes(prior.state)) return prior
      store.put("effect", e.id, e, { group: e.run, status: e.state })
      return e
    })
  }
}
