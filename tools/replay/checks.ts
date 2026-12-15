import { z } from "zod"
import { readPrivate } from "../../src/ops/site.ts"
import { requireThat, sensitive } from "../../src/core/util.ts"
import type { DeviceState } from "../../src/surfaces/home.ts"
import type { CalendarItem } from "../../src/surfaces/lookups.ts"
import type { MemoryRecord } from "../../src/memory/service.ts"
import type { Operation } from "../../src/work/authority.ts"
import type { Delivery, Message } from "../../src/core/types.ts"
import { quietClose } from "./observe.ts"
import type { System, Source } from "./observe.ts"
import { supervision, type Row } from "./timeline.ts"

const text = z.string().min(1).max(6000)
const epoch = z.int().positive()
const name = z.string().min(1).max(72)
const check = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("answer"),
      source: name,
      contains: text,
      by: epoch.optional(),
      after: epoch.optional(),
      excludes: text.optional(),
      audience: z.enum(["owner", "shared"]).optional(),
    })
    .strict(),
  z.object({ kind: z.literal("quiet"), source: name, reason: z.enum(["cancelled", "no-match"]) }).strict(),
  z.object({ kind: z.literal("grocery"), label: text, done: z.boolean() }).strict(),
  z.object({ kind: z.literal("artifact"), source: name, contains: text, excludes: text.optional() }).strict(),
  z
    .object({
      kind: z.literal("memory"),
      type: z.enum(["note", "decision"]),
      contains: text,
      version: z.int().positive(),
    })
    .strict(),
  z.object({ kind: z.literal("message"), chat: text, body: text }).strict(),
  z.object({ kind: z.literal("calendar"), title: text, start: epoch, end: epoch }).strict(),
  z
    .object({
      kind: z.literal("device"),
      id: name,
      field: z.enum(["on", "volume", "playing", "playlist"]),
      value: z.union([z.boolean(), z.number(), text]),
    })
    .strict(),
  z
    .object({
      kind: z.literal("count"),
      bucket: z.enum([
        "private-text",
        "private-calendar",
        "device-write",
        "alarm",
        "issues",
        "calendar-removal",
        "library",
      ]),
      value: z.int().nonnegative(),
    })
    .strict(),
])
export type Check = z.infer<typeof check>
export function readChecks(path: string) {
  const checks = z.array(check).min(1).max(4000).parse(readPrivate(path))
  requireThat(!sensitive(JSON.stringify(checks)), "auth")
  for (const c of checks)
    if (c.kind === "answer" && c.after && c.by) requireThat(c.after <= c.by, "bad-input")
  return checks
}

// Invoked only when the last simulated turn and its observation horizon have
// finished. The worker and provider never receive this file or its contents.
export function checkDestinations(f: System, rows: Row[], sources: Source[], checks: Check[]) {
  const db = f.world.db
  const source = (name: string) => {
    const ordinal = rows.findIndex((r) => r.kind === "owner" && r.name === name && !supervision(r))
    return sources.find((s) => s.ordinal === ordinal && !s.management)
  }
  const match = (c: Check) => {
    switch (c.kind) {
      case "quiet": {
        const target = source(c.source)
        const r = target && f.app.inbox.get(target.request)
        return (
          !!r &&
          target?.revision === r.revision &&
          (c.reason === "cancelled" ? r.state === "cancelled" : quietClose(r, f.store.clock.now())) &&
          !db
            .rows<{ message: Message }>("delivered", { group: r.id })
            .some((x) => x.data.message.revision === r.revision && x.data.message.kind === "answer")
        )
      }
      case "grocery": {
        const rows = db
          .get<{ label: string; done: boolean }[]>("fixture", "grocery")
          ?.filter((r) => r.label.toLowerCase() === c.label.toLowerCase())
        return rows?.length === 1 && rows[0].done === c.done
      }
      case "answer": {
        const target = source(c.source)
        if (!target) return false
        const parts = db
          .rows<{ message: Message; delivery: Delivery }>("delivered", { group: target.request })
          .map((r) => r.data)
          .filter((x) => x.message.kind === "answer" && x.message.revision === target.revision)
        const value = parts.map((x) => x.message.text).join("")
        return (
          parts.length > 0 &&
          parts.every(
            (x) =>
              (!c.after || x.delivery.at >= c.after) &&
              (!c.by || x.delivery.at <= c.by) &&
              (!c.audience || x.message.origin.audience === c.audience),
          ) &&
          value.includes(c.contains) &&
          (!c.excludes || !value.includes(c.excludes))
        )
      }
      case "artifact": {
        const target = source(c.source)
        const ticket =
          target &&
          f.world.board
            .items()
            .find((t) => t.issue.request === target.request && t.issue.revision === target.revision)
        const url = ticket?.projection.result
        const data = url && db.get<string>("artifacts", url)
        return !!data && data.includes(c.contains) && (!c.excludes || !data.includes(c.excludes))
      }
      case "memory":
        return (
          db
            .rows<MemoryRecord>("memory")
            .filter(
              ({ data: r }) =>
                !r.deleted &&
                r.visibility === "private" &&
                r.kind === c.type &&
                r.version === c.version &&
                r.content.includes(c.contains),
            ).length === 1
        )
      case "message":
        return (
          db
            .rows<{ op: Operation }>("private-text")
            .filter(
              ({ data: { op } }) =>
                op.action === "direct-text" && op.target === c.chat && op.args.text === c.body,
            ).length === 1
        )
      case "calendar":
        return (
          db
            .rows<CalendarItem>("private-calendar")
            .filter(
              ({ data: r }) =>
                r.title === c.title &&
                r.account === "assistant" &&
                r.confirmed &&
                r.start === c.start &&
                r.end === c.end,
            ).length === 1
        )
      case "device":
        return db.get<DeviceState>("devices", c.id)?.[c.field] === c.value
      case "count":
        return db.rows(c.bucket).length === c.value
    }
  }
  return checks.flatMap((c, i) => (match(c) ? [] : [i + 1]))
}

export function exampleChecks(): Check[] {
  return [
    { kind: "answer", source: "convert", contains: "5.59", audience: "owner" },
    { kind: "artifact", source: "correction", contains: "<h1>Sunday.", excludes: "<h1>Saturday." },
    { kind: "device", id: "bedroom_lamp", field: "on", value: false },
    { kind: "device", id: "bedroom_ceiling", field: "on", value: false },
    { kind: "device", id: "living_room_lamp", field: "on", value: true },
    { kind: "count", bucket: "device-write", value: 2 },
    { kind: "message", chat: "synthetic", body: "I can bring the folding table." },
    { kind: "count", bucket: "private-text", value: 1 },
    { kind: "memory", type: "note", version: 1, contains: "folding table is in the garage" },
    { kind: "answer", source: "lookup", contains: "garage" },
    { kind: "memory", type: "decision", version: 2, contains: "small potluck in April" },
    { kind: "answer", source: "verify", contains: "small potluck in April" },
    { kind: "count", bucket: "private-calendar", value: 1 },
    {
      kind: "calendar",
      title: "a hike",
      start: Date.parse("2026-12-19T16:00:00Z"),
      end: Date.parse("2026-12-19T16:45:00Z"),
    },
    {
      kind: "answer",
      source: "promise",
      contains: "take the folding table",
      by: Date.parse("2026-12-19T17:00:59Z"),
      audience: "owner",
    },
    { kind: "count", bucket: "issues", value: 2 },
    { kind: "answer", source: "pantry", contains: "Limes, Oats" },
    { kind: "answer", source: "remaining", contains: "2 left" },
  ]
}
