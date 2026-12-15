import { openSync, fstatSync, readFileSync, closeSync, constants, realpathSync } from "node:fs"
import { z } from "zod"
import { mediaSearch } from "../../src/work/library.ts"
import { day, requireThat, sensitive } from "../../src/core/util.ts"

const at = z.int().min(1).max(8_640_000_000_000_000)
const name = z.string().regex(/^[a-zA-Z0-9_.-]{1,72}$/)
const removable = ["chase", "redundant-approval", "repeated-preference", "check-source"] as const
const purpose = z.enum(["request", "information", "change", "permission", ...removable])
const say = z
  .object({
    kind: z.literal("owner"),
    at,
    name,
    purpose,
    text: z.string().trim().min(1).max(6000),
    conversation: name,
    surface: z.enum(["dm", "shared", "speaker", "glasses"]).default("dm"),
    room: z.enum(["Bedroom", "Living room", "Kitchen"]).optional(),
    edit: name.optional(),
    reply: name.optional(),
  })
  .strict()
const item = z.discriminatedUnion("kind", [
  say,
  z.object({ kind: z.literal("retry"), at, source: name }).strict(),
  z.object({ kind: z.literal("worker-ready"), at, source: name }).strict(),
  z.object({ kind: z.literal("restart"), at }).strict(),
  z.object({ kind: z.literal("clock"), at }).strict(),
  z
    .object({
      kind: z.literal("library"),
      at,
      item: mediaSearch,
      state: z.enum(["importing", "available", "blocked"]),
    })
    .strict(),
  z
    .object({
      kind: z.literal("appointment"),
      at,
      track: name,
      title: z.string().trim().min(1).max(100),
      place: z.string().trim().min(1).max(100),
      start: at,
      end: at,
      confirmed: z.boolean(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("fault"),
      at,
      service: z.enum(["board", "memory", "delivery"]),
      state: z.enum(["online", "offline", "lose-ack"]),
    })
    .strict(),
  z
    .object({
      kind: z.literal("busy"),
      at,
      title: z.string().min(1).max(100),
      start: at,
      end: at,
      confirmed: z.boolean(),
    })
    .strict(),
])
export type InputRow = z.input<typeof item>
export type Row = z.output<typeof item>
export function supervision(r: Row) {
  return r.kind === "owner" && removable.some((x) => x === r.purpose)
}
export function validate(data: unknown): Row[] {
  const rows = z.array(item).min(2).max(4000).parse(data)
  let latest = 0,
    retained = 0
  const previous = new Map<string, z.output<typeof say>>()
  for (const r of rows) {
    requireThat(r.at >= latest && r.at - rows[0].at <= 14 * day && !sensitive(JSON.stringify(r)), "bad-input")
    latest = r.at
    if (r.kind === "owner") {
      requireThat(!previous.has(r.name) && !/^\/key\b/i.test(r.text) && !(r.edit && r.reply), "bad-input")
      for (const ref of [r.edit, r.reply])
        if (ref) {
          const old = previous.get(ref)
          requireThat(
            old &&
              old.conversation === r.conversation &&
              old.surface === r.surface &&
              (!supervision(old) || supervision(r)),
            "conflict",
          )
        }
      previous.set(r.name, r)
      if (!supervision(r)) retained++
    } else if ("source" in r) {
      const old = previous.get(r.source)
      requireThat(old && !supervision(old), "bad-input")
    } else if (r.kind === "busy" || r.kind === "appointment") requireThat(r.end > r.start, "bad-input")
  }
  requireThat(retained > 0 && rows.at(-1)!.kind === "clock", "bad-input")
  return rows
}

// This program reads a single reviewed export. Never discover or walk history.
export function readTimeline(path: string): Row[] {
  requireThat(!realpathSync(path).split("/").includes(".private") && path.endsWith(".jsonl"), "auth")
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const s = fstatSync(fd)
    requireThat(s.isFile() && !(s.mode & 0o077) && s.size <= 5_000_000, "auth")
    return validate(
      readFileSync(fd, "utf8")
        .split(/\r?\n/)
        .filter((x) => x.trim())
        .map((x) => JSON.parse(x)),
    )
  } finally {
    closeSync(fd)
  }
}
