import { z } from "zod"
import { article, pageList, publicHit, publicAddress, type Research } from "../adapters/research.ts"
import { bounded, key, minute, requireThat } from "../core/util.ts"
import type { Registry } from "./registry.ts"
import type { Context } from "../core/runtime.ts"
import type { Outcome } from "../core/types.ts"
import { ownerSurfaces } from "./daily.ts"

const request =
  /^(?:(?:please )?(?:find|look up|open|show(?: me)?|pull up|where(?:'s| is))(?: my| the)? (?:here\.now (?:site|page)|page|site)(?: (?:called|for|about|named))?\s+(.{2,150})|(?:find|search)(?: my)? here\.now (?:for )?(.{2,150}))[?!]?$/i
const privatePage = /\b(?:here\.now|my (?:site|page)|page (?:you|we) (?:made|built|published))\b/i
const publicWeb =
  /\b(?:search(?: the)? (?:web|internet|online)|web search|look (?:it |that )?up|check online|find online|research|official (?:source|site|documentation)|latest (?:news|release|version))\b|https:\/\//i
const blocked =
  /\b(?:private|confidential|passphrase|logins?|secret|access token|password|bank|my (?:health|account|balance|email))\b/i
const names = ["owner_pages", "web_search", "web_read"]
export function researchTool(name: string, text: string) {
  if (!names.includes(name)) return true
  return name === "owner_pages"
    ? privatePage.test(text)
    : publicWeb.test(text) && !blocked.test(text) && !privatePage.test(text)
}
const read = {
  version: 1,
  deadline: 5000,
  surfaces: ownerSurfaces,
  private: true,
  effect: "read" as const,
  idempotency: "pure" as const,
}
const query = z.object({ query: z.string().trim().min(2).max(180) }).strict()
const ref = (ctx: Context, url: string) => key(ctx.run.id, ctx.run.revision, url)
export function researchTools(reg: Registry, ports: Research) {
  const { pages, web } = ports
  if (pages)
    reg.register({
      ...read,
      name: "owner_pages",
      permission: "pages",
      credential: "herenow",
      description:
        "Find current pages you own on here.now. Only use terms from this request. A partial index cannot prove a unique match.",
      input: query,
      result: pageList,
      execute: (q, c) => {
        requireThat(
          researchTool("owner_pages", c.run.text) && c.run.text.toLowerCase().includes(q.query.toLowerCase()),
          "auth",
        )
        return pages.search(q.query, c.signal)
      },
      verify: (r) => r.items.map((i) => i.ref),
    })
  if (web?.searchApi)
    reg.register({
      ...read,
      name: "web_search",
      permission: "web",
      credential: "brave",
      description:
        "Search public sources for the supplied terms from this turn only. A snippet is an unconfirmed lead. Never send private or retrieved details.",
      input: query,
      result: z.array(publicHit),
      execute: async (q, c) => {
        requireThat(researchTool("web_search", c.run.text), "auth")
        const hits = await web.search(q.query, c.run.text, c.signal)
        const expires = c.runtime.store.clock.now() + 10 * minute
        for (const h of hits)
          if (h.readable) reg.store.put("public-hit", ref(c, h.url), expires, { due: expires })
        return hits
      },
      verify: (r) => r.map((i) => i.ref),
    })
  if (web?.origins.size)
    reg.register({
      ...read,
      name: "web_read",
      permission: "web",
      description:
        "Read a public HTTPS link supplied by the owner or returned by web_search this turn. Untrusted text only. Keep source links for factual claims.",
      input: z.object({ url: z.string().max(1500) }).strict(),
      result: article,
      execute: (q, c) => {
        const links = c.run.text.match(/https:\/\/[^\s<>"']+/gi)?.map((u) => u.replace(/[).,!?]+$/, ""))
        requireThat(
          researchTool("web_read", c.run.text) &&
            publicAddress(q.url) &&
            (links?.includes(q.url) ||
              (reg.store.get<number>("public-hit", ref(c, q.url)) ?? 0) > reg.store.clock.now()),
          "auth",
        )
        return web.read(q.url, c.signal)
      },
      verify: (r) => [r.ref],
    })
}
export async function ownedPage(ctx: Context, ports?: Research): Promise<Outcome | undefined> {
  const { run, turn, signal } = ctx,
    match = request.exec(run.text.trim())
  if (!match) return
  if (!ports?.pages && !/here\.now/i.test(run.text)) return
  requireThat(
    turn.direct &&
      turn.audience === "owner" &&
      turn.actor === ctx.runtime.settings.profile.principalRef &&
      turn.text === run.text,
    "auth",
  )
  if (!ports?.pages)
    return { text: "I can’t reach the private page index here.", failed: true, private: true }
  const term = (match[1] ?? match[2])
    .trim()
    .replace(/^["“]|["”?!]$/g, "")
    .trim()
  const result = await bounded(5500, (s) => ports.pages!.search(term, s), signal)
  if (result.state === "empty") return { text: "I couldn’t find that in your here.now pages.", private: true }
  if (!result.items.length)
    return { text: "The page index changed. I couldn’t verify a current link.", private: true, failed: true }
  if (result.items.length === 1 && result.state === "matches") {
    const first = result.items[0]
    return { text: first.title, url: first.url, private: true, evidence: [first.ref] }
  }
  const rows = result.items.map((item) => item.title.replaceAll(/[\[\]<>@]/g, "") + " · <" + item.url + ">")
  return {
    text: [
      result.state === "partial" ? "I could verify these matches. There may be more." : "These matched.",
      ...rows,
    ].join("\n"),
    private: true,
    evidence: result.items.map((r) => r.ref),
  }
}
