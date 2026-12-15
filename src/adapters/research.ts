import { Worker } from "node:worker_threads"
import { isIP } from "node:net"
import { z } from "zod"
import {
  excerpt,
  Fault,
  key,
  parallel,
  redact,
  requireThat,
  safeURL,
  sensitive,
  sha,
  type Clock,
} from "../core/util.ts"
import { Http, readBytes, type Fetcher } from "./http.ts"

const clean = z
  .string()
  .trim()
  .min(1)
  .max(240)
  .refine((x) => !sensitive(x) && !/\p{Cc}|\[(?:removed|credential removed)\]/u.test(x))
const siteKey = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/)
const version = z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/)
export function publicAddress(text: string) {
  if (!safeURL(text) || text.length > 1500 || /[\s<>\\]|[\p{Cc}\p{Cf}]/u.test(text)) return false
  const url = new URL(text)
  return (
    !url.port &&
    url.hostname.includes(".") &&
    !url.hostname.endsWith(".") &&
    !isIP(url.hostname.replace(/^\[|\]$/g, "")) &&
    !/(?:^|\.)(?:internal|local|localhost|lan|home|onion|arpa)$/i.test(url.hostname) &&
    ![...url.searchParams.keys()].some((k) =>
      /code|key|sig|auth|token|session|credential|password|redirect|email|cookie|claim/i.test(k),
    ) &&
    !/(?:^|\/)(?:credentials?|sessions?|callback|logout|unsubscribe|verify|reset|invites?|claim)(?:\/|$)/i.test(
      url.pathname,
    )
  )
}
const origin = z.string().refine((v) => publicAddress(v) && new URL(v).origin === v)
export const researchConfig = z
  .object({
    pages: z
      .object({ owned: siteKey, domains: z.array(origin).max(100).default([]) })
      .strict()
      .optional(),
    web: z
      .object({ search: z.boolean(), origins: z.array(origin).max(250) })
      .strict()
      .optional(),
  })
  .strict()
type Settings = z.infer<typeof researchConfig>
const meta = z.object({
  slug: siteKey,
  siteUrl: z.string(),
  status: z.literal("active"),
  currentVersionId: version,
  expiresAt: z.string().nullable(),
  manifest: z
    .array(
      z.object({ path: z.string(), size: z.int().nonnegative(), hash: z.string().regex(/^[a-f0-9]{64}$/i) }),
    )
    .nonempty(),
})
const owned = z.object({
  slug: siteKey,
  siteUrl: z.string(),
  primaryUrl: z.string().nullish(),
  displayName: z.string().max(400).nullish(),
  ownership: z.literal("owned"),
  currentVersionId: version,
  indexedVersionId: version.nullish(),
  matchedFields: z.array(z.string()).optional(),
})
const headers = { "X-HereNow-Client": "attache/owner" }
export const pageResult = z.object({
  title: z.string(),
  slug: siteKey,
  url: z.string(),
  version,
  ref: z.string(),
  checked: z.int(),
})
export const pageList = z.object({
  state: z.enum(["matches", "empty", "partial"]),
  items: z.array(pageResult),
})
export class OwnerPages {
  api: Http
  binding: NonNullable<Settings["pages"]>
  clock: Clock
  constructor(api: Http, binding: NonNullable<Settings["pages"]>, clock: Clock) {
    requireThat(["https://here.now/", "https://api.here.now/"].includes(api.base.href), "auth")
    this.api = api
    this.binding = binding
    this.clock = clock
  }
  async details(slug: string, signal: AbortSignal) {
    const item = await this.api.json("api/v1/publish/" + siteKey.parse(slug), { signal, headers }, meta)
    requireThat(
      item.slug === slug &&
        item.siteUrl === "https://" + slug + ".here.now/" &&
        item.manifest.some((f) => f.size > 0) &&
        (item.expiresAt === null || Date.parse(item.expiresAt) > this.clock.now()),
      "conflict",
    )
    return item
  }
  async search(query: string, signal: AbortSignal): Promise<z.infer<typeof pageList>> {
    const q = clean.parse(query)
    requireThat(q.length > 1, "bad-input")
    // Check ownership independently before sending the private search terms.
    await this.details(this.binding.owned, signal)
    const r = await this.api.json(
      "api/v1/publishes/search?q=" + encodeURIComponent(q) + "&limit=6",
      { signal, headers },
      z.object({ query: z.literal(q), results: z.array(owned).max(6), nextCursor: z.string().nullish() }),
    )
    const candidates = await parallel(r.results, 3, async (hit) => {
      try {
        const current = await this.details(hit.slug, signal)
        if (
          hit.currentVersionId !== current.currentVersionId ||
          hit.siteUrl !== current.siteUrl ||
          (hit.matchedFields?.includes("content") && hit.indexedVersionId !== current.currentVersionId)
        )
          return
        const custom = hit.primaryUrl
        const url =
          custom && publicAddress(custom) && this.binding.domains.some((d) => custom === d + "/")
            ? custom
            : hit.siteUrl
        const label = clean.safeParse(hit.displayName)
        return {
          title: label.success ? label.data : hit.slug,
          url,
          slug: hit.slug,
          version: current.currentVersionId,
          checked: this.clock.now(),
          ref: key(hit.slug, current.currentVersionId, current.manifest),
        }
      } catch {
        return
      }
    })
    const items = candidates.filter((v) => !!v)
    requireThat(new Set(items.map((i) => i.slug)).size === items.length, "partial")
    return {
      state:
        r.nextCursor || items.length !== candidates.length ? "partial" : items.length ? "matches" : "empty",
      items,
    }
  }
}
const words = (text: string) =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? []
export function publicQuery(query: string, user: string) {
  if (
    !clean.safeParse(query).success ||
    query.length < 2 ||
    /[@]|https?:|[\d -]{8,}|\b(?:personal|bank|token|password|passphrase|credit card|private|confidential|my account)\b/i.test(
      query,
    )
  )
    return false
  const supplied = new Set(words(user))
  return !!supplied.size && words(query).length > 0 && words(query).every((t) => supplied.has(t))
}
export const publicHit = z.object({
  title: z.string(),
  url: z.string(),
  description: z.string(),
  readable: z.boolean(),
  ref: z.string(),
})
export const article = z.object({
  url: z.string(),
  text: z.string(),
  ref: z.string(),
  at: z.int(),
  truncated: z.boolean(),
})
export function extractText(html: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const worker = new Worker(new URL("./public-text.ts", import.meta.url), {
    workerData: html,
    env: {},
    resourceLimits: { maxOldGenerationSizeMb: 96, stackSizeMb: 4 },
  })
  return new Promise<string>((resolve, reject) => {
    const stop = () => reject(new Fault("cancelled"))
    signal.addEventListener("abort", stop, { once: true })
    worker.once("message", resolve)
    worker.once("error", () => reject(new Fault("partial")))
    worker.once("exit", () => {
      signal.removeEventListener("abort", stop)
      reject(new Fault("partial"))
    })
  }).finally(() => worker.terminate())
}
export class PublicResearch {
  origins: Set<string>
  searchApi?: Http
  fetcher: Fetcher
  clock: Clock
  constructor(
    config: NonNullable<Settings["web"]>,
    clock: Clock,
    fetcher: Fetcher = fetch,
    searchApi?: Http,
  ) {
    // Brave or Octen (https://docs.octen.ai), whichever the search binding names.
    requireThat(
      !config.search ||
        ["https://api.search.brave.com/", "https://api.octen.ai/"].includes(searchApi?.base.href ?? ""),
      "auth",
    )
    this.searchApi = config.search ? searchApi : undefined
    this.fetcher = fetcher
    this.clock = clock
    this.origins = new Set(config.origins)
    requireThat(
      config.origins.every((url) => origin.safeParse(url).success),
      "auth",
    )
  }
  async search(query: string, user: string, signal: AbortSignal) {
    requireThat(this.searchApi, "missing-capability")
    requireThat(publicQuery(query, user), "auth")
    if (this.searchApi.base.href === "https://api.octen.ai/") return this.octen(query, signal)
    const queryString = new URLSearchParams({ q: query, count: "8", text_decorations: "false" })
    const data = await this.searchApi.json(
      "res/v1/web/search?" + queryString,
      { signal },
      z.object({
        web: z.object({
          results: z
            .array(z.object({ url: z.string(), title: z.string(), description: z.string().optional() }))
            .max(30),
        }),
      }),
    )
    return data.web.results.flatMap((x) => {
      if (!publicAddress(x.url) || sensitive(x.title) || sensitive(x.description ?? "")) return []
      return [
        {
          title: excerpt(x.title, 220),
          url: x.url,
          description: excerpt(x.description ?? "", 650),
          readable: this.origins.has(new URL(x.url).origin),
          ref: key(x.url, x.title, x.description),
        },
      ]
    })
  }
  private async octen(query: string, signal: AbortSignal) {
    const data = await this.searchApi!.json(
      "search",
      {
        signal,
        method: "POST",
        body: { query, count: 8, highlight: { enable: true, max_tokens: 300 }, safesearch: "strict" },
      },
      z.object({
        code: z.literal(0),
        data: z.object({
          results: z
            .array(z.object({ url: z.string(), title: z.string(), highlight: z.string().optional() }))
            .max(30),
        }),
      }),
    )
    return data.data.results.flatMap((x) => {
      if (!publicAddress(x.url) || sensitive(x.title) || sensitive(x.highlight ?? "")) return []
      return [
        {
          title: excerpt(x.title, 220),
          url: x.url,
          description: excerpt(x.highlight ?? "", 650),
          readable: this.origins.has(new URL(x.url).origin),
          ref: key(x.url, x.title, x.highlight),
        },
      ]
    })
  }
  async read(url: string, signal: AbortSignal) {
    requireThat(publicAddress(url) && this.origins.has(new URL(url).origin), "auth")
    const r = await this.fetcher(new URL(url), {
      method: "GET",
      redirect: "error",
      referrerPolicy: "no-referrer",
      credentials: "omit",
      headers: { accept: "text/html, text/plain, text/markdown" },
      signal,
    })
    const type = r.headers.get("content-type")?.split(";")[0].toLowerCase()
    if (!r.ok || r.redirected || !type || !["text/html", "text/plain", "text/markdown"].includes(type)) {
      await r.body?.cancel()
      throw new Fault("partial")
    }
    const bytes = await readBytes(r, 1_000_000)
    const value = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    const content = redact(type === "text/html" ? await extractText(value, signal) : value).trim()
    requireThat(content.length && !content.includes("\u0000"), "partial")
    const text = excerpt(content, 11_000)
    return {
      url,
      text,
      truncated: text.length !== content.length,
      at: this.clock.now(),
      ref: key(url, sha(bytes)),
    }
  }
}
export type Research = { pages?: OwnerPages; web?: PublicResearch }
