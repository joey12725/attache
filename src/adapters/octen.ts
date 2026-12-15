import { z } from "zod"
import { excerpt, Fault, key, redact, requireThat, sensitive, sha } from "../core/util.ts"
import { Http } from "./http.ts"
import { publicAddress } from "./research.ts"
import { searchable, type SearchResult } from "./web-search.ts"

// Octen web and news search (https://docs.octen.ai). One call returns ranked
// results with query-focused highlights and, for the first ten results, the
// page's full text at no extra charge, so a search is already grounded in the
// pages it found. Calls cost money: each is priced before it is sent and
// refused once the session cap is reached. The caller receipts the spend.
export const octenPrices = { web: 0.001, news: 0.003 } as const
export type OctenKind = keyof typeof octenPrices
const hit = z
  .object({
    title: z.string().default(""),
    url: z.string(),
    highlight: z.string().optional(),
    full_content: z.string().optional(),
    authors: z.string().nullish(),
    time_published: z.string().nullish(),
  })
  .passthrough()
const reply = z
  .object({
    code: z.number(),
    msg: z.string().optional(),
    request_id: z.string().optional(),
    data: z.object({ results: z.array(hit).max(100).default([]) }).optional(),
    meta: z
      .object({
        usage: z
          .object({
            num_search_queries: z.number().optional(),
            full_content_extra_count: z.number().optional(),
          })
          .partial()
          .optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough()
export const evidence = z.object({
  title: z.string(),
  url: z.string(),
  snippet: z.string(),
  excerpt: z.string().optional(),
  published: z.string().optional(),
  source: z.string().optional(),
  engines: z.array(z.enum(["octen", "codex"])),
})
export type Evidence = z.infer<typeof evidence>
export type OctenOptions = {
  kind?: OctenKind
  count?: number
  content?: boolean
  recency?: "day" | "week" | "month" | "year"
}
export type Spend = (usd: number, what: string) => void
export class Octen {
  api: Http
  cap: number
  spent = 0
  calls = 0
  onSpend?: Spend
  constructor(api: Http, cap = 0.25, onSpend?: Spend) {
    requireThat(api.base.href === "https://api.octen.ai/", "auth")
    requireThat(Number.isFinite(cap) && cap >= 0, "bad-input")
    this.api = api
    this.cap = cap
    this.onSpend = onSpend
  }
  // A full-content result past the first ten is billed at $0.0005.
  price(o: OctenOptions = {}) {
    const extra = o.content ? Math.max(0, (o.count ?? 8) - 10) * 0.0005 : 0
    return octenPrices[o.kind ?? "web"] + extra
  }
  async search(query: string, o: OctenOptions, signal: AbortSignal) {
    requireThat(searchable(query), "auth", "Search terms must be public")
    const kind = o.kind ?? "web",
      count = Math.min(Math.max(o.count ?? 8, 1), 20),
      price = this.price({ ...o, count })
    if (this.spent + price > this.cap + 1e-9) throw new Fault("quota", "The session's Octen budget is spent")
    const raw = await this.api.json(
      kind === "news" ? "news-search" : "search",
      {
        signal,
        method: "POST",
        body: {
          query: query.trim(),
          count,
          highlight: { enable: true, max_tokens: 300 },
          full_content: { enable: o.content !== false, max_tokens: 1600 },
          ...(o.recency ? { time_range: o.recency } : {}),
          ...(kind === "web" ? { safesearch: "strict" } : {}),
        },
      },
      reply,
    )
    // Octen bills an accepted call even when it reports a business error.
    this.spent += price
    this.calls++
    this.onSpend?.(price, kind)
    requireThat(
      raw.code === 0,
      raw.code === 403 ? "quota" : "partial",
      excerpt(raw.msg ?? "Octen error", 160),
    )
    const hits: Evidence[] = []
    for (const r of raw.data?.results ?? []) {
      if (!publicAddress(r.url) || sensitive(r.title)) continue
      const body = r.full_content && !sensitive(r.full_content) ? redact(r.full_content).trim() : ""
      hits.push({
        title: excerpt(r.title, 220),
        url: r.url,
        snippet: excerpt(redact(r.highlight ?? "").trim(), 900),
        ...(body ? { excerpt: excerpt(body, 2400) } : {}),
        ...(r.time_published ? { published: r.time_published.slice(0, 10) } : {}),
        ...(r.authors ? { source: excerpt(r.authors, 80) } : {}),
        engines: ["octen"],
      })
    }
    return { hits, usd: price, request: raw.request_id }
  }
}

// One page, counted once: scheme, "www.", fragments, trailing slashes and
// tracking parameters do not make a different result.
export function canonical(url: string) {
  const u = new URL(url)
  u.hash = ""
  for (const k of [...u.searchParams.keys()])
    if (/^(?:utm_\w+|ref|ref_src|fbclid|gclid|mc_\w+|srsltid)$/i.test(k)) u.searchParams.delete(k)
  return (u.hostname.replace(/^www\./, "") + u.pathname.replace(/\/+$/, "") + u.search).toLowerCase()
}
// Reciprocal-rank fusion: a page found by both engines rises; within one engine order is kept.
export function fuse(lists: Evidence[][], limit = 10, k = 60) {
  const merged = new Map<string, { e: Evidence; score: number; first: number }>()
  lists.forEach((list, li) =>
    list.forEach((e, rank) => {
      const id = canonical(e.url)
      const prev = merged.get(id)
      if (!prev) {
        merged.set(id, { e: { ...e }, score: 1 / (k + rank + 1), first: li * 1000 + rank })
        return
      }
      prev.score += 1 / (k + rank + 1)
      prev.e.engines = [...new Set([...prev.e.engines, ...e.engines])]
      prev.e.excerpt ??= e.excerpt
      if (!prev.e.snippet) prev.e.snippet = e.snippet
      if (!prev.e.title) prev.e.title = e.title
    }),
  )
  return [...merged.values()]
    .sort((a, b) => b.score - a.score || a.first - b.first)
    .slice(0, limit)
    .map((m) => m.e)
}

export const fusedResult = z.object({
  query: z.string(),
  mode: z.enum(["octen", "codex", "fused"]),
  answer: z.string().optional(),
  results: z.array(evidence),
  engines: z.record(
    z.string(),
    z.object({ ms: z.int(), state: z.string(), n: z.int(), usd: z.number().optional() }),
  ),
  ref: z.string(),
})
export type FusedResult = z.infer<typeof fusedResult>
type Codex = { search(query: string, signal: AbortSignal): Promise<SearchResult> }
export type SearchMode = FusedResult["mode"]
// Octen and the Codex proxy's hosted web_search. "octen" answers from Octen's
// grounded pages and asks Codex only when Octen fails or finds nothing.
// "fused" runs both at once and merges the pages; "codex" is the old path.
export class FusedSearch {
  octen?: Octen
  codex?: Codex
  mode: SearchMode
  constructor(octen: Octen | undefined, codex: Codex | undefined, mode: SearchMode = "octen") {
    requireThat(octen || codex, "missing-capability")
    this.octen = octen
    this.codex = codex
    this.mode = !octen ? "codex" : !codex && mode !== "octen" ? "octen" : mode
  }
  async search(
    query: string,
    o: OctenOptions & { mode?: SearchMode },
    signal: AbortSignal,
  ): Promise<FusedResult> {
    requireThat(searchable(query), "auth", "Search terms must be public")
    const mode = o.mode && (o.mode === "codex" ? this.codex : this.octen) ? o.mode : this.mode
    const engines: FusedResult["engines"] = {}
    const timed = async <T>(
      name: string,
      fn: () => Promise<T>,
      n: (v: T) => number,
      usd?: (v: T) => number,
    ) => {
      const start = performance.now()
      try {
        const v = await fn()
        engines[name] = {
          ms: Math.round(performance.now() - start),
          state: "ok",
          n: n(v),
          ...(usd ? { usd: usd(v) } : {}),
        }
        return v
      } catch (err) {
        engines[name] = {
          ms: Math.round(performance.now() - start),
          state: err instanceof Fault ? err.code : "unavailable",
          n: 0,
        }
        return undefined
      }
    }
    const runOcten = () =>
      this.octen
        ? timed(
            "octen",
            () => this.octen!.search(query, o, signal),
            (v) => v.hits.length,
            (v) => v.usd,
          )
        : Promise.resolve(undefined)
    const runCodex = () =>
      this.codex
        ? timed(
            "codex",
            () => this.codex!.search(query, signal),
            (v) => v.sources.length,
          )
        : Promise.resolve(undefined)
    let octen: Awaited<ReturnType<typeof runOcten>>, codex: Awaited<ReturnType<typeof runCodex>>
    if (mode === "fused") [octen, codex] = await Promise.all([runOcten(), runCodex()])
    else if (mode === "octen") {
      octen = await runOcten()
      if (!octen?.hits.length) codex = await runCodex()
    } else codex = await runCodex()
    const fromCodex: Evidence[] = (codex?.sources ?? []).map((s) => ({
      title: s.title,
      url: s.url,
      snippet: "",
      engines: ["codex"],
    }))
    const results = fuse([octen?.hits ?? [], fromCodex], o.count ?? 8)
    if (!results.length && !codex?.answer) {
      const failed = Object.values(engines).map((e) => e.state)
      throw new Fault(failed.includes("quota") ? "quota" : "partial", "No search results")
    }
    return {
      query: query.trim(),
      mode,
      ...(codex?.answer ? { answer: codex.answer } : {}),
      results,
      engines,
      ref: key("search", mode, sha(JSON.stringify(results.map((r) => r.url))), codex?.ref ?? ""),
    }
  }
}
