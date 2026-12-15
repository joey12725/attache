import { readFileSync } from "node:fs"
import { z } from "zod"
import { requireThat, safeURL } from "./util.ts"

export const surface = z.enum([
  "discord",
  "discord-voice",
  "speaker",
  "clock",
  "glasses",
  "tv",
  "t3",
  "peer",
  "wave",
  "scheduled",
  "event",
])
export const model = z.enum(["astra", "sol", "luna", "fallback"])
export type Model = z.infer<typeof model>
const id = z.string().trim().min(1).max(256)
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)
const count = z.int().positive()
export const zone = z.string().refine((s) => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: s })
    return true
  } catch {
    return false
  }
})
const policy = z.object({
  policy: z.enum(["fixed", "routed"]),
  default: model,
  priority: z.enum(["auto", "on", "off"]),
})
export const settingsSchema = z.object({
  schemaVersion: z.literal(1),
  mode: z.enum(["fixture", "shadow", "live"]),
  installation: id.default("local"),
  profile: z.object({ name: id, timeZone: zone, principalRef: id, soulRef: id }),
  required: z.tuple([z.literal("memory"), z.literal("plane")]),
  bindings: z.record(id, id),
  models: z.record(model, id),
  routing: z.object({
    discord: policy,
    t3: policy,
    handoff: policy,
    scheduled: policy.extend({
      policy: z.literal("fixed"),
      default: z.literal("luna"),
      judgment: z.literal("sol"),
      deny: z.array(model).refine((x) => x.includes("astra")),
    }),
    quick: z.object({ policy: z.literal("local"), tools: z.literal(false) }),
    directVoice: z.object({ policy: z.literal("realtime"), priority: z.enum(["on", "off", "auto"]) }),
    interpersonal: z.literal("astra"),
    releaseExperiments: z.literal(false),
    maxParallelWorkers: count.max(6),
    noDelegate: z.array(model).refine((x) => x.includes("luna")),
    channels: z.record(id, policy).default({}),
  }),
  surfaces: z.array(surface).nonempty(),
  prefixBytes: z.object({
    chat: count.max(23000),
    scheduled: count.max(7000),
    voice: count.max(8000),
    voiceWorker: count.max(10000),
  }),
  memory: z.object({
    feedbackMonthlyUsd: z.number().min(0).max(1),
    feedbackCandidates: count,
    maxPreparations: z.int().min(0).max(2),
    alwaysInjectLocation: z.literal(false),
  }),
  work: z.object({
    reconcileSeconds: count,
    needsOwnerDays: count,
    handoffCalls: count,
    tripwireCalls: count,
    tripwireMinutes: count,
  }),
  permissions: z.object({
    explicit: z.array(id),
    root: z.literal("live-operator-only"),
    maxObjectionSeconds: z.int().min(0).max(300),
    peerRounds: count,
    peerSlots: count,
  }),
  attention: z.object({
    maxOrdinaryDecisions: count.max(3),
    defaultBatch: z.literal("goodnight"),
    repeatIgnored: z.literal(false),
  }),
  morning: z.object({
    start: time,
    send: time.default("06:00"),
    dmBy: time,
    wake: time,
    qrDays: z.literal(30),
    notion: z.literal(false),
    contactsPerDay: z.literal(1),
    contactCooldownDays: z.object({ acted: count, noAction: count }),
  }),
  jobs: z.object({
    maxRepairsPer24h: count.max(3),
    watcherStaleMinutes: count,
    coreEscalationHours: count,
    backgroundEscalationDays: count,
  }),
  privateVenue: id.default("owner-dm"),
  worker: z
    .object({
      project: id,
      device: id,
      // Builder model preference, strongest family first. Optional; see builderChoice in work/workers.ts.
      builder: z
        .object({
          families: z
            .array(z.enum(["astra", "sol", "luna"]))
            .min(1)
            .max(3),
          effort: z.enum(["low", "medium", "high", "xhigh", "max"]),
        })
        .strict()
        .optional(),
    })
    .default({ project: "scratch", device: "local" }),
})
export type Settings = z.infer<typeof settingsSchema>
export function settings(input: unknown): Settings {
  const result = settingsSchema.safeParse(input)
  requireThat(
    result.success,
    "bad-input",
    "Invalid settings at " + (result.error?.issues.map((i) => i.path.join(".")).join(", ") ?? ""),
  )
  const s = result.data
  requireThat(
    s.models.astra === "astra" &&
      s.models.sol === "sol" &&
      s.models.luna === "luna" &&
      s.models.fallback === "disabled",
    "auth",
    "Use the three Codex subscription aliases.",
  )
  requireThat(
    s.required.every((k) => Object.hasOwn(s.bindings, k)),
    "missing-capability",
    "Memory and Plane bindings are required",
  )
  requireThat(["communicate", "publish", "spend"].every((k) => s.permissions.explicit.includes(k)))
  requireThat(s.work.handoffCalls < s.work.tripwireCalls)
  requireThat(s.morning.start <= s.morning.send && s.morning.send <= s.morning.dmBy)
  for (const b of Object.values(s.bindings)) {
    requireThat(
      s.mode === "fixture" ? /^fixture:[\w.-]+$/.test(b) : safeURL(b, true) && !/[?#]/.test(b),
      "bad-input",
      "Unresolved binding or unsafe endpoint",
    )
  }
  if (s.mode !== "fixture")
    requireThat(
      !s.profile.principalRef.startsWith("fixture:") && !s.profile.soulRef.startsWith("fixture:"),
      "auth",
      "Supply a verified installation profile",
    )
  return s
}
export function loadSettings(file: string | URL = new URL("../../config/example.json", import.meta.url)) {
  return settings(JSON.parse(readFileSync(file, "utf8")))
}
