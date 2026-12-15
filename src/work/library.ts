import { libraryFollowup, rememberLibrary } from "./library-followups.ts"
import { z } from "zod"
import type { Context, Runtime } from "../core/runtime.ts"
import type { Outcome } from "../core/types.ts"
import { bounded, key, minute, requireThat, sensitive } from "../core/util.ts"
import { operationDigest, type Committer, type Effect, type Operation } from "./authority.ts"
import { lateReceipts, waitForReceipt } from "./receipts.ts"

const field = z
  .string()
  .trim()
  .min(1)
  .max(180)
  .refine((x) => !sensitive(x) && !/\p{Cc}|\[.*removed.*\]|https?:|[<>]/iu.test(x))
export const book = z
  .object({
    kind: z.enum(["ebook", "audio", "manga"]),
    title: field,
    author: field,
    volume: z.int().min(1).max(9999).optional(),
  })
  .strict()
export const film = z
  .object({
    kind: z.enum(["movie", "tv"]),
    title: field,
    year: z.int().min(1880).max(2100).optional(),
    season: z.int().min(1).max(200).optional(),
  })
  .strict()
  .refine((x) => (x.kind === "movie" ? !x.season : !!x.season))
export const mediaSearch = z.union([book, film])
export type Book = z.output<typeof book>
export type Film = z.output<typeof film>
export type MediaSearch = z.output<typeof mediaSearch>
export type LibraryResult = {
  state: "missing" | "ambiguous" | "blocked" | "available" | "queued" | "approval" | "importing" | "unknown"
  ref: string
  url?: string
  target?: string
}
export interface LibraryPort extends Committer {
  inspect(q: MediaSearch, signal: AbortSignal): Promise<LibraryResult>
}
export const describe = (q: MediaSearch) =>
  "author" in q
    ? q.title +
      (q.volume ? " vol. " + q.volume : "") +
      " by " +
      q.author +
      " (" +
      (q.kind === "audio" ? "audiobook" : q.kind) +
      ")"
    : q.title + (q.year ? " (" + q.year + ")" : "") + (q.season ? ", season " + q.season : "")
const match =
  /^(?:please )?(request|get me|add|check|find|is) (?:me )?(?:the |an? )?(ebook|e-book|audiobook|audio book|manga|movie|film|season \d{1,3} of)\s+(.+?)\s*(?:(?:in|to) (?:the |my )?library)?[?.!]?$/i
const trim = (s: string) => s.trim().replace(/^["“](.+)["”]$/, "$1")
export function mediaRequest(text: string) {
  const m = match.exec(text)
  if (!m) return
  const add = /^(?:request|get me|add)$/i.test(m[1])
  const type = m[2].toLowerCase(),
    spec = m[3].trim()
  const tv = type.startsWith("season")
  const failed = { add, query: undefined }
  if (
    /(?:\b(?:maybe|if|unless|instead|or|cancel|not|except|all seasons|4k)\b|\s(?:and|&)\s+(?:the )?(?:movie|film|season|ebook|audiobook)\b|[;\n])/i.test(
      spec,
    ) ||
    (add && text.trim().endsWith("?"))
  )
    return failed
  const movie = /^(.+?)(?:\s+\((\d{4})\))?$/.exec(spec)
  const written = /^(.+?)(?:\s+vol(?:ume)?\.?\s*(\d+))?\s+by\s+(.+)$/i.exec(spec)
  const parsed =
    type === "movie" || type === "film" || tv
      ? film.safeParse({
          title: trim(movie![1]),
          year: movie![2] ? Number(movie![2]) : undefined,
          kind: tv ? "tv" : "movie",
          season: tv ? Number(type.split(" ")[1]) : undefined,
        })
      : book.safeParse(
          written
            ? {
                kind: type.startsWith("audio") ? "audio" : type === "manga" ? "manga" : "ebook",
                title: trim(written[1]),
                volume: written[2] ? Number(written[2]) : undefined,
                author: trim(written[3]),
              }
            : undefined,
        )
  return { add, query: parsed.success ? parsed.data : undefined }
}
export function libraryOutcome(q: MediaSearch, found: LibraryResult, fixture: boolean): Outcome {
  const title = describe(q),
    prefix = fixture ? "Simulated library · " : ""
  const text = {
    missing: "I don’t see a request for " + title + ".",
    ambiguous: "I found more than one match. Which year or edition did you mean?",
    blocked: "The library can’t fulfill " + title + " right now.",
    available: title + " is in the library.",
    queued: title + " is queued.",
    approval: title + " is awaiting library approval.",
    importing: title + " is still being imported.",
    unknown: "I couldn’t verify the library status of " + title + ".",
  }[found.state]
  return {
    text: prefix + text,
    evidence: [found.ref],
    private: true,
    url: found.state === "available" ? found.url : undefined,
    failed: ["blocked", "ambiguous", "unknown"].includes(found.state),
  }
}
export class Library {
  ports: Map<string, LibraryPort>
  constructor(ports: Map<string, LibraryPort> = new Map()) {
    this.ports = ports
  }
  port(q: MediaSearch) {
    return this.ports.get("author" in q ? "books" : "seerr")
  }
  async inspect(q: MediaSearch, signal: AbortSignal) {
    const port = this.port(q)
    requireThat(port, "missing-capability")
    return port.inspect(q, signal)
  }
  async handle(ctx: Context): Promise<Outcome | undefined> {
    const { turn, run, runtime, fence, signal } = ctx,
      { store } = runtime
    if (run.payload?.libraryReference || run.payload?.libraryRefresh) return libraryFollowup(ctx, this)
    const parsed = mediaRequest(run.text.trim())
    if (!parsed) return
    if (!parsed.query)
      return {
        text: "Which title? Include the author for a book or the release year for a movie.",
        failed: true,
      }
    const q = parsed.query,
      port = this.port(q),
      now = store.clock.now()
    if (!port) return { text: "That library isn’t connected here.", failed: true }
    requireThat(
      turn.audience === "owner" &&
        turn.direct &&
        turn.actor === runtime.settings.profile.principalRef &&
        turn.text.trim() === run.text.trim() &&
        !turn.media.length,
      "auth",
    )
    const priorId = run.payload?.errand === "library" ? String(run.payload.effect) : undefined
    let effect = priorId ? store.get<Effect>("effect", priorId) : undefined
    if (priorId) {
      requireThat(
        effect &&
          effect.scope.action === "media-add" &&
          effect.run === run.id &&
          effect.revision === run.revision &&
          key(effect.scope.args) === key(q),
        "conflict",
      )
      effect = await runtime.authority.reconcile(effect, port)
    } else {
      const item = await bounded(4500, (s) => port.inspect(q, s), signal)
      if (!parsed.add || item.state !== "missing") return rememberLibrary(ctx, q, item)
      if (!item.target) return { text: "I couldn’t verify that title. Nothing requested.", failed: true }
      requireThat(
        !signal.aborted &&
          runtime.inbox.current(fence) &&
          turn.at <= now + minute &&
          now - turn.at <= 30 * minute,
        "expired",
      )
      const op: Operation = {
        capability: "internal-write",
        action: "media-add",
        args: q,
        target: item.target,
      }
      const active = store
        .rows<Effect>("effect", { group: run.id })
        .find(
          (x) =>
            x.data.scope.action === "media-add" &&
            ["submitted", "ambiguous", "verified"].includes(x.status) &&
            operationDigest(x.data.scope) !== operationDigest(op),
        )
      if (active)
        return {
          text: "The first library request has already been submitted. I’ve held off on adding a second title.",
          private: true,
          failed: true,
        }
      const grant = runtime.authority.issue(run, op, "standing", run.current, turn.at + 30 * minute)
      effect = await runtime.authority.execute(fence, op, grant, port, signal)
    }
    requireThat(runtime.inbox.current(fence) && !signal.aborted, "cancelled")
    if (effect.state === "verified" && effect.proof) {
      const confirmed = store.get<LibraryResult>("library-receipt", effect.id)
      if (confirmed?.ref === effect.proof.ref) return rememberLibrary(ctx, q, confirmed)
      return rememberLibrary(ctx, q, {
        ref: effect.proof.ref,
        target: effect.scope.target,
        state: effect.proof.state === "complete" ? "available" : "queued",
      })
    }
    if (effect.state === "failed" || (run.deadline !== undefined && run.deadline <= now))
      return {
        text: "I couldn’t verify this library request. I won’t submit it again.",
        failed: true,
        private: true,
      }
    await waitForReceipt(ctx, {
      action: "library",
      effect: effect.id,
      progress: "Library request unconfirmed",
      next: "Read the original library job",
      notice: "I’m checking the original library request. I won’t queue it twice.",
    })
  }
  async reconcile(runtime: Runtime) {
    if (!this.ports.size) return
    const route: Committer = {
      commit: async () => {
        throw Error("Read only")
      },
      reconcile: (id, op, s) => {
        const p = this.port(mediaSearch.parse(op.args))
        requireThat(p, "missing-capability")
        return p.reconcile(id, op, s)
      },
    }
    await lateReceipts(runtime, new Map([["media-add", route]]))
  }
}
