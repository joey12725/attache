import { assistantName } from "../core/names.ts"
import { constants } from "node:fs"
import { open, readdir } from "node:fs/promises"
import { join, relative, sep } from "node:path"
import type { Store } from "../core/store.ts"
import type { Artifact, Outcome, Runner } from "../core/types.ts"
import { html, key, requireThat, sensitive, sha } from "../core/util.ts"
import {
  checkFiles,
  contentType,
  limits,
  type Access,
  type HereNow,
  type PageFile,
  type Published,
} from "../adapters/herenow.ts"

// A finished deliverable becomes a password-protected here.now page. One Site
// per request: later revisions update it in place. The receipt names the
// Site, live version and digest, and its reference joins the delivery proof.

export type Deliverable = { title: string; summary: string; files: PageFile[]; access?: Access }
export type PageReceipt = Omit<Published, "timings"> & { request: string; revision: number; title: string }

export class PageDelivery {
  store: Store
  publisher: Pick<HereNow, "publish">
  constructor(store: Store, publisher: Pick<HereNow, "publish">) {
    this.store = store
    this.publisher = publisher
  }
  site(request: string) {
    return this.store.get<{ slug: string }>("page-site", request)?.slug
  }
  receipt(request: string, revision: number) {
    return this.store.get<PageReceipt>("page-receipt", key(request, revision))
  }
  async deliver(
    request: string,
    revision: number,
    d: Deliverable,
    signal: AbortSignal,
  ): Promise<PageReceipt> {
    requireThat(!sensitive(d.title) && !sensitive(d.summary), "auth")
    checkFiles(d.files)
    const digest = key(d.files.map((f) => [f.path, sha(f.bytes)]).sort(), d.access ?? "password")
    const prior = this.receipt(request, revision)
    if (prior && prior.manifest === key(manifest(d.files)) && prior.access === (d.access ?? "password"))
      return prior
    const result = await this.publisher.publish(
      {
        title: d.title,
        files: d.files,
        slug: this.site(request),
        access: d.access,
        // Record a new Site at once, so a retry after a partial failure reuses it.
        onSite: (slug) => this.store.put("page-site", request, { slug }),
      },
      signal,
    )
    // A public request without an admitting gate went to the sink.
    requireThat(result.state === "published", "auth", "Public publishing needs approval")
    const { timings: _, ...published } = result
    const receipt: PageReceipt = { ...published, request, revision, title: d.title }
    this.store.tx(() => {
      this.store.put("page-site", request, { slug: result.slug })
      this.store.put("page-receipt", key(request, revision), receipt, { group: request })
      this.store.metric(request, "page-published", { revision, files: result.files, digest })
    })
    return receipt
  }
  outcome(receipt: PageReceipt, summary: string): Outcome {
    return { text: summary, url: receipt.url, evidence: [receipt.ref], private: true }
  }
}
const manifest = (files: PageFile[]) =>
  files
    .map((f) => ({ path: f.path, size: f.bytes.byteLength, contentType: f.contentType, hash: sha(f.bytes) }))
    .sort((a, b) => a.path.localeCompare(b.path))

// Read a build output directory. Regular files only, no links, no dotfiles.
export async function directoryFiles(dir: string): Promise<PageFile[]> {
  const out: PageFile[] = []
  let total = 0
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue
    const full = join(entry.parentPath, entry.name)
    const path = relative(dir, full).split(sep).join("/")
    if (path.split("/").some((p) => p.startsWith("."))) continue
    requireThat(entry.isFile(), "bad-input", "Deliverables cannot contain links")
    const file = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = await file.stat()
      requireThat(info.isFile(), "bad-input")
      total += info.size
      requireThat(
        total <= limits.bytes && out.length < limits.files,
        "bad-input",
        "The deliverable is too large",
      )
      out.push({ path, bytes: await file.readFile(), contentType: contentType(path) })
    } finally {
      await file.close()
    }
  }
  checkFiles(out)
  return out
}

export type Research = {
  title: string
  summary: string
  sections: { heading: string; body: string }[]
  sources?: { title: string; url: string }[]
  at?: number
}
// A plain, readable page for a research result. Paragraphs split on blank lines.
export function researchPage(r: Research): PageFile[] {
  const para = (text: string) =>
    text
      .trim()
      .split(/\n{2,}/)
      .map((p) => "<p>" + html(p).replace(/\n/g, "<br>") + "</p>")
      .join("\n")
  const sources = (r.sources ?? []).filter((s) => /^https:\/\//.test(s.url))
  const body = [
    "<header><h1>" + html(r.title) + "</h1>",
    r.at ? '<p class="meta">' + html(new Date(r.at).toISOString().slice(0, 10)) + "</p>" : "",
    '<div class="summary">' + para(r.summary) + "</div></header>",
    ...r.sections.map((s) => "<section><h2>" + html(s.heading) + "</h2>" + para(s.body) + "</section>"),
    sources.length
      ? '<details class="sources"><summary>Sources</summary><ol>' +
        sources
          .map(
            (s) =>
              '<li><a href="' + html(s.url) + '" rel="noreferrer noopener">' + html(s.title) + "</a></li>",
          )
          .join("") +
        "</ol></details>"
      : "",
  ].join("\n")
  const page =
    '<!doctype html>\n<html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<meta name="robots" content="noindex"><meta name="referrer" content="no-referrer">' +
    "<title>" +
    html(r.title) +
    "</title><style>" +
    "body{font:17px/1.55 ui-serif,Georgia,serif;max-width:42rem;margin:0 auto;padding:2.5rem 1.25rem;color:#1d1d1f;background:#fbfaf7}" +
    "h1{font:600 2rem/1.15 ui-sans-serif,system-ui,sans-serif;margin:0 0 .4rem}" +
    "h2{font:600 1.15rem/1.3 ui-sans-serif,system-ui,sans-serif;margin:2.2rem 0 .5rem}" +
    ".meta{color:#6e6e73;font:14px ui-sans-serif,system-ui,sans-serif;margin:0 0 1.2rem}" +
    ".summary{font-size:1.1rem}a{color:#0b5cad}" +
    ".sources{margin-top:3rem;font:15px/1.5 ui-sans-serif,system-ui,sans-serif;color:#424245}" +
    "@media (prefers-color-scheme:dark){body{background:#151516;color:#ececee}.meta,.sources{color:#a1a1a6}a{color:#6cb4ff}}" +
    "</style></head><body>\n" +
    body +
    "\n</body></html>\n"
  return [
    { path: "index.html", bytes: new TextEncoder().encode(page), contentType: "text/html; charset=utf-8" },
  ]
}

// Worker results keep their own independent review. A passing page or file is
// then published from the exact reviewed bytes, and the delivered link is the
// here.now page rather than the worker's local preview. Builds pass through.
export function publishingRunner(
  inner: Runner,
  delivery: PageDelivery,
  source: (artifact: Artifact, signal: AbortSignal) => Promise<Uint8Array>,
): Runner {
  const review: Runner["review"] = async (artifact, run, signal) => {
    const checked = await inner.review(artifact, run, signal)
    if (!checked.ok || !checked.proof || checked.pending || artifact.kind === "build") return checked
    const bytes = await source(artifact, signal)
    if (sha(bytes) !== artifact.digest)
      return { ok: false, proof: "", defect: "The delivered file changed. Check its final URL and SHA-256." }
    const name = decodeURIComponent(new URL(artifact.url).pathname.split("/").pop() || "")
    const path =
      artifact.kind === "page"
        ? "index.html"
        : /^[\w][\w. -]{0,120}$/.test(name) && !name.startsWith(".")
          ? name
          : "result" + (/\.[a-z0-9]{1,8}$/i.exec(name)?.[0] ?? "")
    const receipt = await delivery.deliver(
      run.id,
      run.revision,
      {
        title: artifact.summary.split(/[.\n]/)[0].slice(0, 80) || assistantName(),
        summary: artifact.summary,
        files: [{ path, bytes, contentType: contentType(path) }],
      },
      signal,
    )
    return { ok: true, proof: key(checked.proof, receipt.ref), url: receipt.url }
  }
  return {
    // Read through, so a model resolver assigned later still applies.
    get resolveModel() {
      return inner.resolveModel
    },
    start: (id, brief, signal) => inner.start(id, brief, signal),
    read: (id, signal, purpose) => inner.read(id, signal, purpose),
    control: (id, op, signal, detail, expected) => inner.control(id, op, signal, detail, expected),
    review,
  }
}
