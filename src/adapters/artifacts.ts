import { constants } from "node:fs"
import { open } from "node:fs/promises"
import { join } from "node:path"
import { z } from "zod"
import { key, requireThat, safeURL, sensitive, sha } from "../core/util.ts"
import type { Artifact, Run, Runner } from "../core/types.ts"
import type { Site } from "../ops/site.ts"
import { readBytes, type Fetcher } from "./http.ts"

export type Review = Awaited<ReturnType<Runner["review"]>>
export type InspectPage = (
  html: string,
  artifact: Artifact,
  run: Run,
  signal: AbortSignal,
  headers: Record<string, string>,
) => Promise<Review>
const pending = (reason: Review["pending"]): Review => ({ ok: false, proof: "", pending: reason })
const changed = (): Review => ({
  ok: false,
  proof: "",
  defect: "The delivered file changed. Check its final URL and SHA-256.",
})
const checks = z
  .object({
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    request: z.string().min(1),
    revision: z.int().positive(),
    passed: z.boolean(),
    checks: z.array(z.string().trim().min(1).max(180)).min(1).max(64),
    visual: z.boolean(),
    desktop: z.boolean(),
    mobile: z.boolean(),
    links: z.boolean(),
    defect: z.string().max(400).optional(),
    scope: z.string().optional(),
  })
  .strict()
export const reviewScope = (a: Artifact, r: Run) =>
  key("artifact", r.id, r.revision, r.current, a.url, a.digest, a.kind, r.plane?.url)

// The configured directory is a separately mounted, read-only review
// volume. No worker response or field named "proof" can populate it.
async function independent(
  directory: string,
  a: Artifact,
  r: Run,
  signal: AbortSignal,
): Promise<Review | undefined> {
  const scope = reviewScope(a, r)
  // Older installations keyed by digest also bind request and revision.
  // A scoped receipt wins even when two revisions have identical bytes.
  for (const name of [scope, a.digest]) {
    const file = await open(
      join(directory, name + ".json"),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    ).catch((error) => {
      if (error.code !== "ENOENT") throw error
    })
    if (!file) continue
    try {
      const info = await file.stat()
      requireThat(info.isFile() && info.size > 0 && info.size <= 64 * 1024, "auth")
      const text = await file.readFile({ encoding: "utf8", signal })
      requireThat(!sensitive(text), "auth")
      const review = checks.parse(JSON.parse(text))
      if (
        review.digest !== a.digest ||
        review.request !== r.id ||
        review.revision !== r.revision ||
        ((name === scope || review.scope !== undefined) && review.scope !== scope)
      )
        return pending("review")
      const ok =
        review.passed &&
        review.links &&
        (a.kind !== "page" || (review.visual && review.desktop && review.mobile))
      return {
        ok,
        proof: ok ? key(scope, review) : "",
        defect: ok ? undefined : (review.defect ?? "Complete the independent acceptance checks."),
      }
    } finally {
      await file.close()
    }
  }
}

export function artifactReview(
  config: Site["t3"],
  fetcher: Fetcher = fetch,
  inspect?: InspectPage,
): Runner["review"] {
  return async (a, r, signal) => {
    requireThat(safeURL(a.url) && a.revision === r.revision && /^[0-9a-f]{64}$/.test(a.digest), "auth")
    const url = new URL(a.url)
    requireThat(config.artifactOrigins.includes(url.origin), "auth")
    const read = async () => {
      const response = await fetcher(url, {
        signal,
        redirect: "error",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        cache: "no-store",
      })
      if (response.status !== 200 || response.redirected || response.headers.has("content-range")) {
        await response.body?.cancel()
        return
      }
      const bytes = await readBytes(response, 32 * 1024 * 1024)
      const headers: Record<string, string> = {}
      for (const name of [
        "content-security-policy",
        "permissions-policy",
        "referrer-policy",
        "x-content-type-options",
        "cross-origin-embedder-policy",
        "cross-origin-opener-policy",
      ]) {
        const value = response.headers.get(name)
        if (value) headers[name] = value
      }
      return {
        bytes,
        digest: sha(bytes),
        headers,
        type: response.headers.get("content-type") ?? "",
        download: /^attachment/i.test(response.headers.get("content-disposition") ?? ""),
      }
    }
    const received = await read().catch(() => undefined)
    signal.throwIfAborted()
    if (!received) return pending("readback")
    if (!received.bytes.length || received.digest !== a.digest) return changed()
    const manual = await independent(config.reviews, a, r, signal).catch(() => pending("review"))
    signal.throwIfAborted()
    if (manual) return manual
    if (!config.automaticPageReview || a.kind !== "page" || !inspect) return pending("review")
    if (!/^text\/html(?:\s*;|$)/i.test(received.type) || received.download)
      return { ok: false, proof: "", defect: "The page needs to open as HTML at its final link." }
    if (
      received.bytes.length > 2_000_000 ||
      (/charset=/i.test(received.type) && !/charset=["']?utf-8\b/i.test(received.type))
    )
      return pending("review")
    const html = new TextDecoder("utf-8", { fatal: true }).decode(received.bytes)
    if (sensitive(html) || sensitive(r.text) || r.origin.audience !== "owner") return pending("review")
    const result = await inspect(html, a, r, signal, received.headers).catch(() => pending("review"))
    signal.throwIfAborted()
    if (!result.ok || !result.proof || result.pending) return result
    // A model can take longer than the site needs to change. Do not use a
    // passing snapshot to deliver different bytes at the same destination.
    const final = await read().catch(() => undefined)
    signal.throwIfAborted()
    if (!final) return pending("readback")
    if (
      final.digest !== received.digest ||
      final.type !== received.type ||
      key(final.headers) !== key(received.headers) ||
      final.download
    )
      return changed()
    return { ok: true, proof: key(reviewScope(a, r), result.proof) }
  }
}
