import { z } from "zod"
import { excerpt, Fault, key, redact, requireThat, sensitive, sha, type Clock } from "../core/util.ts"
import { CodexCatalog, proxyInventory, type familyName } from "../providers/catalog.ts"
import { Http, readBytes, type Fetcher } from "./http.ts"
import { extractText, publicAddress } from "./research.ts"

// Grounded web search through the model proxy's Responses API with the
// hosted web_search tool. It
// uses the subscription the proxy already holds, so it costs nothing extra
// and needs no search-engine key. The model family resolves live from the
// proxy's own inventory; no release is chosen here.
const annotation = z
  .object({ type: z.string(), url: z.string().optional(), title: z.string().optional() })
  .passthrough()
const responses = z.object({
  model: z.string().optional(),
  status: z.string().optional(),
  output: z
    .array(
      z
        .object({
          type: z.string(),
          content: z
            .array(
              z
                .object({
                  type: z.string(),
                  text: z.string().optional(),
                  annotations: z.array(annotation).optional(),
                })
                .passthrough(),
            )
            .optional(),
        })
        .passthrough(),
    )
    .max(200),
})
export const searchResult = z.object({
  answer: z.string(),
  sources: z.array(z.object({ url: z.string(), title: z.string() })),
  searches: z.int(),
  model: z.string(),
  ref: z.string(),
})
export type SearchResult = z.infer<typeof searchResult>
// Private material never leaves in a query.
const privateTerms =
  /[@]|\b\d[\d ().+-]{7,}\d\b|\b(?:password|passphrase|token|api[ _-]?key|secret|bank|account number|ssn|social security|credit card|my address|home address)\b/i
type Family = z.infer<typeof familyName>
export function searchable(query: string) {
  return query.trim().length >= 2 && query.length <= 400 && !sensitive(query) && !privateTerms.test(query)
}
export function parseSearch(raw: z.infer<typeof responses>, model: string): SearchResult {
  let answer = "",
    searches = 0
  const sources = new Map<string, string>()
  for (const item of raw.output) {
    if (item.type === "web_search_call") searches++
    if (item.type !== "message") continue
    for (const part of item.content ?? []) {
      answer += part.text ?? ""
      for (const a of part.annotations ?? [])
        if (a.type === "url_citation" && a.url && publicAddress(a.url) && !sources.has(a.url))
          sources.set(a.url, excerpt(a.title ?? "", 200))
    }
  }
  requireThat(answer.trim(), "partial", "The search returned no text")
  const text = excerpt(redact(answer).trim(), 8000)
  return {
    answer: text,
    sources: [...sources].slice(0, 12).map(([url, title]) => ({ url, title })),
    searches,
    model,
    ref: key("web", sha(text)),
  }
}
export class ProxySearch {
  api: Http
  catalog: CodexCatalog
  family: Family
  constructor(api: Http, family: Family = "luna", clock: Clock = { now: Date.now }) {
    this.api = api
    this.family = family
    this.catalog = new CodexCatalog(
      (s) => proxyInventory(api, s),
      () => clock.now(),
    )
  }
  async search(query: string, signal: AbortSignal): Promise<SearchResult> {
    requireThat(searchable(query), "auth", "Search terms must be public")
    const model = await this.catalog.resolve(this.family, {}, signal)
    const raw = await this.api.json(
      "responses",
      {
        signal,
        method: "POST",
        body: {
          model,
          input:
            "Search the web and answer briefly with current facts. Cite sources.\n\nQuery: " + query.trim(),
          tools: [{ type: "web_search" }],
          store: false,
        },
      },
      responses,
    )
    return parseSearch(raw, model)
  }
}

// Public page fetch. Only public HTTPS hosts, at most three redirects, each
// rechecked. Text only, redacted and bounded.
export const pageText = z.object({
  url: z.string(),
  text: z.string(),
  truncated: z.boolean(),
  ref: z.string(),
})
export async function fetchPublic(url: string, signal: AbortSignal, fetcher: Fetcher = fetch) {
  let current = url
  for (let hop = 0; hop <= 3; hop++) {
    requireThat(publicAddress(current), "auth", "Only public HTTPS pages")
    const r = await fetcher(new URL(current), {
      method: "GET",
      redirect: "manual",
      referrerPolicy: "no-referrer",
      credentials: "omit",
      headers: {
        accept: "text/html, text/plain, text/markdown",
        "user-agent": "Mozilla/5.0 (compatible; attache-lab)",
      },
      signal,
    })
    if (r.status >= 300 && r.status < 400 && r.headers.get("location")) {
      await r.body?.cancel()
      current = new URL(r.headers.get("location")!, current).href
      continue
    }
    const type = r.headers.get("content-type")?.split(";")[0].trim().toLowerCase()
    if (!r.ok || !type || !["text/html", "text/plain", "text/markdown"].includes(type)) {
      await r.body?.cancel()
      throw new Fault(r.status === 404 ? "missing-capability" : "partial")
    }
    const bytes = await readBytes(r, 2_000_000)
    const value = new TextDecoder("utf-8").decode(bytes)
    const content = redact(type === "text/html" ? await extractText(value, signal) : value).trim()
    requireThat(content.length, "partial")
    const text = excerpt(content, 10_000)
    return { url: current, text, truncated: text.length !== content.length, ref: key(current, sha(bytes)) }
  }
  throw new Fault("partial", "Too many redirects")
}
