import { z } from "zod"
import { bounded, Fault, minute, Mutex, requireThat } from "../core/util.ts"
import type { Store } from "../core/store.ts"
import { Http, type RequestOptions } from "../adapters/http.ts"

// A routing preference names a family. The concrete release is determined
// only by the visible inventory of the signed-in account or its trusted proxy.
export const families = ["astra", "sol", "luna"] as const
export const familyName = z.enum(families)
export const preference = z.enum(["default", ...families])
// The Codex catalog advertises the levels each release supports; resolveRelease checks them.
export const subscriptionEffort = z.enum(["low", "medium", "high", "xhigh", "max"])
export type Effort = z.infer<typeof subscriptionEffort>
export type Preference = z.infer<typeof preference>
export type Release = { model: string; versions: number[]; family: string }
const release = /^gpt-((?:0|[1-9][0-9]{0,4})(?:\.(?:0|[1-9][0-9]{0,4})){0,3})(?:-([a-z][a-z0-9]{0,23}))?$/
export const subscriptionModel = z
  .string()
  .regex(release)
  .refine(
    (v) =>
      !/(?:preview|alpha|beta|test|experimental|latest|snapshot|canary|deprecated|legacy|nightly|internal)$/.test(
        v,
      ),
  )
export function parseRelease(id: string): Release | undefined {
  if (!subscriptionModel.safeParse(id).success) return
  const match = release.exec(id)!
  return { model: id, versions: match[1].split(".").map(Number), family: match[2] ?? "" }
}
export function compare(a: Release, b: Release) {
  for (let i = 0; i < Math.max(a.versions.length, b.versions.length); i++) {
    const n = (a.versions[i] ?? 0) - (b.versions[i] ?? 0)
    if (n !== 0) return n
  }
  return 0
}
export type Listing = {
  model: string
  isDefault?: boolean
  hidden?: boolean
  deprecated?: boolean
  upgrade?: string | null
  inputModalities?: string[]
  efforts?: string[]
}
export type Needs = { effort?: Effort; image?: boolean }
type Candidate = Listing & Release

export function resolveRelease(entries: Listing[], name: string, needs: Needs = {}): Candidate {
  const candidates: Candidate[] = []
  for (const row of entries) {
    if (row.hidden || row.deprecated || row.upgrade) continue
    const parsed = parseRelease(row.model)
    if (parsed) candidates.push({ ...row, ...parsed })
  }
  const explicit = parseRelease(name)
  let family = explicit?.family ?? preference.safeParse(name).data
  requireThat(family !== undefined, "bad-input", "Choose an available Codex family.")
  if (family === "default") {
    const defaults = candidates.filter((x) => x.isDefault)
    requireThat(
      defaults.length === 1,
      "missing-capability",
      "The signed-in account has no unambiguous recommended model.",
    )
    family = defaults[0].family
  }
  const eligible = candidates.filter((x) => x.family === family).sort((a, b) => compare(b, a))
  const best = eligible[0]
  requireThat(
    best && (!eligible[1] || compare(best, eligible[1]) !== 0),
    "missing-capability",
    "No unambiguous current Codex release for this family.",
  )
  // Resolve first, check capabilities second. Never choose a previous model
  // merely because the current one dropped a capability or a reasoning level.
  requireThat(
    !explicit || best.model === explicit.model,
    "conflict",
    "The requested Codex release has changed. Start a fresh run.",
  )
  requireThat(
    !needs.image || !best.inputModalities || best.inputModalities.includes("image"),
    "missing-capability",
  )
  requireThat(!needs.effort || !best.efforts || best.efforts.includes(needs.effort), "missing-capability")
  return best
}

function assertCurrent(current: Release, previous: Release) {
  requireThat(
    current.family === previous.family &&
      (compare(current, previous) > 0 || current.model === previous.model),
    "model-changed",
    "The catalog lost a newer release. Refusing to downgrade.",
  )
}

// The database is scoped to an installation. Keep one public release name per
// family, independently of thread preferences, credentials and account names.
// Never use this as an inventory or a substitute for a fresh provider read.
export function rememberRelease(store: Store, current: Release) {
  store.tx(() => {
    const id = current.family || "(base)"
    const prior = store.get<unknown>("codex-release", id)
    if (prior !== undefined) {
      const release = typeof prior === "string" && parseRelease(prior)
      requireThat(release, "model-changed", "The Codex release record needs review.")
      assertCurrent(current, release)
      if (prior === current.model) return
    }
    store.put("codex-release", id, current.model)
  })
}

// An absent label supplies no attribution. An explicit disagreement is a
// protocol failure. Never consume a conflicting answer or its proposed tools.
export function checkAttribution(selected: string, reported: unknown, catalog?: CodexCatalog) {
  if (reported === undefined || reported === null || reported === selected) return
  catalog?.expire()
  throw new Fault("model-changed", "The provider reported a different Codex release.")
}

type Read = (signal: AbortSignal) => Promise<Listing[]>
export class CodexCatalog {
  private read: Read
  private clock: () => number
  private until = 0
  private started = -1
  private rows: Listing[] = []
  private highest = new Map<string, Release>()
  private lock = new Mutex()
  private store?: Store
  constructor(read: Read, clock: () => number = Date.now, store?: Store) {
    this.store = store
    this.read = read
    this.clock = clock
  }
  expire() {
    this.until = 0
  }
  private async inspect<T>(use: () => T, signal?: AbortSignal, refresh = false) {
    return bounded(
      10_000,
      async (s) =>
        this.lock.with("inventory", async () => {
          s.throwIfAborted()
          const now = this.clock()
          if (refresh || now >= this.until || now < this.started) {
            this.expire()
            const rows = await this.read(s)
            s.throwIfAborted()
            requireThat(rows.length > 0 && rows.length <= 4000, "missing-capability")
            this.rows = rows
            this.started = now
            this.until = now + minute
          }
          return use()
        }),
      signal,
    )
  }
  private pick(name: string, needs: Needs) {
    const current = resolveRelease(this.rows, name, needs)
    const seen = this.highest.get(current.family)
    try {
      if (seen) assertCurrent(current, seen)
      if (this.store) rememberRelease(this.store, current)
    } catch (error) {
      this.expire()
      throw error
    }
    this.highest.set(current.family, current)
    return current.model
  }
  resolve(name: string, needs: Needs = {}, signal?: AbortSignal, refresh = false) {
    return this.inspect(() => this.pick(name, needs), signal, refresh)
  }
  // One explicit refresh gives all displayed families the same observation.
  // An outage never triggers one retry per row of the menu.
  list(signal?: AbortSignal) {
    return this.inspect(
      () =>
        families.map((family) => {
          try {
            return { family, model: this.pick(family, {}) }
          } catch (e) {
            if (e instanceof Fault && e.code === "missing-capability") return { family, model: "unavailable" }
            if (e instanceof Fault && e.code === "model-changed")
              return { family, model: "held for release verification" }
            throw e
          }
        }),
      signal,
      true,
    )
  }
}
const proxyResponse = z.object({
  data: z
    .array(
      z.object({
        id: z.string().min(1).max(256),
        hidden: z.boolean().optional(),
        deprecated: z.boolean().optional(),
        upgrade: z.string().nullish(),
        owned_by: z.string().optional(),
        input_modalities: z.array(z.string()).optional(),
        supported_reasoning_efforts: z.array(z.string()).optional(),
      }),
    )
    .min(1)
    .max(4000),
  has_more: z.boolean().optional(),
  next_cursor: z.string().nullish(),
})
export async function proxyInventory(api: Http, signal: AbortSignal): Promise<Listing[]> {
  const page = await api.json("models", { signal }, proxyResponse)
  requireThat(!page.has_more && !page.next_cursor, "partial")
  return page.data
    .filter((r) => !r.owned_by || /^(?:openai|codex|chatgpt|system)$/i.test(r.owned_by))
    .map((row) => ({
      model: row.id,
      hidden: row.hidden,
      deprecated: row.deprecated,
      upgrade: row.upgrade,
      inputModalities: row.input_modalities,
      efforts: row.supported_reasoning_efforts,
    }))
}

// Cover all language requests at the boundary, including OCR, page review,
// classification and multimodal input which do not go through chat routing.
export class CodexProxy extends Http {
  catalog: CodexCatalog
  record: (family: string, model: string) => void
  constructor(
    api: Http,
    record: CodexProxy["record"] = () => {},
    now: () => number = Date.now,
    store?: Store,
  ) {
    super(api.base.href, api.auth, api.fetcher)
    this.catalog = new CodexCatalog((s) => proxyInventory(api, s), now, store)
    this.record = record
  }
  override async json<T>(path: string, opts: RequestOptions, schema: z.ZodType<T>): Promise<T> {
    let selected: string | undefined
    const envelope = await super.json(
      path,
      {
        ...opts,
        onModel(model) {
          selected = model
          opts.onModel?.(model)
        },
      },
      z.object({ model: z.unknown().optional() }).passthrough(),
    )
    requireThat(selected, "partial")
    checkAttribution(selected, envelope.model, this.catalog)
    const parsed = schema.safeParse(envelope)
    requireThat(parsed.success, "partial", "Invalid service response")
    return parsed.data
  }
  override async request(path: string, opts: RequestOptions) {
    requireThat(path === "chat/completions" && (!opts.method || opts.method === "POST"), "auth")
    const input = z
      .object({ model: familyName, reasoning_effort: subscriptionEffort.optional() })
      .passthrough()
      .safeParse(opts.body)
    requireThat(input.success, "auth", "Use an approved Codex family.")
    const image =
      Array.isArray(input.data.messages) &&
      input.data.messages.some(
        (m) =>
          Array.isArray(m?.content) &&
          m.content.some((part: { type?: string }) => part?.type === "image_url"),
      )
    const model = await this.catalog.resolve(
      input.data.model,
      { effort: input.data.reasoning_effort, image },
      opts.signal,
    )
    this.record(input.data.model, model)
    opts.onModel?.(model)
    try {
      return await super.request(path, { ...opts, body: { ...input.data, model } })
    } catch (err) {
      if (err instanceof Fault && ["missing-capability", "bad-input", "auth"].includes(err.code))
        this.catalog.expire()
      throw err
    }
  }
}
