import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { assistantName } from "../core/names.ts"
import { day, iso, requireThat } from "../core/util.ts"

// Session history search, like Hermes-agent's session_search. Two sources:
// agent conversations as the memory store holds them (by default the
// hermes.messages and t3code.messages channels), and Attaché's own sessions.
// Results are grouped by session with the matching lines, newest first. The
// memory-store statement has a constant
// shape: the only substitutions are validated lowercase words, a fixed
// channel list and locally formatted instants.
export type SqlReader = {
  sql(statement: string, signal: AbortSignal, maxChars?: number): Promise<Record<string, unknown>[]>
}
export type SessionHit = {
  source: "hermes" | "t3" | "attache"
  session: string
  first: string
  last: string
  matches: number
  lines: { at: string; role: string; text: string }[]
}
const stop = new Set(
  "the and for that this with from have been were will would could should about after before when where what which while who how did does done had has was are not you your our they them their his her she him its any all can just into over than then there here some tell say said know want need like also very much more most hey please session sessions conversation talked talk chat earlier remember".split(
    " ",
  ),
)
export function sessionWords(query: string, limit = 6) {
  const w = (
    query
      .normalize("NFKD")
      .toLowerCase()
      .match(/[a-z0-9]{3,24}/g) ?? []
  ).filter((x) => !stop.has(x) && !selfWords().has(x))
  return [...new Set(w)].slice(0, limit)
}
// The assistant's own name is never a distinctive search word.
const selfWords = () =>
  new Set(
    assistantName()
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .match(/[a-z0-9]{3,24}/g) ?? [],
  )
// Default channel names; a site can pass others to SessionSearch.
export const sessionChannels = { hermes: "hermes.messages", t3: "t3code.messages" }
const channelName = /^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)*$/
// Lines carry the words that matched, trimmed around the first hit.
function clip(text: string, words: string[], width = 320) {
  const flat = text.replace(/\s+/g, " ").trim()
  const lower = flat.toLowerCase()
  const at = Math.min(...words.map((w) => lower.indexOf(w)).filter((i) => i >= 0), flat.length)
  const start = Math.max(0, at - 80)
  return (start ? "…" : "") + flat.slice(start, start + width) + (flat.length > start + width ? "…" : "")
}
export class SessionSearch {
  memory?: SqlReader
  localFiles: string[]
  now: () => number
  channels: typeof sessionChannels
  constructor(options: {
    memory?: SqlReader
    localFiles?: string[]
    now?: () => number
    channels?: Partial<typeof sessionChannels>
  }) {
    this.channels = { ...sessionChannels, ...options.channels }
    requireThat(
      Object.values(this.channels).every((c) => channelName.test(c)),
      "bad-input",
    )
    this.memory = options.memory
    this.localFiles = options.localFiles ?? []
    this.now = options.now ?? Date.now
  }
  static labFiles(dir: string) {
    return ["chat.jsonl", "check.jsonl", "workbench.jsonl"].map((f) => join(dir, f))
  }
  async search(
    q: { query: string; days?: number; source?: "all" | "hermes" | "t3" | "attache"; limit?: number },
    signal: AbortSignal,
  ) {
    const words = sessionWords(q.query)
    requireThat(words.length > 0, "bad-input", "Give some distinctive words to search for")
    const days = Math.max(1, Math.min(q.days ?? 60, 400))
    const since = this.now() - days * day
    const limit = Math.max(1, Math.min(q.limit ?? 8, 20))
    const want = q.source ?? "all"
    const out: SessionHit[] = []
    if (this.memory && want !== "attache") {
      const which = want === "all" ? (["hermes", "t3"] as const) : ([want] as const)
      const list = which.map((w) => `'${this.channels[w]}'`).join(",")
      const text = words.join(" or ")
      const rows = await this.memory.sql(
        `SELECT channel, thread_external_id AS session, happened_at, coalesce(fields->>'role','user') AS role, left(content, 1200) AS text FROM api.messages WHERE tsv @@ websearch_to_tsquery('english','${text}') AND channel IN (${list}) AND happened_at >= '${iso(since)}' AND content IS NOT NULL ORDER BY happened_at DESC LIMIT 100`,
        signal,
        120_000,
      )
      const groups = new Map<string, SessionHit>()
      for (const r of rows) {
        const source = r.channel === this.channels.t3 ? "t3" : "hermes"
        const session = String(r.session ?? "unknown")
        const at = new Date(String(r.happened_at)).toISOString()
        const g =
          groups.get(source + session) ??
          ({ source, session, first: at, last: at, matches: 0, lines: [] } satisfies SessionHit)
        g.matches++
        if (at < g.first) g.first = at
        if (at > g.last) g.last = at
        if (g.lines.length < 4)
          g.lines.push({ at, role: String(r.role), text: clip(String(r.text ?? ""), words) })
        groups.set(source + session, g)
      }
      out.push(...groups.values())
    }
    if (want === "all" || want === "attache") out.push(...this.local(words, since))
    return out
      .sort((a, b) => b.last.localeCompare(a.last) || b.matches - a.matches)
      .slice(0, limit)
      .map((g) => ({ ...g, lines: g.lines.sort((a, b) => a.at.localeCompare(b.at)) }))
  }
  // Attaché's own turns, from its private session logs.
  local(words: string[], since: number) {
    const groups = new Map<string, SessionHit>()
    for (const f of this.localFiles) {
      if (!existsSync(f)) continue
      for (const line of readFileSync(f, "utf8").split("\n")) {
        if (!line.trim()) continue
        let r: { at?: string; prompt?: string; reply?: string; thread?: string }
        try {
          r = JSON.parse(line)
        } catch {
          continue
        }
        const at = r.at ? Date.parse(r.at) : NaN
        if (!Number.isFinite(at) || at < since) continue
        const both = (r.prompt ?? "") + "\n" + (r.reply ?? "")
        const lower = both.toLowerCase()
        if (!words.some((w) => lower.includes(w))) continue
        const session =
          (r.thread ??
            f
              .split("/")
              .at(-1)!
              .replace(/\.jsonl$/, "")) +
          ":" +
          r.at!.slice(0, 10)
        const stamp = new Date(at).toISOString()
        const g =
          groups.get(session) ??
          ({
            source: "attache",
            session,
            first: stamp,
            last: stamp,
            matches: 0,
            lines: [],
          } satisfies SessionHit)
        g.matches++
        if (stamp < g.first) g.first = stamp
        if (stamp > g.last) g.last = stamp
        if (g.lines.length < 4) {
          if (r.prompt) g.lines.push({ at: stamp, role: "user", text: clip(r.prompt, words) })
          if (r.reply) g.lines.push({ at: stamp, role: "assistant", text: clip(r.reply, words) })
        }
        groups.set(session, g)
      }
    }
    return [...groups.values()]
  }
}
