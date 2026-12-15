import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { readPrivate } from "../core/files.ts"
import { z } from "zod"
import { requireThat } from "../core/util.ts"
import { planeConfig } from "../adapters/plane.ts"
import { discordConfig } from "../surfaces/discord.ts"

const snow = z.string().regex(/^\d{15,22}$/)
const id = z.string().regex(/^[\w-]+$/)
export const capture = z
  .object({
    discord: z
      .object({
        owner_user_id: z.tuple([snow]),
        allowed_user_ids: z.tuple([snow]),
        free_response_channels: z.array(snow),
        home_channel_id: z.tuple([snow]),
      })
      .strict(),
    autoThread: z.boolean(),
    assistant: id,
    workspace: id,
    project: id,
    identifier: id,
    notFound: z.literal(404),
    states: z.array(z.object({ name: z.string().min(1).max(64), id }).strict()),
  })
  .strict()
  .refine(
    (v) =>
      v.discord.allowed_user_ids[0] === v.discord.owner_user_id[0] &&
      new Set(v.states.map((s) => s.name)).size === v.states.length &&
      new Set(v.states.map((s) => s.id)).size === v.states.length,
  )
export type Capture = z.infer<typeof capture>
const discordObservation = z
  .object({
    bot: snow,
    applicationMatchesBot: z.literal(true),
    access: z
      .object({
        checkedAt: z.iso.datetime(),
        text: z.literal(true),
        files: z.literal(true),
        history: z.literal(true),
        threads: z.literal(true),
      })
      .strict()
      .optional(),
    channels: z
      .array(z.object({ id: snow, guild: snow, kind: z.literal(0) }).strict())
      .min(1)
      .max(500),
  })
  .strict()

// This observation proves the application's identity and the guild of each
// configured text channel. It grants no access and says nothing about DMs.
function checkedDiscord(c: Capture, snapshot: unknown) {
  const { bot, channels } = discordObservation.parse(snapshot)
  const guild = channels[0].guild
  const expected = new Set([...c.discord.free_response_channels, ...c.discord.home_channel_id])
  const distinct = new Set([bot, guild, c.discord.owner_user_id[0], ...expected])
  requireThat(
    distinct.size === expected.size + 3 &&
      expected.size === channels.length &&
      channels.every((ch) => ch.guild === guild && expected.delete(ch.id)),
    "auth",
    "Discord inventory does not match the configured channels",
  )
  return { bot, guild }
}
export function readBindings(path: string) {
  const companion = join(dirname(path), "discord-observation.json")
  try {
    return importBindings(readPrivate(path), existsSync(companion) ? readPrivate(companion) : undefined)
  } catch {
    throw new Error(
      "Invalid private binding capture. Check the schema, file permissions and channel membership.",
    )
  }
}
export function importBindings(snapshot: unknown, observation?: unknown) {
  const c = capture.parse(snapshot)
  const byName = new Map(c.states.map((x) => [x.name, x.id]))
  const state = (name: string) => {
    const found = byName.get(name)
    requireThat(found, "missing-capability", "Missing a required Plane state")
    return found
  }
  const { assistant, workspace, project, identifier } = c
  return {
    plane: {
      assistant,
      workspace,
      project,
      identifier,
      states: {
        backlog: state("Backlog"),
        running: state("In Progress"),
        waiting: state("Waiting"),
        "needs-owner": state("Needs owner"),
        delivering: state("In Progress"),
        done: state("Done"),
        failed: state("Failed"),
        cancelled: state("Cancelled"),
      },
    },
    discord: {
      owner: c.discord.owner_user_id[0],
      free: c.discord.free_response_channels,
      mentionThread: c.autoThread,
      ...(observation === undefined ? {} : checkedDiscord(c, observation)),
    },
    homeChannel: c.discord.home_channel_id[0],
    stateCount: c.states.length,
    checkedAt:
      observation === undefined ? undefined : discordObservation.parse(observation).access?.checkedAt,
  }
}
export function bind(
  snapshot: unknown,
  verified: {
    principal: string
    web: string
    dm: string
    guild: string
    bot: string
    mention: string[]
    private: string[]
  },
) {
  const base = importBindings(snapshot)
  const { principal, web, dm, guild, bot, mention } = verified
  requireThat(
    dm !== base.homeChannel &&
      dm !== bot &&
      bot !== base.discord.owner &&
      !base.discord.free.includes(dm) &&
      !mention.includes(dm),
    "auth",
  )
  return {
    plane: planeConfig.parse({ ...base.plane, principal, web }),
    discord: discordConfig.parse({ ...base.discord, dm, bot, guild, mention, private: verified.private }),
  }
}
export const requiredEvidence = [
  "owner-and-bot-identities",
  "discord-history-and-dm-readback",
  "memory-channels-and-ingest",
  "plane-write-and-reconciliation",
  "provider-versions-and-quota",
  "account-selection-and-scopes",
  "agent-tools-and-credentials",
  "t3-control-and-settlement",
  "voice-and-consent",
  "rooms-clock-and-tv-playback",
  "glasses-and-attachments",
  "report-coverage-and-links",
  "relationships-and-holds",
  "peer-scopes",
  "source-schedule-reconciliation",
  "independent-observer-and-alarm",
  "restore-and-rollback",
  "private-holdout-and-release-review",
] as const
export const routes = [
  "ingress",
  "memory",
  "plane",
  "discord",
  "t3",
  "home",
  "peer",
  "jobs",
  "provider",
  "media",
  "voice",
  "calendar",
  "credentials",
] as const
export type RouteName = (typeof routes)[number]
