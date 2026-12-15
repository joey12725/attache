import { z } from "zod"
import type { Http } from "./http.ts"
import { Fault, failure, html, requireThat } from "../core/util.ts"

// The assistant's view of the whole Plane workspace, as its own service
// identity (PLANE_API_KEY, never the owner's key). The projection adapter in
// plane.ts owns one project's mirrored runs; this client serves the queue:
// intake, the paced worker and the assistant's list and read tools.
//
// Writes go through `writable`, a per-project predicate. The connected lab
// admits only its own "Attaché Lab" project, so a test can never touch the
// projects other workers act on. Every write is reported to `onWrite` so the
// caller can receipt it on the effect gate.

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)
export const priorities = ["urgent", "high", "medium", "low", "none"] as const
export type Priority = (typeof priorities)[number]
const project = z.object({
  id,
  identifier: z.string(),
  name: z.string(),
  archived_at: z.string().nullish(),
  is_member: z.boolean().optional(),
})
const state = z.object({ id, name: z.string(), group: z.string() })
const label = z.object({ id, name: z.string() })
const member = z.object({ id, display_name: z.string().nullish(), first_name: z.string().nullish() })
export const workItem = z.object({
  id,
  project: id,
  sequence_id: z.int().positive(),
  name: z.string(),
  state: id,
  priority: z.string().nullish(),
  assignees: z.array(id).default([]),
  labels: z.array(id).default([]),
  parent: id.nullish(),
  description_html: z.string().nullish(),
  sort_order: z.number().nullish(),
  target_date: z.string().nullish(),
  created_at: z.string(),
  updated_at: z.string().nullish(),
  completed_at: z.string().nullish(),
  archived_at: z.string().nullish(),
  deleted_at: z.string().nullish(),
  is_draft: z.boolean().optional(),
  external_source: z.string().nullish(),
  external_id: z.string().nullish(),
})
export type WorkItem = z.output<typeof workItem>
export const comment = z.object({
  id,
  comment_html: z.string().nullish(),
  created_at: z.string(),
  created_by: z.string().nullish(),
  external_source: z.string().nullish(),
  external_id: z.string().nullish(),
  deleted_at: z.string().nullish(),
})
export type Comment = z.output<typeof comment>
const link = z.object({ id, url: z.string(), title: z.string().nullish() })
const page = <T>(entry: z.ZodType<T>) =>
  z.union([
    z.array(entry),
    z.object({
      results: z.array(entry),
      next_page_results: z.boolean().optional(),
      next_cursor: z.string().nullish(),
      total_results: z.number().optional(),
    }),
  ])
export type Project = z.output<typeof project>
export type State = z.output<typeof state>

export type WriteKind = "project" | "label" | "item" | "update" | "comment" | "link"
export type WorkspaceOptions = {
  api: Http
  workspace: string
  // Projects this caller may write to. Reads are unrestricted.
  writable?: (project: Project) => boolean
  onWrite?: (kind: WriteKind, target: string, ms: number) => void
  // The owner's Plane member, by display or first name. Defaults to "Owner".
  ownerMember?: string
  // Delays between retries of a read that hit 429 or 5xx; tests pass zeros.
  backoff?: number[]
  // The least time between two requests. Plane limits each key to about 60 a
  // minute and other agents may share the key, so the default leaves headroom.
  pace?: number
}
const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (!ms) return resolve()
    const t = setTimeout(resolve, ms)
    signal.addEventListener("abort", () => (clearTimeout(t), reject(new Fault("cancelled"))), { once: true })
  })

export class PlaneWorkspace {
  api: Http
  workspace: string
  writable: (project: Project) => boolean
  onWrite?: WorkspaceOptions["onWrite"]
  ownerMember: string
  backoff: number[]
  pace: number
  private next = 0
  private turn = Promise.resolve()
  private cache = new Map<string, Promise<unknown>>()
  constructor(o: WorkspaceOptions) {
    requireThat(/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(o.workspace), "bad-input")
    this.api = o.api
    this.workspace = o.workspace
    this.writable = o.writable ?? (() => false)
    this.onWrite = o.onWrite
    this.ownerMember = (o.ownerMember ?? "Owner").trim().toLowerCase()
    this.backoff = o.backoff ?? [2000, 5000, 15000, 30000, 60000]
    this.pace = o.pace ?? 1100
  }
  private get root() {
    return "workspaces/" + this.workspace + "/"
  }
  private items(p: string) {
    return this.root + "projects/" + id.parse(p) + "/work-items/"
  }
  // Requests are spaced by `pace`. Reads retry on 429 and 5xx with backoff; a
  // write retries only on 429, which Plane rejects before acting.
  private async send<T>(
    path: string,
    opts: { signal: AbortSignal; method?: "POST" | "PATCH"; body?: unknown },
    schema: z.ZodType<T>,
  ): Promise<T> {
    const retryable = opts.method ? ["quota"] : ["quota", "unavailable"]
    for (let attempt = 0; ; attempt++) {
      const slot = this.turn.then(async () => {
        const wait = this.next - Date.now()
        if (wait > 0) await sleep(wait, opts.signal)
        this.next = Date.now() + this.pace
      })
      this.turn = slot.catch(() => {})
      await slot
      try {
        return await this.api.json(path, opts, schema)
      } catch (err) {
        if (!retryable.includes(failure(err)) || attempt >= this.backoff.length || opts.signal.aborted)
          throw err
        await sleep(this.backoff[attempt], opts.signal)
      }
    }
  }
  private get<T>(path: string, schema: z.ZodType<T>, signal: AbortSignal): Promise<T> {
    return this.send(path, { signal }, schema)
  }
  private async all<T>(path: string, entry: z.ZodType<T>, signal: AbortSignal, cap = 50): Promise<T[]> {
    const out: T[] = []
    const cursors = new Set<string>()
    let cursor = ""
    for (let i = 0; i < cap; i++) {
      const sep = path.includes("?") ? "&" : "?"
      const body = await this.get(path + sep + "per_page=100" + cursor, page(entry), signal)
      if (Array.isArray(body)) return out.concat(body)
      out.push(...body.results)
      if (!body.next_page_results) return out
      requireThat(body.next_cursor && !cursors.has(body.next_cursor), "partial", "Plane paging stalled")
      cursors.add(body.next_cursor)
      cursor = "&cursor=" + encodeURIComponent(body.next_cursor)
    }
    throw new Fault("partial", "Plane pagination limit")
  }
  private once<T>(name: string, load: () => Promise<T>): Promise<T> {
    let hit = this.cache.get(name) as Promise<T> | undefined
    if (!hit) {
      hit = load().catch((err) => {
        this.cache.delete(name)
        throw err
      })
      this.cache.set(name, hit)
    }
    return hit
  }
  forget() {
    this.cache.clear()
  }

  me(signal: AbortSignal) {
    return this.once("me", () =>
      this.get("users/me/", z.object({ id, display_name: z.string().nullish() }), signal),
    )
  }
  members(signal: AbortSignal) {
    return this.once("members", () => this.all(this.root + "members/", member, signal))
  }
  // The owner: the member named `ownerMember` (display or first name).
  async principal(signal: AbortSignal) {
    const all = await this.members(signal)
    const named = (m: z.output<typeof member>, n: string) =>
      [m.display_name, m.first_name].some((x) => x?.trim().toLowerCase() === n)
    const owner = all.filter((m) => named(m, this.ownerMember))
    requireThat(owner.length === 1, "conflict", "Owner's Plane member is ambiguous")
    return owner[0].id
  }
  projects(signal: AbortSignal) {
    return this.once("projects", () => this.all(this.root + "projects/", project, signal))
  }
  async project(ref: string, signal: AbortSignal) {
    const all = await this.projects(signal)
    const want = ref.trim().toLowerCase()
    const hit = all.filter(
      (p) => p.id === ref || p.identifier.toLowerCase() === want || p.name.toLowerCase() === want,
    )
    requireThat(hit.length === 1, "missing-capability", "No such Plane project")
    return hit[0]
  }
  states(projectId: string, signal: AbortSignal) {
    return this.once("states:" + projectId, () =>
      this.all(this.root + "projects/" + id.parse(projectId) + "/states/", state, signal),
    )
  }
  // A state by its exact name, case-insensitive. The worker treats only the
  // exact names Backlog and In Progress as open.
  async stateId(projectId: string, name: string, signal: AbortSignal) {
    const hit = (await this.states(projectId, signal)).filter(
      (s) => s.name.trim().toLowerCase() === name.toLowerCase(),
    )
    requireThat(hit.length === 1, "missing-capability", "Plane has no state named " + name)
    return hit[0].id
  }
  async stateName(projectId: string, stateId: string, signal: AbortSignal) {
    return (await this.states(projectId, signal)).find((s) => s.id === stateId)?.name ?? "Unknown"
  }
  labels(projectId: string, signal: AbortSignal) {
    return this.once("labels:" + projectId, () =>
      this.all(this.root + "projects/" + id.parse(projectId) + "/labels/", label, signal),
    )
  }
  async list(projectId: string, signal: AbortSignal) {
    return (await this.all(this.items(projectId), workItem, signal)).filter(
      (r) => !r.deleted_at && !r.is_draft,
    )
  }
  item(projectId: string, itemId: string, signal: AbortSignal) {
    return this.get(this.items(projectId) + id.parse(itemId) + "/", workItem, signal)
  }
  async byKey(code: string, signal: AbortSignal) {
    const m = /^([A-Z0-9_]{1,12})-([1-9]\d{0,7})$/.exec(code.trim().toUpperCase())
    requireThat(m, "bad-input", "Use a Plane key like DEMO-12")
    const p = await this.project(m[1], signal)
    const row = await this.get(this.root + "work-items/" + m[1] + "-" + m[2] + "/", workItem, signal)
    requireThat(row.project === p.id && row.sequence_id === Number(m[2]), "conflict")
    return { project: p, item: row }
  }
  comments(projectId: string, itemId: string, signal: AbortSignal) {
    return this.all(this.items(projectId) + id.parse(itemId) + "/comments/", comment, signal).then((r) =>
      r.filter((c) => !c.deleted_at),
    )
  }
  links(projectId: string, itemId: string, signal: AbortSignal) {
    return this.all(this.items(projectId) + id.parse(itemId) + "/links/", link, signal)
  }
  url(web: string, p: Project, item: WorkItem) {
    return web.replace(/\/$/, "") + "/" + this.workspace + "/projects/" + p.id + "/issues/" + item.id
  }
  key(p: Project, item: WorkItem) {
    return p.identifier + "-" + item.sequence_id
  }

  private async write<T>(
    kind: WriteKind,
    p: Project | undefined,
    target: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    requireThat(!p || this.writable(p), "auth", "The assistant may not write to this Plane project here")
    const start = performance.now()
    const out = await fn()
    this.onWrite?.(kind, target, Math.round(performance.now() - start))
    return out
  }
  // Creating a project is allowed only through `ensureProject`, by exact name.
  async ensureProject(
    name: string,
    identifier: string,
    signal: AbortSignal,
    allowCreate: (name: string) => boolean,
  ) {
    const existing = (await this.projects(signal)).filter((p) => p.name === name && !p.archived_at)
    if (existing.length) {
      requireThat(existing.length === 1, "conflict")
      return existing[0]
    }
    requireThat(allowCreate(name) && /^[A-Z][A-Z0-9]{1,11}$/.test(identifier), "auth")
    const made = await this.write("project", undefined, "project:" + identifier, () =>
      this.send(
        this.root + "projects/",
        {
          signal,
          method: "POST",
          body: {
            name,
            identifier,
            network: 0,
            description: "Attaché's lab project. Test work only; no other worker acts here.",
          },
        },
        project,
      ),
    )
    this.forget()
    return made
  }
  // The assistant's queue states (Needs owner, Failed, Waiting) on a project that lacks them.
  async ensureState(p: Project, name: string, group: string, signal: AbortSignal) {
    const hit = (await this.states(p.id, signal)).find((s) => s.name.toLowerCase() === name.toLowerCase())
    if (hit) return hit.id
    const made = await this.write("label", p, p.identifier + ":state", () =>
      this.send(
        this.root + "projects/" + p.id + "/states/",
        { signal, method: "POST", body: { name, group, color: "#9ca3af" } },
        state,
      ),
    )
    this.cache.delete("states:" + p.id)
    return made.id
  }
  async ensureLabel(p: Project, name: string, signal: AbortSignal) {
    const hit = (await this.labels(p.id, signal)).find((l) => l.name.toLowerCase() === name.toLowerCase())
    if (hit) return hit.id
    const made = await this.write("label", p, p.identifier + ":label", () =>
      this.send(
        this.root + "projects/" + p.id + "/labels/",
        { signal, method: "POST", body: { name, color: "#6b7280" } },
        label,
      ),
    )
    this.cache.delete("labels:" + p.id)
    return made.id
  }
  create(p: Project, body: Record<string, unknown>, signal: AbortSignal) {
    return this.write("item", p, p.identifier + ":new", () =>
      this.send(this.items(p.id), { signal, method: "POST", body }, workItem),
    )
  }
  update(p: Project, item: WorkItem, body: Record<string, unknown>, signal: AbortSignal) {
    return this.write("update", p, this.key(p, item), () =>
      this.send(this.items(p.id) + item.id + "/", { signal, method: "PATCH", body }, workItem),
    )
  }
  // A comment carries an external reference so a lost acknowledgement can be
  // recovered by reading the comments back instead of posting twice.
  async comment(
    p: Project,
    item: WorkItem,
    bodyHtml: string,
    ref: string,
    source: string,
    signal: AbortSignal,
  ) {
    const prior = (await this.comments(p.id, item.id, signal)).find(
      (c) => c.external_source === source && c.external_id === ref,
    )
    if (prior) return prior
    return this.write("comment", p, this.key(p, item), () =>
      this.send(
        this.items(p.id) + item.id + "/comments/",
        {
          signal,
          method: "POST",
          body: { comment_html: bodyHtml, external_source: source, external_id: ref },
        },
        comment,
      ),
    )
  }
  async link(p: Project, item: WorkItem, url: string, title: string, signal: AbortSignal) {
    const prior = (await this.links(p.id, item.id, signal)).find((l) => l.url === url)
    if (prior) return prior
    return this.write("link", p, this.key(p, item), () =>
      this.send(
        this.items(p.id) + item.id + "/links/",
        { signal, method: "POST", body: { url, title } },
        link,
      ),
    )
  }
}

// Plain text from Plane's description or comment HTML, for prompts and matching.
export function planeText(source: string | null | undefined) {
  return (source ?? "")
    .replace(/<(?:br|\/p|\/li|\/h\d|\/pre|\/blockquote)\s*\/?>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}
// Small Markdown subset to Plane HTML: paragraphs, bullet lists and links.
export function planeHtml(text: string) {
  const inline = (s: string) =>
    html(s).replace(
      /\[([^\]]{1,200})\]\((https:\/\/[^\s)]{1,1500})\)/g,
      (_m, t: string, u: string) => '<a href="' + u + '">' + t + "</a>",
    )
  return text
    .trim()
    .split(/\n\s*\n/)
    .map((block) => {
      const lines = block.split("\n").filter((l) => l.trim())
      if (lines.length && lines.every((l) => /^\s*[-*]\s+/.test(l)))
        return (
          "<ul>" +
          lines.map((l) => "<li>" + inline(l.replace(/^\s*[-*]\s+/, "")) + "</li>").join("") +
          "</ul>"
        )
      return "<p>" + lines.map(inline).join("<br>") + "</p>"
    })
    .join("")
}
