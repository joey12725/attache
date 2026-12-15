import { assistantName } from "../core/names.ts"
import { constants } from "node:fs"
import { mkdir, open, stat } from "node:fs/promises"
import { randomBytes } from "node:crypto"
import { join } from "node:path"
import { z } from "zod"
import { Fault, key, requireThat, sha, wallClock, type Clock } from "../core/util.ts"
import { Http, readBytes, type Fetcher } from "./http.ts"

// here.now publisher. Sites are password-protected by default. A public Site
// is a contacting-people effect: it goes to the recorded sink unless the
// caller supplies an explicit gate that admits it. Passwords live in a vault
// and never appear in results, errors, logs or the page itself.

export type PageFile = { path: string; bytes: Uint8Array; contentType: string }
export type Access = "password" | "public"
export interface SitePasswords {
  get(slug: string, signal: AbortSignal): Promise<string | undefined>
  put(slug: string, value: string, signal: AbortSignal): Promise<void>
}
export type PublicRequest = {
  slug?: string
  title: string
  files: { path: string; size: number; hash: string }[]
}
export type SinkRecord = {
  class: "CP"
  target: "here.now"
  action: "publish-public"
  verdict: "sink"
  request: PublicRequest
}
export type Sink = (record: SinkRecord, signal: AbortSignal) => Promise<string>
// Returning true admits a public publication for this exact request.
export type PublicGate = (request: PublicRequest, signal: AbortSignal) => Promise<boolean>

export type Published = {
  state: "published"
  slug: string
  url: string
  version: string
  access: Access
  // SHA-256 of index.html, or of the single file when there is no index.
  digest: string
  manifest: string
  files: number
  bytes: number
  checked: number
  ref: string
  timings: Record<string, number>
}
export type Sunk = { state: "sunk"; ref: string; request: PublicRequest }
export type Publication = Published | Sunk

const slugPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const siteSlug = z.string().regex(slugPattern)
const version = z.string().regex(/^[A-Za-z0-9_-]{1,96}$/)
const hex = z.string().regex(/^[a-f0-9]{64}$/)
const uploadTarget = z.object({
  path: z.string(),
  method: z.literal("PUT"),
  url: z.string(),
  headers: z.record(z.string(), z.string()),
})
const created = z.object({
  slug: siteSlug,
  siteUrl: z.string(),
  upload: z.object({
    versionId: version,
    uploads: z.array(uploadTarget),
    skipped: z.array(z.string()).optional(),
  }),
})
const finalized = z.object({
  success: z.literal(true),
  slug: siteSlug,
  siteUrl: z.string(),
  currentVersionId: version,
})
const details = z.object({
  slug: siteSlug,
  siteUrl: z.string(),
  status: z.string(),
  currentVersionId: version.nullable(),
  manifest: z.array(z.object({ path: z.string(), size: z.int().nonnegative(), hash: hex.optional() })),
})
const accessPolicy = z.object({ access: z.object({ mode: z.string() }) })
const driveInfo = z.object({
  drive: z.object({ id: z.string().regex(/^[\w-]{1,96}$/), isDefault: z.boolean() }),
})
const driveFile = z.object({
  path: z.string(),
  etag: z.string().min(1),
  versionId: z.string(),
  size: z.int().nonnegative(),
  sha256: z.string(),
})
const staged = z.object({
  uploadId: z.string().min(1),
  uploadUrl: z.string().optional(),
  url: z.string().optional(),
  headers: z.record(z.string(), z.string()).default({}),
})

const types: Record<string, string> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  json: "application/json",
  md: "text/markdown; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  pdf: "application/pdf",
  mp3: "audio/mpeg",
  mp4: "video/mp4",
  webm: "video/webm",
  woff2: "font/woff2",
  woff: "font/woff",
}
export const contentType = (path: string) =>
  types[/\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? ""] ?? "application/octet-stream"

export const limits = { files: 500, bytes: 50 * 1024 * 1024 }
// Site-relative paths only. Reserved .herenow/ manifests can enable proxy
// routes that carry account secrets, so a deliverable cannot supply them.
export function checkFiles(files: PageFile[]) {
  requireThat(files.length > 0 && files.length <= limits.files, "bad-input", "A page needs 1 to 500 files")
  const seen = new Set<string>()
  let total = 0
  for (const f of files) {
    requireThat(
      /^[\w.-][\w./ -]{0,399}$/.test(f.path) &&
        !f.path.split("/").some((part) => part === "" || part === "." || part === "..") &&
        !/^\.herenow(?:\/|$)/i.test(f.path) &&
        !seen.has(f.path.toLowerCase()),
      "bad-input",
      "Invalid page file path",
    )
    seen.add(f.path.toLowerCase())
    total += f.bytes.byteLength
  }
  requireThat(total <= limits.bytes, "bad-input", "The page is too large")
  return total
}
const manifestOf = (files: PageFile[]) =>
  files
    .map((f) => ({ path: f.path, size: f.bytes.byteLength, contentType: f.contentType, hash: sha(f.bytes) }))
    .sort((a, b) => a.path.localeCompare(b.path))
const primary = (files: PageFile[]) =>
  files.find((f) => f.path === "index.html") ?? (files.length === 1 ? files[0] : undefined)

export const passwordName = (slug: string) =>
  "HERENOW_" + siteSlug.parse(slug).toUpperCase().replaceAll("-", "_") + "_PASSWORD"
// 144 random bits, URL-safe so it survives a form post unchanged.
export const newPassword = () => randomBytes(18).toString("base64url")

// One 0600 file per Site under a 0700 directory. Never follows links.
export function filePasswords(dir: string): SitePasswords {
  const path = (slug: string) => join(dir, passwordName(slug))
  return {
    async get(slug, signal) {
      signal.throwIfAborted()
      const file = await open(
        path(slug),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      ).catch((e) => {
        if (e.code !== "ENOENT") throw new Fault("auth")
      })
      if (!file) return
      try {
        const info = await file.stat()
        requireThat(info.isFile() && info.size > 0 && info.size <= 256 && !(info.mode & 0o077), "auth")
        const value = (await file.readFile({ encoding: "utf8", signal })).trim()
        requireThat(value && !/[\r\n\0]/.test(value), "auth")
        return value
      } finally {
        await file.close()
      }
    },
    async put(slug, value, signal) {
      signal.throwIfAborted()
      requireThat(value.length >= 12 && value.length <= 128 && !/[\r\n\0]/.test(value), "bad-input")
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const info = await stat(dir)
      requireThat(info.isDirectory() && !(info.mode & 0o077), "auth", "The password folder must be private")
      const file = await open(
        path(slug),
        constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
        0o600,
      )
      try {
        await file.chmod(0o600)
        await file.writeFile(value + "\n")
        await file.sync()
      } finally {
        await file.close()
      }
    },
  }
}
// The vault keeps per-Site passwords beside HERENOW_API_KEY, named
// HERENOW_<SLUG>_PASSWORD. Needs a write-capable identity.
export function vaultPasswords(
  api: Http,
  scope: { projectId: string; environment: string; path: string },
): SitePasswords {
  requireThat(/^\/[\w./-]*$/.test(scope.path) && !scope.path.includes(".."), "bad-input")
  const query = { projectId: scope.projectId, environment: scope.environment, secretPath: scope.path }
  const at = (slug: string) => "api/v4/secrets/" + encodeURIComponent(passwordName(slug))
  const read = async (slug: string, signal: AbortSignal) => {
    try {
      const r = await api.json(
        at(slug) + "?" + new URLSearchParams(query),
        { signal },
        z.object({ secret: z.object({ secretKey: z.string(), secretValue: z.string().min(1) }) }),
      )
      requireThat(r.secret.secretKey === passwordName(slug), "auth")
      return r.secret.secretValue
    } catch (e) {
      if (e instanceof Fault && e.code === "missing-capability") return undefined
      throw e
    }
  }
  return {
    get: read,
    async put(slug, value, signal) {
      const exists = (await read(slug, signal)) !== undefined
      const r = await api.request(at(slug), {
        method: exists ? "PATCH" : "POST",
        body: { ...query, secretValue: value },
        signal,
      })
      await r.body?.cancel()
      requireThat((await read(slug, signal)) === value, "unknown")
    },
  }
}

const wait = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms)
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(t)
        reject(new Fault("cancelled"))
      },
      { once: true },
    )
  })

export type HereNowOptions = {
  api: Http
  passwords: SitePasswords
  sink: Sink
  allowPublic?: PublicGate
  // Uploads to presigned storage and visitor readback. No credentials.
  fetcher?: Fetcher
  clock?: Clock
  // Edge caches can serve the previous version for a few seconds.
  settle?: { attempts: number; delay: number }
}
export class HereNow {
  api: Http
  passwords: SitePasswords
  sink: Sink
  allowPublic?: PublicGate
  fetcher: Fetcher
  clock: Clock
  settle: { attempts: number; delay: number }
  headers = { "X-HereNow-Client": "attache/publish" }
  constructor(o: HereNowOptions) {
    requireThat(["https://here.now/", "https://api.here.now/"].includes(o.api.base.href), "auth")
    this.api = o.api
    this.passwords = o.passwords
    this.sink = o.sink
    this.allowPublic = o.allowPublic
    this.fetcher = o.fetcher ?? fetch
    this.clock = o.clock ?? wallClock
    this.settle = o.settle ?? { attempts: 12, delay: 1500 }
  }
  private siteURL(slug: string, reported: string) {
    const url = "https://" + slug + ".here.now/"
    requireThat(reported === url, "conflict", "Unexpected Site address")
    return url
  }
  private async upload(targets: z.infer<typeof uploadTarget>[], files: PageFile[], signal: AbortSignal) {
    const byPath = new Map(files.map((f) => [f.path, f]))
    for (const t of targets) {
      const file = byPath.get(t.path)
      const url = new URL(t.url)
      requireThat(file && url.protocol === "https:" && !url.username && !url.password, "conflict")
      // Presigned storage gets only the headers the API listed: never the key.
      requireThat(
        Object.keys(t.headers).every((h) => !/^(?:authorization|cookie|x-herenow-)/i.test(h)),
        "auth",
      )
      const r = await this.fetcher(url, {
        method: "PUT",
        headers: t.headers,
        body: Buffer.from(file.bytes),
        redirect: "error",
        credentials: "omit",
        signal,
      })
      await r.body?.cancel()
      requireThat(r.ok, "unavailable", "Upload failed")
    }
  }
  private async finalize(slug: string, versionId: string, signal: AbortSignal) {
    const f = await this.api.json(
      "api/v1/publish/" + slug + "/finalize",
      { method: "POST", body: { versionId }, signal, headers: this.headers },
      finalized,
    )
    requireThat(f.slug === slug, "conflict")
    this.siteURL(slug, f.siteUrl)
    return f.currentVersionId
  }
  async details(slug: string, signal: AbortSignal) {
    return this.api.json("api/v1/publish/" + siteSlug.parse(slug), { signal, headers: this.headers }, details)
  }
  async accessMode(slug: string, signal: AbortSignal) {
    const r = await this.api.json(
      "api/v1/publish/" + siteSlug.parse(slug) + "/access",
      { signal, headers: this.headers },
      accessPolicy,
    )
    return r.access.mode
  }
  // Store first, then apply, so a lost response never strands a password.
  private async protect(slug: string, signal: AbortSignal) {
    let password = await this.passwords.get(slug, signal)
    if (!password) {
      password = newPassword()
      await this.passwords.put(slug, password, signal)
      requireThat((await this.passwords.get(slug, signal)) === password, "unknown")
    }
    const r = await this.api.json(
      "api/v1/publish/" + slug + "/metadata",
      { method: "PATCH", body: { password }, signal, headers: this.headers },
      z.object({ success: z.literal(true), passwordProtected: z.literal(true) }),
    )
    requireThat(r.passwordProtected, "unknown")
    requireThat((await this.accessMode(slug, signal)) === "password", "unknown")
  }
  // Anonymous visitors must get the gate, not content: at the root and at any asset path given.
  async gated(slug: string, signal: AbortSignal, paths: string[] = []) {
    const site = "https://" + siteSlug.parse(slug) + ".here.now/"
    for (const path of ["", ...paths]) {
      const r = await this.fetcher(new URL(path.split("/").map(encodeURIComponent).join("/"), site), {
        redirect: "manual",
        credentials: "omit",
        cache: "no-store",
        signal,
      })
      await r.body?.cancel()
      if (r.status !== 401) return false
    }
    return true
  }
  // Read a file as a visitor who knows the password.
  async readback(slug: string, path: string, signal: AbortSignal) {
    const site = "https://" + siteSlug.parse(slug) + ".here.now/"
    const password = await this.passwords.get(slug, signal)
    requireThat(password, "missing-capability", "No stored password for this Site")
    const unlock = await this.fetcher(new URL(site), {
      method: "POST",
      body: new URLSearchParams({ password }),
      redirect: "manual",
      credentials: "omit",
      cache: "no-store",
      signal,
    })
    await unlock.body?.cancel()
    const name = "__hn_unlock_" + slug
    const cookie = unlock.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .find((c) => c.startsWith(name + "="))
    requireThat([200, 302, 303].includes(unlock.status) && cookie, "auth", "The Site password was refused")
    const r = await this.fetcher(new URL(path.split("/").map(encodeURIComponent).join("/"), site), {
      headers: { cookie },
      redirect: "manual",
      credentials: "omit",
      cache: "no-store",
      signal,
    })
    if (r.status !== 200) {
      await r.body?.cancel()
      throw new Fault(r.status === 404 ? "missing-capability" : "unavailable")
    }
    return readBytes(r, limits.bytes)
  }
  private async upsert(slug: string | undefined, title: string, files: PageFile[], signal: AbortSignal) {
    const body = { files: manifestOf(files), displayName: title.slice(0, 80) }
    if (!slug)
      return this.api.json("api/v1/publish", { method: "POST", body, signal, headers: this.headers }, created)
    const current = await this.details(slug, signal)
    return this.api.json(
      "api/v1/publish/" + slug,
      {
        method: "PUT",
        body: { ...body, ...(current.currentVersionId ? { baseVersionId: current.currentVersionId } : {}) },
        signal,
        headers: this.headers,
      },
      created,
    )
  }
  async publish(
    input: {
      title: string
      files: PageFile[]
      slug?: string
      access?: Access
      // Called as soon as a new Site exists, so a later failure never orphans it.
      onSite?: (slug: string) => void
    },
    signal: AbortSignal,
  ): Promise<Publication> {
    const access = input.access ?? "password"
    const total = checkFiles(input.files)
    const main = primary(input.files)
    requireThat(main, "bad-input", "A page needs index.html")
    if (input.slug) siteSlug.parse(input.slug)
    const title = input.title.trim() || assistantName()
    const timings: Record<string, number> = {}
    let t = performance.now()
    const lap = (name: string) => {
      const n = performance.now()
      timings[name] = Math.round(n - t)
      t = n
    }
    if (access === "public") {
      const request: PublicRequest = {
        slug: input.slug,
        title,
        files: manifestOf(input.files).map(({ path, size, hash }) => ({ path, size, hash })),
      }
      if (!(await this.allowPublic?.(request, signal)))
        return {
          state: "sunk",
          request,
          ref: await this.sink(
            { class: "CP", target: "here.now", action: "publish-public", verdict: "sink", request },
            signal,
          ),
        }
    }
    let slug = input.slug
    if (!slug && access === "password") {
      // A password can only be set on a finalized Site. Go live with a
      // placeholder first so private content is never served unprotected.
      const placeholder: PageFile = {
        path: "index.html",
        contentType: "text/html; charset=utf-8",
        bytes: new TextEncoder().encode(
          '<!doctype html><meta charset="utf-8"><meta name="robots" content="noindex"><title>Preparing</title><p>Preparing…</p>',
        ),
      }
      // A neutral name until the password is on: the real title is set with the content.
      const c = await this.upsert(undefined, assistantName(), [placeholder], signal)
      slug = c.slug
      this.siteURL(slug, c.siteUrl)
      input.onSite?.(slug)
      await this.upload(c.upload.uploads, [placeholder], signal)
      await this.finalize(slug, c.upload.versionId, signal)
      lap("placeholder")
    }
    if (slug && access === "password") {
      if ((await this.accessMode(slug, signal)) !== "password" || !(await this.passwords.get(slug, signal)))
        await this.protect(slug, signal)
      requireThat(await this.gated(slug, signal), "auth", "The Site is not gated")
      lap("protect")
    }
    const c = await this.upsert(slug, title, input.files, signal)
    requireThat(!slug || c.slug === slug, "conflict")
    if (!slug) input.onSite?.(c.slug)
    slug = c.slug
    this.siteURL(slug, c.siteUrl)
    await this.upload(c.upload.uploads, input.files, signal)
    lap("upload")
    const versionId = await this.finalize(slug, c.upload.versionId, signal)
    lap("finalize")
    // The owner view must list exactly these files and hashes.
    const d = await this.details(slug, signal)
    const want = manifestOf(input.files)
    requireThat(
      d.currentVersionId === versionId &&
        d.manifest.length === want.length &&
        want.every((w) =>
          d.manifest.some((m) => m.path === w.path && m.size === w.size && m.hash === w.hash),
        ),
      "conflict",
      "The live Site does not match the published files",
    )
    const digest = sha(main.bytes)
    if (access === "password") {
      const asset = input.files.find((f) => f.path !== main.path)?.path
      const sealed = async () =>
        (await this.accessMode(slug!, signal)) === "password" &&
        (await this.gated(slug!, signal, asset ? [asset] : []))
      if (!(await sealed().catch(() => false))) {
        // Private content may be live and public. Put the password back, or take the Site down,
        // before reporting the failure.
        const live = slug
        const contained = await this.protect(live, signal)
          .then(() => sealed())
          .catch(() => false)
        if (!contained) await this.remove(live, signal).catch(() => {})
        throw new Fault("auth", "The Site lost its password")
      }
      // The edge may serve the previous version briefly after finalize.
      let seen = ""
      for (let i = 0; i < this.settle.attempts && seen !== digest; i++) {
        if (i) await wait(this.settle.delay, signal)
        seen = sha(await this.readback(slug, main.path === "index.html" ? "" : main.path, signal))
      }
      requireThat(seen === digest, "partial", "The published page did not read back")
    }
    lap("readback")
    const url = "https://" + slug + ".here.now/"
    const manifest = key(want)
    return {
      state: "published",
      slug,
      url,
      version: versionId,
      access,
      digest,
      manifest,
      files: input.files.length,
      bytes: total,
      checked: this.clock.now(),
      ref: key("here.now", slug, versionId, manifest, access),
      timings,
    }
  }
  async remove(slug: string, signal: AbortSignal) {
    const r = await this.api.request("api/v1/publish/" + siteSlug.parse(slug), {
      method: "DELETE",
      signal,
      headers: this.headers,
    })
    await r.body?.cancel()
    try {
      await this.details(slug, signal)
    } catch (e) {
      if (e instanceof Fault && e.code === "missing-capability") return
      throw e
    }
    throw new Fault("unknown", "The Site still exists")
  }
}

// Private here.now Drive for non-page files. Never public.
export class HereNowDrive {
  api: Http
  fetcher: Fetcher
  private id?: string
  headers = { "X-HereNow-Client": "attache/drive" }
  constructor(api: Http, fetcher: Fetcher = fetch) {
    requireThat(["https://here.now/", "https://api.here.now/"].includes(api.base.href), "auth")
    this.api = api
    this.fetcher = fetcher
  }
  private async drive(signal: AbortSignal) {
    this.id ??= (
      await this.api.json("api/v1/drives/default", { signal, headers: this.headers }, driveInfo)
    ).drive.id
    return this.id
  }
  private at(id: string, path: string) {
    requireThat(
      /^[\w.-][\w./ -]{0,399}$/.test(path) &&
        !path.split("/").some((p) => p === "" || p === "." || p === ".."),
      "bad-input",
      "Invalid Drive path",
    )
    return "api/v1/drives/" + id + "/files/" + path.split("/").map(encodeURIComponent).join("/")
  }
  async list(prefix: string, signal: AbortSignal) {
    const id = await this.drive(signal)
    const r = await this.api.json(
      "api/v1/drives/" + id + "/files?" + new URLSearchParams({ prefix }),
      { signal, headers: this.headers },
      z.object({ files: z.array(driveFile) }),
    )
    return r.files
  }
  async stat(path: string, signal: AbortSignal) {
    const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/") + 1) : ""
    return (await this.list(dir, signal)).find((f) => f.path === path)
  }
  // Writes are conditional: create only when absent, replace only the version read.
  async put(path: string, bytes: Uint8Array, signal: AbortSignal, type = contentType(path)) {
    const id = await this.drive(signal)
    const prior = await this.stat(path, signal)
    const condition = prior ? { ifMatch: prior.etag } : { ifNoneMatch: "*" as const }
    const hash = sha(bytes)
    const s = await this.api.json(
      "api/v1/drives/" + id + "/files/uploads",
      {
        method: "POST",
        body: { path, size: bytes.byteLength, contentType: type, sha256: hash, ...condition },
        signal,
        headers: this.headers,
      },
      staged,
    )
    const url = new URL(s.uploadUrl ?? s.url ?? "")
    requireThat(
      url.protocol === "https:" && Object.keys(s.headers).every((h) => !/^(?:authorization|cookie)/i.test(h)),
      "auth",
    )
    const put = await this.fetcher(url, {
      method: "PUT",
      headers: s.headers,
      body: Buffer.from(bytes),
      redirect: "error",
      credentials: "omit",
      signal,
    })
    await put.body?.cancel()
    requireThat(put.ok, "unavailable", "Upload failed")
    const f = await this.api.json(
      "api/v1/drives/" + id + "/files/finalize",
      { method: "POST", body: { uploadId: s.uploadId, ...condition }, signal, headers: this.headers },
      driveFile,
    )
    requireThat(f.path === path && f.sha256.replace(/^sha256:/, "") === hash, "conflict")
    const back = await this.read(path, signal)
    requireThat(sha(back) === hash, "partial", "The Drive file did not read back")
    return {
      path,
      etag: f.etag,
      version: f.versionId,
      digest: hash,
      ref: key("here.now-drive", id, path, f.versionId),
    }
  }
  async read(path: string, signal: AbortSignal) {
    const r = await this.api.request(this.at(await this.drive(signal), path), {
      signal,
      headers: { ...this.headers, accept: "*/*" },
    })
    return readBytes(r, limits.bytes)
  }
  async remove(path: string, signal: AbortSignal) {
    const prior = await this.stat(path, signal)
    if (!prior) return
    const r = await this.api.request(this.at(await this.drive(signal), path), {
      method: "DELETE",
      signal,
      headers: { ...this.headers, "If-Match": prior.etag },
    })
    await r.body?.cancel()
  }
}
