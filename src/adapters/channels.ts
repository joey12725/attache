import { z } from "zod"
import { key, requireThat } from "../core/util.ts"
import type { RecordKind } from "../memory/service.ts"
import type { Http } from "./http.ts"

// The remote channel belongs to the plugin. It is not a private mirror in
// Attaché. Keep one versioned JSON envelope and validate each kind on both
// sides of the adapter. Field text is for people browsing the memory store.
export const envelopeVersion = 1
const declarations: Record<
  string,
  { description: string; kind: "life_event" | "derived"; accepts: RecordKind[] }
> = {
  "attache.turns": {
    description: "Owner turns, corrections, delivered replies and consented transcripts",
    kind: "life_event",
    accepts: ["owner", "correction", "assistant", "transcript"],
  },
  "attache.notes": {
    description: "Saved facts, their revisions and owner decisions",
    kind: "life_event",
    accepts: ["note", "decision"],
  },
  "attache.lessons": {
    description: "Failures and recovery evidence",
    kind: "derived",
    accepts: ["postmortem"],
  },
  "attache.learning": {
    description: "Scoped feedback, decisions and attributable adjustments",
    kind: "derived",
    accepts: ["feedback", "decision", "adjustment"],
  },
  "attache.obligations": {
    description: "Attributed commitments and resolutions",
    kind: "derived",
    accepts: ["obligation"],
  },
  "morning.reports": {
    description: "Numbered editions, inputs and delivery evidence",
    kind: "derived",
    accepts: ["report"],
  },
}
export const memoryChannels = Object.keys(declarations)
export function acceptsKind(channel: string, kind: RecordKind) {
  return Object.hasOwn(declarations, channel) && declarations[channel].accepts.includes(kind)
}
export function channelDeclaration(name: string, plugin = "attache") {
  requireThat(Object.hasOwn(declarations, name), "auth")
  const decl = declarations[name]
  return {
    name,
    plugin,
    description: decl.description,
    record_kind: decl.kind,
    is_outside: false,
    fields: [
      {
        name: "attache",
        type: "json",
        description: `Attaché v${envelopeVersion} · ${decl.accepts.join(", ")} · source revision, actor and visibility`,
      },
    ],
  }
}

// Unknown fields on unrelated channels are not our contract to enforce.
export const channelCatalog = z.array(
  z.object({
    name: z.string(),
    plugin: z.string().optional(),
    record_kind: z.string().nullish(),
    is_outside: z.boolean().optional(),
    fields: z.unknown().optional(),
  }),
)
type Channel = z.infer<typeof channelCatalog>[number]
const declared = z.array(z.object({ name: z.string(), type: z.string(), description: z.string().optional() }))
function stateOf(expected: ReturnType<typeof channelDeclaration>, catalog: Channel[]) {
  const matches = catalog.filter((c) => c.name === expected.name)
  if (!matches.length) return "missing"
  if (matches.length !== 1 || matches[0].plugin !== expected.plugin) return "conflict"
  const current = matches[0],
    fields = declared.safeParse(current.fields)
  if (
    !fields.success ||
    current.is_outside !== false ||
    current.record_kind !== expected.record_kind ||
    fields.data.length !== 1 ||
    key(fields.data) !== key(expected.fields)
  )
    return "incompatible"
  return "ready"
}
export function channelPlan(catalog: Channel[], site: string, names = memoryChannels, plugin = "attache") {
  const entries = names.map((name) => channelDeclaration(name, plugin))
  const channels = entries.map((row) => ({ name: row.name, state: stateOf(row, catalog) }))
  const blocked = channels.some((c) => c.state === "conflict" || c.state === "incompatible")
  return {
    version: envelopeVersion,
    channels,
    blocked,
    digest: key("memory-registration", site, entries, channels),
  }
}
export async function readChannels(http: Http, signal: AbortSignal) {
  return http.json("v1/channels", { signal }, channelCatalog)
}
export async function provisionChannels(
  read: Http,
  ingest: Http,
  site: string,
  expected: string,
  signal: AbortSignal,
) {
  const inspect = async () => channelPlan(await readChannels(read, signal), site)
  const plan = await inspect()
  requireThat(!plan.blocked && plan.digest === expected, "conflict")
  const waiting = new Set(plan.channels.filter((c) => c.state === "missing").map((c) => c.name))
  for (const name of [...waiting]) {
    const before = await inspect()
    requireThat(
      !before.blocked &&
        before.channels.every((c) => (waiting.has(c.name) ? c.state === "missing" : c.state === "ready")),
      "conflict",
    )
    const declaration = channelDeclaration(name)
    const current = async () => stateOf(declaration, await readChannels(read, signal))
    try {
      // Registration is an upsert in the memory store. Guard again after resolving
      // the plugin credential and never replay a POST on an ambiguous reply.
      await ingest.json(
        "v1/channels",
        {
          signal,
          body: declaration,
          beforeDispatch: async () => {
            requireThat((await current()) === "missing", "conflict")
          },
        },
        z.object({ name: z.literal(name) }),
      )
    } catch (error) {
      if (signal.aborted || (await current()) !== "ready") throw error
    }
    requireThat((await current()) === "ready", "partial")
    waiting.delete(name)
  }
  const final = await inspect()
  requireThat(
    final.channels.every((c) => c.state === "ready"),
    "partial",
  )
  return final
}
