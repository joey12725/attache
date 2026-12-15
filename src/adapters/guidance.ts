import { z } from "zod"
import { key, requireThat, sensitive, sha } from "../core/util.ts"
import type { Store } from "../core/store.ts"
import { parseRelease } from "../providers/catalog.ts"
import type { Runner, WorkerBrief } from "../core/types.ts"
import { Guides, official, type GuideRequest } from "../work/guidance.ts"
import { publicAddress } from "./research.ts"
import { readBytes, type Fetcher } from "./http.ts"

const plain = z
  .string()
  .trim()
  .min(1)
  .max(220)
  .refine((x) => !sensitive(x) && !/\p{Cc}/u.test(x))
const pin = z
  .object({
    url: z.string().refine((x) => publicAddress(x) && !new URL(x).search && !new URL(x).hash),
    date: z.iso.date(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict()
const comparison = pin
  .extend({
    task: plain,
    effort: plain,
    latency: z.number().nonnegative(),
    throughput: z.number().positive(),
    price: z.number().nonnegative(),
  })
  .refine((c) => new URL(c.url).hostname === "artificialanalysis.ai")
const binding = pin
  .extend({
    lab: z.enum(["anthropic", "openai", "google"]),
    model: plain,
    version: plain,
    role: plain,
    title: plain,
    expires: z.int().positive(),
    release: pin,
    comparison: comparison.optional(),
    constraints: z.array(plain).min(1).max(4),
  })
  .refine(
    (a) =>
      official(a.lab, a.url) &&
      official(a.lab, a.release.url) &&
      Date.parse(a.date) < a.expires &&
      Date.parse(a.release.date) < a.expires,
  )
export const guides = z
  .array(binding)
  .max(40)
  .refine((a) => new Set(a.map((b) => key(b.model, b.role))).size === a.length)
const lookup = z.object({ model: plain, role: plain }).strict()
type Pin = z.output<typeof pin>
type Binding = z.output<typeof binding>

// Site operators review the short instructions and pin the exact documents.
// Web text is never interpreted as instructions or appended to the brief.
export class WorkerGuidance {
  store: Store
  entries: Binding[]
  models: string[]
  fetch: Fetcher
  resolver: Guides
  resolveModel?: Runner["resolveModel"]
  constructor(
    store: Store,
    bindings: Binding[],
    models: string[],
    fetcher: Fetcher,
    resolveModel?: Runner["resolveModel"],
  ) {
    this.resolveModel = resolveModel
    this.store = store
    this.entries = guides.parse(bindings)
    this.models = [...models]
    this.fetch = fetcher
    requireThat(
      this.entries.every((e) => models.includes(parseRelease(e.model)?.family ?? e.model)),
      "conflict",
    )
    this.resolver = new Guides(store, (q, s) => this.fetchGuide(q, s), key(this.entries))
  }
  private async current(pin: Pin, signal: AbortSignal) {
    if (Date.parse(pin.date) > this.store.clock.now()) return false
    const r = await this.fetch(new URL(pin.url), {
      signal,
      method: "GET",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "error",
    })
    if (
      r.status !== 200 ||
      r.redirected ||
      !/^text\/(?:plain|html|markdown)(?:;|$)/i.test(r.headers.get("content-type") ?? "")
    ) {
      await r.body?.cancel()
      return false
    }
    return sha(await readBytes(r, 2_000_000)) === pin.sha256
  }
  private async fetchGuide(q: GuideRequest, signal: AbortSignal) {
    const pin = this.entries.find(
      (e) => e.lab === q.lab && e.model === q.model && e.version === q.version && e.role === q.role,
    )
    if (!pin || pin.expires <= this.store.clock.now()) return
    const { title, url, date, constraints, expires, comparison: market } = pin
    const [guide, release, verified] = await Promise.all([
      this.current(pin, signal),
      this.current(pin.release, signal),
      market ? this.current(market, signal).catch(() => false) : false,
    ])
    if (!guide || !release) return
    const comparison =
      market && verified
        ? {
            task: market.task,
            effort: market.effort,
            price: market.price,
            latency: market.latency,
            throughput: market.throughput,
            date: market.date,
            source: market.url,
          }
        : undefined
    return { ...q, title, url, date, constraints, expires, comparison }
  }
  async lookup(body: unknown, signal?: AbortSignal) {
    const q = lookup.parse(body)
    let model = this.resolver.match(parseRelease(q.model)?.family ?? q.model, this.models)
    if (model && this.resolveModel) {
      const selected = await this.resolveModel(model, "medium", signal ?? new AbortController().signal)
      if (parseRelease(q.model) && q.model !== selected) return { status: "unavailable", model: q.model }
      model = selected
    }
    const pin = this.entries.find((e) => e.model === model && e.role === q.role)
    if (!pin) return { status: "unavailable", model }
    const { version, lab, role } = pin
    const { status, guide } = await this.resolver.resolve({ model: pin.model, version, lab, role }, signal)
    return {
      status,
      model,
      guide,
      release: guide ? { url: pin.release.url, date: pin.release.date } : undefined,
    }
  }
  async brief(brief: WorkerBrief, signal: AbortSignal) {
    brief.constraints.push(...(await this.constraints(brief.model, signal)))
  }
  async constraints(model: string, signal: AbortSignal) {
    const { guide, status, release } = await this.lookup({ model, role: "builder" }, signal)
    this.store.metric("guidance", status, { role: "builder", model })
    if (!guide || !release || status === "stale") return []
    return [
      "Builder guide (" +
        status +
        ") for " +
        guide.model +
        " " +
        guide.version +
        " · " +
        guide.title +
        " · " +
        guide.date +
        " " +
        guide.url,
      "Release notes · " + release.date + " " + release.url,
      ...guide.constraints,
    ]
  }
}
