import { z } from "zod"
import type { Http } from "../adapters/http.ts"
import type { Clock } from "../core/util.ts"
import { bounded, minute } from "../core/util.ts"

const label = /^[A-Za-z0-9_]{2,32}$/
const markup = /^<a?:[A-Za-z0-9_]{2,32}:\d{1,21}>$/
export const emoteMap = z
  .record(z.string().regex(label), z.string().regex(markup))
  .refine((v) => Object.keys(v).length <= 48)
const row = z.object({
  id: z.string().regex(/^\d{1,21}$/),
  name: z.string().nullable(),
  roles: z.array(z.string()).optional(),
  animated: z.boolean().optional(),
  available: z.boolean().optional(),
})
const list = z.array(row)
const allowed = (rows: z.output<typeof list>) =>
  new Set(
    rows
      .filter((v) => v.name && label.test(v.name) && !v.roles?.length && v.available !== false)
      .map((v) => "<" + (v.animated ? "a" : "") + ":" + v.name + ":" + v.id + ">"),
  )
const filter = (values: Record<string, string>, permitted: Set<string>) =>
  Object.fromEntries(Object.entries(values).filter(([, v]) => permitted.has(v)))

// Scope guild-only entries to the home guild. Never use a guessed snowflake,
// a role-restricted emoji or an expired availability observation.
export class Emotes {
  api: Http
  clock: Clock
  cfg: { bot: string; guild: string; dm: string }
  entries: Record<string, string>
  app: Record<string, string> = {}
  server: Record<string, string> = {}
  next = 0
  expires = 0
  constructor(api: Http, clock: Clock, cfg: Emotes["cfg"], entries: Record<string, string>) {
    this.api = api
    this.clock = clock
    this.cfg = cfg
    this.entries = emoteMap.parse(entries)
  }
  async refresh() {
    const now = this.clock.now()
    if (!Object.keys(this.entries).length || now < this.next) return
    this.next = now + 5 * minute
    const [app, guild] = await Promise.all([
      bounded(2500, (signal) =>
        this.api.json("applications/" + this.cfg.bot + "/emojis", { signal }, z.object({ items: list })),
      )
        .then((r) => r.items)
        .catch(() => []),
      bounded(2500, (signal) =>
        this.api.json("guilds/" + this.cfg.guild + "/emojis", { signal }, list),
      ).catch(() => []),
    ])
    this.app = filter(this.entries, allowed(app))
    this.server = filter(this.entries, allowed(guild))
    this.expires = now + 10 * minute
  }
  forVenue(venue: string) {
    if (this.clock.now() >= this.expires) return {}
    return venue === this.cfg.dm ? { ...this.app } : { ...this.server, ...this.app }
  }
}
const spans =
  /\x60{3}[\s\S]*?(?:\x60{3}|$)|\x60[^\x60\n]*\x60|https?:\/\/[^\s<>]+|<a?:[A-Za-z0-9_]{2,32}:\d{1,21}>|(?<![\w:/\\]):[A-Za-z0-9_]{2,32}:(?![\w:/])/gi
export function renderEmotes(text: string, known: Record<string, string>, request: string) {
  const tags = new Set(Object.values(known))
  return text.replace(spans, (value) => {
    if (value.startsWith("<")) {
      if (request.includes(value) || tags.has(value)) return value
      return ":" + value.split(":")[1] + ":"
    }
    if (!value.startsWith(":")) return value
    const alias = value.slice(1, -1)
    return Object.hasOwn(known, alias) ? known[alias] : value
  })
}
