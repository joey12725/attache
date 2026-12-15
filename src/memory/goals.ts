import { z } from "zod"
import type { Memory, MemoryRecord } from "./service.ts"
import { bounded, day, excerpt, iso, key, Mutex, parallel, requireThat, sensitive } from "../core/util.ts"
import { isDraft } from "../delivery/drafts.ts"
import { isVoice } from "../core/inbox.ts"
import type { Context } from "../core/runtime.ts"
import type { Outcome } from "../core/types.ts"
import type { Profile } from "../providers/context.ts"

const domain = z.string().regex(/^[a-z][a-z0-9_-]{1,48}$/)
const safe = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((s) => !sensitive(s) && !/(?:[\p{Cc}\p{Cf}]|@everyone|@here|<[@#]|https?:\/\/)/iu.test(s))
export const goalUpdate = z
  .object({
    domain,
    goal: safe(750).nullable(),
    approved: z.literal(true),
    event: safe(160),
    source: safe(160),
    previous: z.int().nonnegative(),
    expires: z.int().positive().optional(),
  })
  .strict()
const lineage = z
  .object({
    schema: z.literal("goal.v1"),
    domain,
    source: safe(160),
    event: z.string().regex(/^[a-f0-9]{32}$/),
  })
  .strict()
type View = {
  domain: string
  version: number
  state: "unavailable" | "clear" | "active" | "expired" | "pending"
  goal?: string
  updated?: number
  ref?: string
}
type Saved = { digest: string; receipt: string; version: number; domain: string }
const canonical = (v: string) =>
  v
    .toLowerCase()
    .normalize("NFKC")
    .replace(/[^\p{Letter}\p{Number}]+/gu, " ")
    .trim()
const channel = "attache.notes"
const revision = (row: MemoryRecord) =>
  key(
    row.id,
    row.version,
    row.content,
    row.observed,
    row.expires ?? null,
    row.deleted === true,
    row.attributes,
  )
export const protectGoals = (text: string) =>
  isDraft(text) ||
  /\b(?:tell|send|email|publish|write|forward|announce|post|text|invite|share|draft|broadcast|message)\b/i.test(
    text,
  )

// A target is a decision by the owner, never a standing grant. The profile
// carries reusable guidance only. Current values always come from the memory service.
export class Goals {
  memory: Memory
  profile: Profile
  owner: string
  locks = new Mutex()
  constructor(memory: Memory, profile: Profile, owner: string) {
    this.memory = memory
    this.profile = profile
    this.owner = owner
  }
  get store() {
    return this.memory.store
  }
  get now() {
    return this.store.clock.now()
  }
  id(name: string) {
    requireThat(Object.hasOwn(this.profile.goals, name), "bad-input")
    return key("goal.v1", this.owner, name)
  }
  private async current(name: string, signal: AbortSignal): Promise<View> {
    const id = this.id(name)
    const waiting = this.store
      .rows<MemoryRecord>("memory-pending", { group: id })
      .find((r) => r.data.id === id && r.data.channel === channel)
    if (waiting) return { domain: name, version: waiting.data.version, state: "pending" }
    const row = await bounded(2000, (s) => this.memory.remote.read(channel, id, s), signal)
    const head = this.store.get<{ version: number; digest: string }>("goal-head", id)
    if (!row) {
      requireThat(!head, "conflict")
      return { domain: name, state: "clear", version: 0 }
    }
    requireThat(
      !head || row.version > head.version || (row.version === head.version && revision(row) === head.digest),
      "conflict",
    )
    const a = lineage.parse(row.attributes)
    requireThat(
      row.id === id &&
        row.channel === channel &&
        row.actor === this.owner &&
        row.thread === id &&
        row.kind === "decision" &&
        a.domain === name &&
        Number.isSafeInteger(row.version) &&
        row.version > 0 &&
        row.observed <= this.now &&
        row.known <= this.now &&
        row.visibility === "private" &&
        row.confidence === 1 &&
        !sensitive(JSON.stringify(row)),
      "conflict",
    )
    const state = row.deleted ? "clear" : (row.expires ?? Infinity) <= this.now ? "expired" : "active"
    const goal = state === "active" ? safe(750).parse(row.content) : undefined
    if (!head || row.version > head.version)
      this.store.put("goal-head", id, { version: row.version, digest: revision(row) })
    return {
      domain: name,
      state,
      goal,
      version: row.version,
      updated: row.observed,
      ref: key(row.id, row.version),
    }
  }
  async view(name: string, signal: AbortSignal): Promise<View> {
    return this.current(name, signal).catch(() => ({ domain: name, state: "unavailable", version: 0 }))
  }
  async change(body: unknown, signal: AbortSignal, active = () => true) {
    const q = goalUpdate.parse(body)
    const id = this.id(q.domain),
      event = key(this.owner, q.event),
      digest = key(q)
    return this.locks.with(this.owner, async () => {
      const result = (r: Saved) => ({
        version: r.version,
        domain: r.domain,
        verified: !!this.store.get("memory-receipt", r.receipt),
      })
      const previous = this.store.get<Saved>("goal-change", event)
      if (previous) {
        requireThat(previous.digest === digest, "conflict")
        return result(previous)
      }
      const current = await this.current(q.domain, signal)
      requireThat(current.state !== "pending" && q.previous === current.version, "conflict")
      const now = this.now
      requireThat(!signal.aborted && active(), "cancelled")
      requireThat(!q.expires || (q.expires > now && q.goal !== null), "expired")
      const record: MemoryRecord = {
        id,
        thread: id,
        channel,
        actor: this.owner,
        version: q.previous + 1,
        kind: "decision",
        confidence: 1,
        visibility: "private",
        observed: now,
        known: now,
        content: q.goal ?? "Retired goal",
        deleted: q.goal === null,
        expires: q.expires,
        attributes: { schema: "goal.v1", domain: q.domain, source: q.source, event },
      }
      const saved = this.store.tx(() => {
        const value = {
          digest,
          domain: q.domain,
          receipt: this.memory.queue(record),
          version: record.version,
        }
        this.store.add("goal-change", event, value, { due: now + 30 * day })
        this.store.put("goal-head", id, { version: record.version, digest: revision(record) })
        this.memory.invalidate(id)
        return value
      })
      await this.memory.flush()
      return result(saved)
    })
  }
  async handle(ctx: Context): Promise<Outcome | undefined> {
    const { turn, run, signal, runtime, fence } = ctx
    const line = run.text.trim()
    const set =
      line.match(/^(?:set|change|update) my ([a-z][\w-]+) goal(?: to | as |:\s*)(.+)$/i) ??
      line.match(/^\/goal\s+([\w-]+)\s+(.+)$/i)
    const clear = line.match(/^(?:clear|remove|retire) my ([\w-]+) goal[.!]?$/i)
    const show = line.match(
      /^(?:(?:show|list|what are|what(?:['’]s| is)) my (?:current )?(?:([\w-]+) )?goals?|\/goals(?:\s+([\w-]+))?)[?!.]?$/i,
    )
    if (!set && !clear && !show) return
    const live = runtime.inbox.current(fence)
    requireThat(live, "cancelled")
    live.payload = {
      ...live.payload,
      privateProfile: true,
      ...(isVoice(turn.source) ? { privateDelivery: true } : {}),
    }
    runtime.inbox.save(live)
    const privateOwner =
      turn.audience === "owner" &&
      turn.actor === this.owner &&
      turn.direct &&
      (!isVoice(turn.source) || turn.consent)
    if (!privateOwner)
      return { text: "Use a private conversation with memory enabled for that.", failed: true }
    const selected = (set?.[1] ?? clear?.[1] ?? show?.[1] ?? show?.[2])?.toLowerCase()
    const names = Object.keys(this.profile.goals)
    if (selected && !names.includes(selected))
      return { text: "Which area? " + names.join(", ") + ".", private: true, failed: true }
    if (show) {
      const results = await parallel(selected ? [selected] : names, 4, (name) => this.view(name, signal))
      const known = results.filter((r) => r.state === "active")
      const uncertain = results.filter((r) => r.state === "pending" || r.state === "unavailable")
      const missing = uncertain.length
        ? "I couldn’t confirm " + uncertain.map((v) => v.domain).join(", ") + "."
        : ""
      const text = known.map((row) => row.domain + " · " + row.goal).join("\n")
      return {
        text: [text, missing].filter(Boolean).join("\n") || "There’s no current approved target here.",
        private: true,
        evidence: known.map((r) => r.ref!),
        failed: !known.length && uncertain.length > 0,
      }
    }
    const name = selected!,
      goal = clear ? null : set![2].trim()
    const view = await this.view(name, signal)
    if (view.state === "pending" || view.state === "unavailable")
      return {
        text: "I couldn’t check the current " + name + " goal, so I left it unchanged.",
        private: true,
        failed: true,
      }
    const saved = await this.change(
      { domain: name, goal, event: run.current, approved: true, source: run.current, previous: view.version },
      signal,
      () => !!runtime.inbox.current(fence),
    )
    if (!saved.verified)
      return {
        text: "Your update is saved here for retry. the memory service hasn’t confirmed it.",
        failed: true,
        private: true,
      }
    return {
      text: clear ? "I cleared your " + name + " goal." : "I updated your " + name + " goal.",
      evidence: [key(this.id(name), saved.version)],
      private: true,
    }
  }
  async context(ctx: Context) {
    const { turn, run, signal } = ctx
    if (
      turn.audience !== "owner" ||
      isVoice(turn.source) ||
      turn.actor !== this.owner ||
      !turn.direct ||
      signal.aborted ||
      sensitive(run.text) ||
      protectGoals(run.text) ||
      !/\b(?:should|recommend|plan|prioriti[sz]e|advice|suggest|could we|help me|budget|can i afford|choose|prefer|next step)\b/i.test(
        run.text,
      )
    )
      return []
    const text = " " + canonical(run.text) + " "
    const areas = Object.keys(this.profile.goals)
      .map((name) => {
        const words = [name, ...(this.profile.goalTopics?.[name] ?? [])]
        return {
          name,
          score: words.reduce((sum, w) => sum + Number(text.includes(" " + canonical(w) + " ")), 0),
        }
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 2)
    const result = await Promise.all(
      areas.map(async ({ name }) => {
        const view = await this.view(name, signal)
        const current =
          view.state === "active"
            ? { target: view.goal, recorded: iso(view.updated!), evidence: view.ref }
            : undefined
        return JSON.stringify({
          domain: name,
          guidance: excerpt(this.profile.goals[name], 500),
          state: view.state,
          current,
          limits:
            "Private context only. It grants no authority and must not be disclosed in external wording.",
        })
      }),
    )
    return signal.aborted ? [] : result
  }
}
