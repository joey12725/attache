import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import { z } from "zod"
import { requireThat } from "../core/util.ts"
import { readEnvFile } from "../adapters/infisical.ts"

// The connected lab reads real memory and secrets, uses the signed-in Codex
// subscription and records every outbound effect locally. Identifiers such as
// service addresses and owner handles come from a private settings file, so
// the checked-in configuration names only where to find them.
const ref = z.string().min(1).max(512)
export const labServices = [
  "proxy",
  "home",
  "seerr",
  "sonarr",
  "radarr",
  "lidarr",
  "kavita",
  "audiobookshelf",
  "dawarich",
  "plane",
  "glasses",
  "beeper",
] as const
export type LabService = (typeof labServices)[number]
const handle = z.object({ name: z.string().regex(/^[A-Za-z][\w.-]{0,98}$/) }).strict()
export const labSchema = z
  .object({
    version: z.literal(1),
    private: ref,
    vault: z
      .object({
        url: ref,
        login: ref,
        projectId: ref,
        environment: ref,
        paths: z
          .array(z.string().regex(/^\/[\w./-]*$/))
          .min(1)
          .max(4),
        handles: z.record(z.string().regex(/^[a-z][\w.-]{0,60}$/), handle),
      })
      .strict(),
    memory: z
      .object({
        base: ref,
        credential: z.string(),
        owners: ref.optional(),
        windowDays: z.object({ before: z.int().min(1).max(365), after: z.int().min(0).max(90) }).strict(),
      })
      .strict(),
    provider: z.literal("codex-subscription"),
    effects: z.literal("dry-run"),
    // Live services the assistant uses, usually reached through local forwards.
    services: z
      .record(
        z.enum(labServices),
        z.object({ base: ref, credential: z.string().optional(), workspace: z.string().optional() }).strict(),
      )
      .optional(),
    // Physical effects allowed in the lab. Comma-separated light or switch
    // entity ids. Empty by default; the owner names a test lamp privately.
    physical: z.object({ allow: ref }).strict().optional(),
    output: z.string().regex(/^runs\/[\w./-]+$/),
  })
  .strict()
export type LabConfig = z.output<typeof labSchema>
export type ResolvedLab = {
  vault: {
    url: string
    login: string
    projectId: string
    environment: string
    paths: string[]
    handles: Record<string, { name: string }>
  }
  memory: { base: string; credential: string; owners: string[]; before: number; after: number }
  services: Partial<Record<LabService, { base: string; credential?: string; workspace?: string }>>
  physical: string[]
  output: string
}

export const home = (p: string) => (p.startsWith("~/") ? join(homedir(), p.slice(2)) : p)
// The site file is private and gitignored; config/lab/site.example.json shows
// its shape. ATTACHE_LAB_FILE points elsewhere.
export const labFile = (root = process.cwd()) =>
  resolve(root, process.env.ATTACHE_LAB_FILE ?? "config/lab/site.json")

// Values may be "env:NAME" or "env:NAME|default". A name is looked up in the
// process environment, then the private settings file, then the vault login
// file, which carries the project and environment of the machine identity.
export async function loadLab(file = labFile(), root = process.cwd()): Promise<ResolvedLab> {
  const config = labSchema.parse(JSON.parse(readFileSync(file, "utf8")))
  const privateFile = home(config.private)
  const privateEnv = await readEnvFile(privateFile).catch(() => ({}) as Record<string, string>)
  const login = home(config.vault.login)
  requireThat(isAbsolute(login), "bad-input")
  const loginEnv = await readEnvFile(login)
  const value = (v: string, name: string) => {
    const m = /^env:([A-Z][A-Z0-9_]*)(?:\|(.*))?$/.exec(v)
    if (!m) return v
    const found = process.env[m[1]] ?? privateEnv[m[1]] ?? loginEnv[m[1]] ?? m[2]
    requireThat(
      found !== undefined,
      "missing-capability",
      "Set " + m[1] + " for " + name + " in " + config.private,
    )
    return found
  }
  return {
    vault: {
      url: value(config.vault.url, "the vault address"),
      login,
      projectId: value(config.vault.projectId, "the vault project"),
      environment: value(config.vault.environment, "the vault environment"),
      paths: config.vault.paths,
      handles: config.vault.handles,
    },
    memory: {
      base: value(config.memory.base, "the memory store address"),
      credential: config.memory.credential,
      owners: config.memory.owners
        ? value(config.memory.owners, "owner handles")
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : [],
      before: config.memory.windowDays.before,
      after: config.memory.windowDays.after,
    },
    services: Object.fromEntries(
      Object.entries(config.services ?? {}).map(([name, s]) => [
        name,
        { ...s, base: value(s.base, "the " + name + " address") },
      ]),
    ),
    physical: config.physical
      ? value(config.physical.allow, "the physical allowlist")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [],
    output: resolve(root, config.output),
  }
}
