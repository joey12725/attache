import { z } from "zod"
import { Fault, minute, Mutex, requireThat } from "../core/util.ts"
import type { Store } from "../core/store.ts"
import type { Http } from "../adapters/http.ts"

// Gemini Live releases come from the account's visible model list. The
// configuration names an unversioned family such as "live". The release is
// the newest stable general-purpose model of that family that supports
// bidiGenerateContent. Specialised variants never qualify. Previews and dated
// snapshots qualify only when no stable release of any kind is listed.
export const liveFamily = z
  .string()
  .regex(/^[a-z]+(?:-[a-z]+)*$/, "Choose an unversioned Live family.")
  .max(40)
export type LiveListing = { name: string; methods: string[] }
export type LiveRelease = {
  model: string
  versions: number[]
  variant: string
  stable: boolean
  dated: number
}
const shape = /^gemini-((?:0|[1-9]\d{0,3})(?:\.(?:0|[1-9]\d{0,3})){0,3})-([a-z][a-z0-9]*(?:-[a-z0-9]+)*)$/
const specialised =
  /(?:^|-)(?:translate|transcribe|transcription|robotics|er|thinking|tts|image|embedding|computer|search)(?:-|$)/
const unstable = /(?:^|-)(?:preview|latest|exp|experimental|alpha|beta)(?:-|$)|\d/

export function parseLive(model: string): LiveRelease | undefined {
  const match = shape.exec(model)
  if (!match) return
  const variant = match[2]
  if (specialised.test(variant)) return
  const date = /(\d{2})-(\d{4})$/.exec(variant)
  return {
    model,
    versions: match[1].split(".").map(Number),
    variant,
    stable: !unstable.test(variant),
    dated: date ? Number(date[2]) * 100 + Number(date[1]) : 0,
  }
}
export function compareLive(a: LiveRelease, b: LiveRelease) {
  for (let i = 0; i < Math.max(a.versions.length, b.versions.length); i++) {
    const n = (a.versions[i] ?? 0) - (b.versions[i] ?? 0)
    if (n !== 0) return n
  }
  return 0
}

export function resolveLive(rows: LiveListing[], family = "live"): LiveRelease {
  requireThat(liveFamily.safeParse(family).success, "bad-input", "Choose an unversioned Live family.")
  const all: LiveRelease[] = []
  for (const row of rows) {
    if (!row.methods.includes("bidiGenerateContent")) continue
    const parsed = parseLive(row.name.replace(/^models\//, ""))
    if (parsed) all.push(parsed)
  }
  const words = family.split("-")
  const loose = all.filter((r) => words.every((w) => r.variant.split("-").includes(w)))
  // Newest stable version first. At one version the exact family name wins
  // over a tier such as "flash-live". Two other tiers at one version are ambiguous.
  const stable = loose
    .filter((r) => r.stable)
    .sort((a, b) => compareLive(b, a) || Number(b.variant === family) - Number(a.variant === family))
  if (stable.length) {
    const [best, next] = stable
    requireThat(
      !next || compareLive(best, next) !== 0 || (best.variant === family && next.variant !== family),
      "missing-capability",
      "No unambiguous current Live release for this family.",
    )
    return best
  }
  // Only when no stable release of the family exists. Prefer variants that
  // still contain the family name, then the newest version and snapshot.
  const pool = loose.length ? loose : all
  pool.sort(
    (a, b) =>
      compareLive(b, a) ||
      Number(b.stable) - Number(a.stable) ||
      Number(a.dated !== 0) - Number(b.dated !== 0) ||
      b.dated - a.dated ||
      (a.model < b.model ? 1 : -1),
  )
  requireThat(pool[0], "missing-capability", "The account lists no Live model.")
  return pool[0]
}

export interface ReleaseMemory {
  get(family: string): string | undefined
  set(family: string, model: string): void
}
export function storeMemory(store: Store): ReleaseMemory {
  return {
    get: (family) => store.get<string>("gemini-live-release", family),
    set: (family, model) => store.put("gemini-live-release", family, model),
  }
}

type Read = (signal: AbortSignal) => Promise<LiveListing[]>
// Remember the highest release seen for each family across restarts. A
// catalog that goes backwards holds the session instead of downgrading.
export class LiveCatalog {
  private read: Read
  private memory?: ReleaseMemory
  private clock: () => number
  private rows: LiveListing[] = []
  private until = 0
  private lock = new Mutex()
  constructor(read: Read, memory?: ReleaseMemory, clock: () => number = Date.now) {
    this.read = read
    this.memory = memory
    this.clock = clock
  }
  expire() {
    this.until = 0
  }
  resolve(family: string, signal: AbortSignal): Promise<LiveRelease> {
    return this.lock.with("inventory", async () => {
      signal.throwIfAborted()
      if (this.clock() >= this.until) {
        const rows = await this.read(signal)
        requireThat(rows.length > 0 && rows.length <= 4000, "missing-capability")
        this.rows = rows
        this.until = this.clock() + minute
      }
      const current = resolveLive(this.rows, family)
      const prior = this.memory?.get(family)
      if (prior !== undefined && prior !== current.model) {
        const seen = parseLive(prior)
        if (!seen || compareLive(current, seen) <= 0) {
          this.expire()
          throw new Fault("model-changed", "The Live catalog lost a newer release. Holding the session.")
        }
      }
      if (prior !== current.model) this.memory?.set(family, current.model)
      return current
    })
  }
}

const page = z.object({
  models: z
    .array(
      z.object({
        name: z.string().min(1).max(256),
        supportedGenerationMethods: z.array(z.string().max(64)).max(64).optional(),
      }),
    )
    .max(4000)
    .default([]),
  nextPageToken: z.string().max(4096).optional(),
})
// GET models, following every page. An incomplete listing is an error.
export async function liveInventory(api: Http, signal: AbortSignal): Promise<LiveListing[]> {
  const rows: LiveListing[] = []
  let token: string | undefined
  for (let n = 0; n < 20; n++) {
    const query = new URLSearchParams({ pageSize: "1000" })
    if (token) query.set("pageToken", token)
    const result = await api.json("models?" + query, { signal }, page)
    for (const m of result.models) rows.push({ name: m.name, methods: m.supportedGenerationMethods ?? [] })
    token = result.nextPageToken || undefined
    if (!token) return rows
  }
  throw new Fault("partial", "The model listing did not end.")
}
