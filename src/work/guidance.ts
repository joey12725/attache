import type { Store } from "../core/store.ts"
import { bounded, day, key, safeURL, sensitive } from "../core/util.ts"

export const aliases = [
  ["anthropic", "fable"],
  ["anthropic", "opus"],
  ["anthropic", "sonnet"],
  ["anthropic", "haiku"],
  ["openai", "astra"],
  ["openai", "sol"],
  ["openai", "luna"],
  ["openai", "terra"],
  ["google", "neon"],
]
export type GuideRequest = { lab: string; model: string; version: string; role: string }
export type Guide = GuideRequest & {
  title: string
  url: string
  date: string
  constraints: string[]
  expires: number
  comparison?: {
    source: string
    date: string
    task: string
    effort: string
    latency: number
    throughput: number
    price: number
  }
}
const domains: Record<string, string[]> = {
  anthropic: ["platform.claude.com", "docs.anthropic.com", "www.anthropic.com"],
  openai: ["developers.openai.com", "platform.openai.com", "openai.com"],
  google: ["ai.google.dev", "cloud.google.com", "deepmind.google"],
}
export const official = (lab: string, url: string) =>
  Object.hasOwn(domains, lab) &&
  safeURL(url) &&
  !new URL(url).port &&
  domains[lab].includes(new URL(url).hostname)
export class Guides {
  store: Store
  fetch: (q: GuideRequest, s: AbortSignal) => Promise<Guide | undefined>
  scope: string
  constructor(store: Store, fetch: Guides["fetch"], scope = "default") {
    this.store = store
    this.fetch = fetch
    this.scope = scope
  }
  async resolve(q: GuideRequest, signal?: AbortSignal) {
    const id = key(this.scope, q),
      now = this.store.clock.now(),
      cache = this.store.get<Guide>("guide", id)
    if (cache && cache.expires > now) return { status: "cached", guide: cache }
    const fresh = await bounded(1200, (s) => this.fetch(q, s), signal).catch(() => undefined)
    if (
      fresh &&
      fresh.lab === q.lab &&
      fresh.model === q.model &&
      fresh.version === q.version &&
      fresh.role === q.role &&
      official(q.lab, fresh.url) &&
      Date.parse(fresh.date) <= now &&
      fresh.expires > now &&
      !sensitive(JSON.stringify(fresh)) &&
      fresh.constraints.length &&
      fresh.title
    ) {
      const guide = { ...fresh, expires: Math.min(fresh.expires, now + 14 * day) }
      if (
        guide.comparison &&
        (!safeURL(guide.comparison.source) ||
          new URL(guide.comparison.source).hostname !== "artificialanalysis.ai" ||
          !(Date.parse(guide.comparison.date) <= now))
      )
        delete guide.comparison
      this.store.put("guide", id, guide, { due: guide.expires })
      return { status: "fresh", guide }
    }
    return cache ? { status: "stale", guide: cache } : { status: "unavailable", guide: undefined }
  }
  match(name: string, available: string[]) {
    const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "")
    const target = normalize(name)
    if (!target) return
    const exact = available.filter((id) => normalize(id) === target)
    if (exact.length) return exact.length === 1 ? exact[0] : undefined
    const choices = available.filter((id) =>
      id
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .includes(target),
    )
    return choices.length === 1 ? choices[0] : undefined
  }
}
