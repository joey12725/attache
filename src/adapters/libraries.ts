import { z } from "zod"
import { day, key, minute, requireThat, sensitive } from "../core/util.ts"
import type { Store } from "../core/store.ts"
import type { Grant, Observed } from "../core/types.ts"
import type { Http } from "./http.ts"
import { operationDigest, type Operation, type Proof } from "../work/authority.ts"
import {
  book,
  film,
  type Book,
  type Film,
  type MediaSearch,
  type LibraryPort,
  type LibraryResult,
} from "../work/library.ts"
import { permanent } from "../surfaces/display.ts"

const norm = (s: string) => s.normalize("NFKC").trim().toLocaleLowerCase("en-US").replace(/\s+/g, " ")
type Requested = { target: string; at: number; digest: string; remote?: number }
const num = z.int().positive()
const identity = z
  .string()
  .trim()
  .min(1)
  .max(250)
  .refine((x) => !sensitive(x))
export const libraries = z
  .object({
    books: z.object({ owner: identity }).strict().optional(),
    seerr: z.object({ user: num }).strict().optional(),
  })
  .strict()

// Reserve before submission and lock the resolved identity across intentional
// repeats while the first receipt remains ambiguous. Lookups never enqueue.
abstract class Addition implements LibraryPort {
  api: Http
  store: Store
  constructor(api: Http, store: Store) {
    this.api = api
    this.store = store
  }
  abstract inspect(query: MediaSearch, signal: AbortSignal): Promise<LibraryResult>
  abstract create(id: string, op: Operation, signal: AbortSignal, dispatch: () => boolean): Promise<number>
  abstract read(op: Operation, record: Requested, signal: AbortSignal): Promise<LibraryResult | undefined>
  abstract parse(args: unknown): MediaSearch
  abstract identity(signal: AbortSignal): Promise<void>
  async commit(id: string, op: Operation, grant: Grant, signal: AbortSignal, eligible?: () => boolean) {
    requireThat(
      op.action === "media-add" &&
        op.capability === "internal-write" &&
        grant.resource === op.target &&
        grant.argumentsDigest === operationDigest(op),
      "auth",
    )
    const result = await this.inspect(this.parse(op.args), signal)
    const at = this.store.clock.now(),
      digest = operationDigest(op)
    requireThat(result.state === "missing" && result.target === op.target, "conflict")
    requireThat(
      !signal.aborted && !grant.revokedAt && (!grant.expiresAt || at < Date.parse(grant.expiresAt)),
      "expired",
    )
    const pending: Requested = { target: op.target, at, digest }
    const dispatch = () =>
      this.store.tx(() => {
        const now = this.store.clock.now()
        requireThat(
          eligible?.() !== false &&
            !grant.revokedAt &&
            (!grant.expiresAt || Date.parse(grant.expiresAt) > now) &&
            now >= at &&
            now - at < minute,
          "expired",
        )
        pending.at = now
        requireThat(this.store.add("library-slot", op.target, id, { group: id }), "conflict")
        requireThat(this.store.add("library-submitted", id, pending, { group: op.target }), "unknown")
        return true
      })
    const remote = await this.create(id, op, signal, dispatch)
    this.store.put("library-submitted", id, { ...pending, remote }, { group: op.target })
  }
  async reconcile(id: string, op: Operation, signal: AbortSignal): Promise<Observed<Proof>> {
    const p = this.store.get<Requested>("library-submitted", id)
    if (!p) return "absent"
    requireThat(
      p.target === op.target &&
        p.digest === operationDigest(op) &&
        this.store.get("library-slot", op.target) === id,
      "conflict",
    )
    await this.identity(signal)
    const result = await this.read(op, p, signal)
    if (
      !result ||
      result.target !== op.target ||
      !["available", "queued", "approval", "importing"].includes(result.state)
    )
      return "unknown"
    const now = this.store.clock.now()
    this.store.tx(() => {
      this.store.put("library-receipt", id, result, { due: now + 14 * day })
      this.store.put("library-slot", op.target, id, { group: id, due: now + 14 * day })
      this.store.put("library-submitted", id, p, { group: op.target, due: now + 14 * day })
    })
    return {
      key: id,
      target: op.target,
      state: result.state === "available" ? "complete" : "accepted",
      at: now,
      ref: result.ref,
    }
  }
}

const present = z.object({
  service: identity,
  state: z.string(),
  item_id: z.string().optional(),
  url: z.string().optional(),
})
const representation = z.object({
  id: num,
  format: z.string(),
  state: z.string(),
  presence: z.array(present).optional(),
})
const request = z.object({
  id: num,
  title: identity,
  author: z.string(),
  volume: z.string().optional(),
  kind: z.string(),
  constraints: z.record(z.string(), z.unknown()).optional(),
  representations: z.array(representation),
})
type Row = z.infer<typeof request>
// A generic book-request service over HTTP. The base URL ends in /agent and
// identifies the resource; every call carries it in X-Book-Resource.
//   GET me        -> { owner, service: "books", resource }
//   GET requests  -> paged requests (limit, offset, sort, q), each with
//                    representations per format and their presence state
//   POST requests -> { items: [{ title, author, kind, volume, formats }] } with an
//                    Idempotency-Key; replies { id, request_ids: [one id] }
export class BookRequests extends Addition {
  owner: string
  resource: string
  constructor(api: Http, store: Store, owner: string) {
    super(api, store)
    this.owner = identity.parse(owner)
    this.resource = api.base.href.replace(/\/$/, "")
    requireThat(this.resource.endsWith("/agent"), "auth")
  }
  parse = (args: unknown) => book.parse(args)
  headers() {
    return { "X-Book-Resource": this.resource }
  }
  async identity(signal: AbortSignal) {
    await this.api.json(
      "me",
      { signal, headers: this.headers() },
      z.object({
        owner: z.literal(this.owner),
        service: z.literal("books"),
        resource: z.literal(this.resource),
      }),
    )
  }
  target(q: Book) {
    return "books." + key(this.owner, this.resource, q.kind, norm(q.title), norm(q.author), q.volume)
  }
  async rows(q: Book, signal: AbortSignal) {
    const rows: Row[] = [],
      seen = new Set<number>()
    for (let offset = 0; offset < 1000; offset += 100) {
      const query = new URLSearchParams({ limit: "100", offset: String(offset), sort: "title", q: q.title })
      const batch = await this.api.json(
        "requests?" + query,
        { signal, headers: this.headers() },
        z.array(request).max(100),
      )
      for (const row of batch) {
        requireThat(!seen.has(row.id), "partial")
        seen.add(row.id)
        if (
          norm(row.title) === norm(q.title) &&
          norm(row.author) === norm(q.author) &&
          row.kind === (q.kind === "manga" ? "manga" : "book") &&
          (row.volume ?? "") === String(q.volume ?? "") &&
          row.representations.some((r) => r.format === q.kind)
        )
          rows.push(row)
      }
      if (batch.length < 100) return rows
    }
    throw Error("Incomplete library search")
  }
  interpret(q: Book, rows: Row[], remote?: number): LibraryResult {
    const target = this.target(q),
      ref = key(
        target,
        rows.map((r) => r.id),
      )
    const matching = rows.filter((row) => remote === undefined || row.id === remote)
    if (!matching.length) return { ref, target, state: remote ? "unknown" : "missing" }
    const row = matching[0],
      formats = row.representations.filter((x) => x.format === q.kind)
    if (matching.length !== 1 || formats.length !== 1 || Object.values(row.constraints ?? {}).some(Boolean))
      return { ref, target, state: "ambiguous" }
    const format = formats[0],
      result = { ref: "books." + row.id + "." + format.id, target }
    if (format.state === "available") {
      const actual = format.presence?.find(
        (p) => p.state === "available" && !!(p.item_id || (p.url && permanent(p.url))),
      )
      if (!actual) return { ...result, state: "unknown" }
      const url = actual.url && permanent(actual.url) ? actual.url : undefined
      return { ...result, state: "available", url }
    }
    if (["importing", "import_pending"].includes(format.state)) return { ...result, state: "importing" }
    if (
      [
        "permanent_failure",
        "cancelled",
        "canceled",
        "blocked",
        "failed",
        "missing",
        "waiting_library",
        "waiting_allowance",
        "retryable_failure",
      ].includes(format.state)
    )
      return { ...result, state: "blocked" }
    if (
      [
        "queued",
        "processing",
        "running",
        "resolving",
        "searching",
        "downloading",
        "transferring",
        "staging",
        "waiting_provider",
        "converting",
        "claimed",
      ].includes(format.state)
    )
      return { ...result, state: "queued" }
    return { ...result, state: "unknown" }
  }
  async inspect(input: MediaSearch, signal: AbortSignal) {
    const q = this.parse(input)
    await this.identity(signal)
    return this.interpret(q, await this.rows(q, signal))
  }
  async create(id: string, op: Operation, signal: AbortSignal, eligible: () => boolean) {
    const q = this.parse(op.args)
    requireThat(op.target === this.target(q), "auth")
    const item = {
      title: q.title,
      author: q.author,
      kind: q.kind === "manga" ? "manga" : "book",
      volume: q.volume ? String(q.volume) : undefined,
      formats: [q.kind],
    }
    const result = await this.api.json(
      "requests",
      { signal, eligible, headers: { ...this.headers(), "Idempotency-Key": id }, body: { items: [item] } },
      z.object({
        id: num,
        request_ids: z.array(num).length(1),
        errors: z.array(z.unknown()).max(0).optional(),
      }),
    )
    return result.request_ids[0]
  }
  async read(op: Operation, record: Requested, signal: AbortSignal) {
    const q = this.parse(op.args)
    return this.interpret(q, await this.rows(q, signal), record.remote)
  }
}

const names = {
  title: z.string().optional(),
  name: z.string().optional(),
  releaseDate: z.string().nullish(),
  firstAirDate: z.string().nullish(),
}
const listing = z.object({ id: num, mediaType: z.string(), ...names })
const match = (q: Film, v: z.infer<typeof listing>) =>
  v.mediaType === q.kind &&
  norm((q.kind === "movie" ? v.title : v.name) ?? "") === norm(q.title) &&
  (!q.year || String(q.kind === "movie" ? v.releaseDate : v.firstAirDate).startsWith(q.year + "-"))
const season = z.object({ seasonNumber: z.int(), status: z.int().optional() })
const requestStatus = z.object({
  id: num,
  type: z.string(),
  status: z.int(),
  is4k: z.boolean(),
  requestedBy: z.object({ id: num }),
  seasons: z.array(season).nullish(),
  createdAt: z.string().optional(),
})
const detail = z.object({
  id: num,
  ...names,
  externalIds: z.object({ tvdbId: num.nullish() }).optional(),
  seasons: z.array(season).optional(),
  mediaInfo: z
    .object({
      tmdbId: num,
      status: z.int(),
      requests: z.array(requestStatus).optional(),
      seasons: z.array(season).optional(),
    })
    .nullish(),
})
type Details = z.output<typeof detail>
const requested = requestStatus.extend({ media: z.object({ tmdbId: num }) })
export class Seerr extends Addition {
  user: number
  constructor(api: Http, store: Store, user: number) {
    super(api, store)
    this.user = num.parse(user)
    requireThat(api.base.pathname.endsWith("/api/v1/"), "auth")
  }
  parse = (args: unknown) => film.parse(args)
  async identity(signal: AbortSignal) {
    await this.api.json("auth/me", { signal }, z.object({ id: z.literal(this.user) }))
  }
  target(q: Film, id: number) {
    return "seerr." + key(this.api.base.href, this.user, q.kind, id, q.season)
  }
  accepts(q: Film, row: z.output<typeof requestStatus>) {
    return (
      row.type === q.kind && !row.is4k && (!q.season || row.seasons?.some((s) => s.seasonNumber === q.season))
    )
  }
  async search(q: Film, signal: AbortSignal) {
    const found = new Set<number>()
    for (let page = 1; page <= 5; page++) {
      const query = new URLSearchParams({ query: q.title, page: String(page) })
      const result = await this.api.json(
        "search?" + query,
        { signal },
        z.object({
          page: z.literal(page),
          totalPages: z.int().nonnegative(),
          results: z.array(listing).max(100),
        }),
      )
      for (const m of result.results) if (match(q, m)) found.add(m.id)
      if (result.totalPages <= page || found.size > 1) return [...found]
    }
    throw Error("Incomplete title search")
  }
  async details(q: Film, id: number, signal: AbortSignal) {
    const d = await this.api.json(q.kind + "/" + id, { signal }, detail)
    requireThat(
      d.id === id &&
        match(q, { ...d, mediaType: q.kind }) &&
        (!d.mediaInfo || d.mediaInfo.tmdbId === id) &&
        (!q.season || d.seasons?.some((s) => s.seasonNumber === q.season)),
      "conflict",
    )
    return d
  }
  interpret(q: Film, d: Details): LibraryResult {
    const target = this.target(q, d.id),
      v = d.mediaInfo,
      ref = q.kind + "." + d.id + (q.season ? "." + q.season : "")
    const status = q.season ? v?.seasons?.find((s) => s.seasonNumber === q.season)?.status : v?.status
    if (v?.status === 6) return { target, ref, state: "blocked" }
    if (status === 5)
      return {
        target,
        ref,
        state: "available",
        url: new URL("../../" + q.kind + "/" + d.id, this.api.base).href,
      }
    const requests = v?.requests?.filter((r) => this.accepts(q, r)) ?? []
    const open = requests.filter((x) => x.status === 1 || x.status === 2)
    if (open.length === 1)
      return { ref: "seerr." + open[0].id, target, state: open[0].status === 1 ? "approval" : "queued" }
    if (requests.length || open.length > 1) return { target, ref, state: "blocked" }
    if ((status && status !== 1) || (v?.status && ![1, 2, 3, 4, 5].includes(v.status)))
      return { target, ref, state: "unknown" }
    return { target, ref, state: "missing" }
  }
  async locate(q: Film, signal: AbortSignal): Promise<LibraryResult & { details?: Details }> {
    const found = await this.search(q, signal)
    if (found.length !== 1)
      return { ref: key(q), state: found.length ? ("ambiguous" as const) : ("missing" as const) }
    const d = await this.details(q, found[0], signal)
    return { ...this.interpret(q, d), details: d }
  }
  async inspect(input: MediaSearch, signal: AbortSignal): Promise<LibraryResult> {
    await this.identity(signal)
    const { state, target, ref, url } = await this.locate(this.parse(input), signal)
    return { state, target, ref, url }
  }
  async create(_id: string, op: Operation, signal: AbortSignal, eligible: () => boolean) {
    const q = this.parse(op.args)
    const located = await this.locate(q, signal)
    requireThat(
      located.target === op.target && located.state === "missing" && located.details && !signal.aborted,
      "conflict",
    )
    const d = located.details
    requireThat(!q.season || d.externalIds?.tvdbId, "missing-capability")
    const result = await this.api.json(
      "request",
      {
        signal,
        eligible,
        body: {
          mediaType: q.kind,
          mediaId: d.id,
          is4k: false,
          ...(q.season ? { tvdbId: d.externalIds!.tvdbId, seasons: [q.season] } : {}),
        },
      },
      z.object({ id: num }),
    )
    return result.id
  }
  async read(op: Operation, p: Requested, signal: AbortSignal): Promise<LibraryResult | undefined> {
    const q = this.parse(op.args),
      located = await this.locate(q, signal)
    if (located.target !== p.target || !located.details) return
    const d = located.details
    if (located.state === "available") return this.interpret(q, d)
    const possible =
      d.mediaInfo?.requests?.filter(
        (r) =>
          this.accepts(q, r) &&
          r.requestedBy.id === this.user &&
          r.createdAt &&
          Date.parse(r.createdAt) >= p.at - minute &&
          Date.parse(r.createdAt) <= this.store.clock.now() + minute,
      ) ?? []
    const id = p.remote ?? (possible.length === 1 ? possible[0].id : undefined)
    if (!id) return
    const r = await this.api.json("request/" + id, { signal }, requested)
    if (
      !this.accepts(q, r) ||
      r.media.tmdbId !== d.id ||
      r.id !== id ||
      r.requestedBy.id !== this.user ||
      (q.season && r.seasons?.length !== 1) ||
      ![1, 2].includes(r.status)
    )
      return
    return { target: p.target, ref: "seerr." + id, state: r.status === 1 ? "approval" : "queued" }
  }
}
