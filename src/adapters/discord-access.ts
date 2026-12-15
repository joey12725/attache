import { z } from "zod"
import { parallel, requireThat } from "../core/util.ts"
import type { Http } from "./http.ts"
import type { DiscordConfig } from "../surfaces/discord.ts"

const snow = z.string().regex(/^\d{1,21}$/)
const bits = z
  .string()
  .regex(/^(?:0|[1-9]\d{0,23})$/)
  .transform((x) => BigInt(x))
const overwrite = z.object({ id: snow, type: z.union([z.literal(0), z.literal(1)]), allow: bits, deny: bits })
const view = 1n << 10n
const text = view | (1n << 11n) | (1n << 15n) | (1n << 16n) | (1n << 35n) | (1n << 38n)
const voice = view | (1n << 20n) | (1n << 21n)

async function inspect(api: Http, c: DiscordConfig, id: string, audio: boolean, signal: AbortSignal) {
  const result = await api.json(
    "channels/" + id,
    { signal },
    z.object({
      id: z.literal(id),
      guild_id: z.literal(c.guild),
      type: z.literal(audio ? 2 : 0),
      permission_overwrites: z.array(overwrite).optional(),
    }),
  )
  if (!c.private.includes(id)) return
  // Guild owners and administrators inherently retain access. Never infer
  // a private audience from a name, the bot's own access, or a successful send.
  const rows = result.permission_overwrites
  requireThat(
    rows &&
      new Set(rows.map((row) => row.id)).size === rows.length &&
      rows.some((row) => row.type === 0 && row.id === c.guild && (row.deny & view) !== 0n) &&
      rows.every((row) => !(row.allow & view) || (row.type === 1 && [c.bot, c.owner].includes(row.id))),
    "auth",
    "Unverified private channel",
  )
}
export async function checkAudience(api: Http, c: DiscordConfig, venue: string, signal: AbortSignal) {
  if (c.private.includes(venue)) await inspect(api, c, venue, false, signal)
}
export async function verifyDiscord(api: Http, c: DiscordConfig, channels: string[], signal: AbortSignal) {
  await api.json("users/@me", { signal }, z.object({ id: z.literal(c.bot), bot: z.literal(true) }))
  await api.json("oauth2/applications/@me", { signal }, z.object({ id: z.literal(c.bot) }))
  await api.json(
    "channels/" + c.dm,
    { signal },
    z.object({
      id: z.literal(c.dm),
      type: z.literal(1),
      recipients: z.tuple([z.object({ id: z.literal(c.owner), bot: z.literal(false).optional() })]),
    }),
  )
  // Use the effective bitfield for this member instead of inferring access
  // from a role. Discord returns decimal strings including bits above 31.
  await parallel([...c.free, ...c.mention, ...channels], 3, async (id) => {
    const audio = channels.includes(id),
      required = audio ? voice : text
    signal.throwIfAborted()
    await inspect(api, c, id, audio, signal)
    const { permissions } = await api.json(
      "channels/" + id + "/permissions/member/" + c.bot,
      { signal },
      z.object({ permissions: bits }),
    )
    requireThat((permissions & required) === required, "auth", "Discord permissions are incomplete")
  })
}
