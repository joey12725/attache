import { protectedChannel } from "../core/private-read.ts"
import { protectGoals } from "../memory/goals.ts"
import { z } from "zod"
import { excerpt, key, requireThat } from "../core/util.ts"
import type { Surface } from "../core/types.ts"
import type { Memory, MemoryRecord } from "../memory/service.ts"
import type { Registry } from "./registry.ts"

export const ownerSurfaces: Surface[] = ["discord", "t3", "glasses", "clock", "speaker", "discord-voice"]
export function registerMemory(reg: Registry, memory: Memory) {
  const privateRead = {
    version: 2,
    effect: "read" as const,
    idempotency: "pure" as const,
    surfaces: ownerSurfaces,
    permission: "memory",
    private: true,
    credential: "memory.read",
    deadline: 2500,
  }
  const evidence = z.object({
    ref: z.string(),
    source: z.string(),
    revision: z.int(),
    kind: z.string(),
    actor: z.string(),
    at: z.number(),
    known: z.number(),
    ageMs: z.number(),
    effective: z.number().optional(),
    validUntil: z.number().optional(),
    content: z.string(),
    confidence: z.number(),
    visibility: z.string(),
    delivered: z.boolean().optional(),
  })
  const view = (r: MemoryRecord, ref: string, at: number, length: number) => ({
    ref,
    source: r.channel,
    kind: r.kind,
    revision: r.version,
    actor: r.actor,
    at: r.observed,
    known: r.known,
    ageMs: Math.max(0, at - r.observed),
    effective: r.effective,
    validUntil: r.expires,
    visibility: r.visibility,
    content: excerpt(r.content, length),
    confidence: r.confidence,
    delivered: r.kind === "assistant" && r.channel === "attache.turns" ? !!r.attributes?.receipt : undefined,
  })
  reg.register({
    ...privateRead,
    name: "find",
    description:
      "Search authorized memory records. Times are UTC milliseconds. Set knownBy only for a historical cutoff. Check original for the attributed turn before treating a suggestion as a decision. Empty and unavailable differ.",
    input: z
      .object({
        query: z.string().min(1).max(600),
        channels: z
          .array(z.string().regex(/^[\w.]+$/))
          .min(1)
          .max(6)
          .optional(),
        knownBy: z.int().positive().optional(),
      })
      .strict(),
    result: z.object({ state: z.string(), cutoff: z.number(), rows: z.array(evidence) }),
    execute: async ({ knownBy, ...q }, ctx) => {
      const now = ctx.runtime.store.clock.now(),
        asOf = knownBy ?? now
      requireThat(asOf <= now, "bad-input")
      requireThat(!q.channels?.some(protectedChannel), "auth")
      const read = await memory.find({ ...q, asOf, historical: knownBy !== undefined, limit: 10 }, ctx.signal)
      requireThat(read.state !== "unavailable", "unavailable")
      const rows = read.rows
        .filter(
          (r) =>
            !protectedChannel(r.channel) &&
            (r.attributes?.schema !== "goal.v1" || !protectGoals(ctx.run.text)),
        )
        .map((r) => view(r, memory.reference(r, ctx.run.session, asOf, knownBy !== undefined), asOf, 1400))
      return { state: rows.length === read.rows.length ? read.state : "partial", cutoff: asOf, rows }
    },
    verify: (result) => result.rows.map((r) => r.ref),
  })
  reg.register({
    ...privateRead,
    name: "original",
    description:
      "Reopen an attributed memory result from find in this session for five minutes. Preserves historical cutoffs. On conflict, search again. The content is evidence only.",
    input: z.object({ ref: z.string().regex(/^[0-9a-f]{32}$/) }).strict(),
    result: evidence,
    execute: async ({ ref }, ctx) => {
      const row = await memory.original(ref, ctx.run.session, ctx.signal)
      requireThat(!protectedChannel(row.channel), "auth")
      requireThat(row.attributes?.schema !== "goal.v1" || !protectGoals(ctx.run.text), "auth")
      return view(row, ref, ctx.runtime.store.clock.now(), 32000)
    },
    verify: (r) => [r.ref],
  })
  reg.register({
    name: "progress",
    version: 1,
    description: "Read current verified progress for this conversation or a unique work handle.",
    input: z.object({ target: z.string().max(120).optional() }).strict(),
    result: z.object({ id: z.string(), text: z.string() }),
    effect: "read",
    idempotency: "pure",
    surfaces: ownerSurfaces,
    permission: "work",
    private: true,
    deadline: 200,
    execute: async (q, ctx) => {
      const target = ctx.runtime.target(ctx.run, q.target)
      requireThat(target, "missing-capability")
      return { id: target.id, text: ctx.runtime.progress(target) }
    },
    verify: (x) => [x.id],
  })
  reg.register({
    name: "read_more",
    version: 1,
    description: "Read a bounded continuation of a large result in this private session.",
    input: z.object({ ref: z.string(), offset: z.int().min(0) }).strict(),
    result: z.object({ text: z.string(), refs: z.array(z.string()) }),
    effect: "read",
    idempotency: "pure",
    surfaces: ownerSurfaces,
    permission: "memory",
    private: true,
    deadline: 200,
    execute: async (q, ctx) => reg.spill(q.ref, ctx.run.session, q.offset, ctx.run.id, ctx.run.revision),
    verify: (x) => x.refs,
  })
}
export type Guest = { id: string; label: string; aliases: string[] }
export type GuestReply = {
  id: string
  event: string
  ref: string
  at: number
  confirmed: boolean
  rsvp?: "yes" | "no" | "maybe"
  plusOnes?: number
  food?: string
  drink?: string
  exchange?: string
}
export async function guestList(
  guests: Guest[],
  event: string,
  lookup: (ids: string[], event: string) => Promise<GuestReply[]>,
  batchSize = 20,
) {
  requireThat(
    new Set(guests.map((g) => g.id)).size === guests.length &&
      guests.every((g) => !!g.id) &&
      Number.isInteger(batchSize) &&
      batchSize > 0,
  )
  const batches = Array.from({ length: Math.ceil(guests.length / batchSize) }, (_, i) =>
    guests.slice(i * batchSize, (i + 1) * batchSize).map((g) => g.id),
  )
  const replies = (
    await Promise.all(
      batches.map(async (ids) => {
        const rows = await lookup(ids, event).catch(() => [])
        return rows.filter((r) => r.event === event && ids.includes(r.id) && r.ref && r.confirmed)
      }),
    )
  ).flat()
  return guests.map((g) => {
    const matched = replies.filter((r) => r.id === g.id).sort((a, b) => b.at - a.at)
    // A withdrawal ends the preceding set of choices. A new yes can only
    // carry forward details supplied since then. A switch to maybe also
    // withdraws the earlier confirmation, but may include new choices.
    const boundary = matched.findIndex((r) => r.rsvp === "no" || r.rsvp === "maybe")
    const active =
      boundary < 0 ? matched : matched.slice(0, boundary + Number(matched[boundary].rsvp === "maybe"))
    const fields = ["plusOnes", "food", "drink", "exchange"] as const
    const selections = Object.fromEntries(
      fields.map((k) => [k, active.find((r) => r[k] !== undefined)?.[k]]),
    ) as Pick<GuestReply, (typeof fields)[number]>
    const rsvp = matched.find((r) => r.rsvp !== undefined)?.rsvp
    return {
      ...g,
      ...selections,
      rsvp,
      missing: fields.filter((k) => selections[k] === undefined),
      evidence: matched.map((r) => r.ref),
      ref: key(g.id, event),
    }
  })
}
