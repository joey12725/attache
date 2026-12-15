import { confirmComment, receiptComment, type CommentReceipt } from "./plane-receipt.ts"
import { planeLists } from "./plane-lists.ts"
import { z } from "zod"
import type { Board, Grant, Issue, Observed, Projection, RunState } from "../core/types.ts"
import { day, excerpt, Fault, html, key, requireThat, safeURL, sensitive } from "../core/util.ts"
import { taskOperation, type TaskSnapshot, type PersonalBoard } from "../work/tasks.ts"
import { operationDigest, type Operation, type Proof } from "../work/authority.ts"
import { Http } from "./http.ts"
import type { Store } from "../core/store.ts"

type Commit = {
  id?: string
  version: string
  state: RunState
  assignee: string
  name: string
  comment?: CommentReceipt
}
const slug = z.string().regex(/^[a-zA-Z0-9_-]+$/)
export const planeConfig = z
  .object({
    workspace: slug,
    project: slug,
    identifier: slug,
    assistant: slug,
    principal: slug,
    web: z.string().refine((url) => safeURL(url, true) && !/[?#]/.test(url)),
    browse: z.boolean().default(false),
    lists: planeLists.optional(),
    states: z.record(
      z.enum(["backlog", "running", "waiting", "needs-owner", "delivering", "done", "failed", "cancelled"]),
      slug,
    ),
  })
  .refine(
    (c) =>
      c.assistant !== c.principal &&
      (!c.lists?.length ||
        (c.states.backlog !== c.states.done && c.lists.every((x) => x.code.startsWith(c.identifier + "-")))),
  )
export type PlaneConfig = z.input<typeof planeConfig>
const summary = z.object({
  id: slug,
  sequence_id: z.int().positive(),
  project: slug.optional(),
  state: slug,
  external_id: z.string().nullable().optional(),
  external_source: z.string().nullable().optional(),
  description_html: z.string().nullable().optional(),
  name: z.string(),
  assignees: z.array(z.string()).optional(),
  updated_at: z.string().nullish(),
  target_date: z.iso.date().nullish(),
  deleted_at: z.string().nullish(),
  archived_at: z.string().nullish(),
  is_draft: z.boolean().optional(),
})
const list = <T>(entry: z.ZodType<T>) =>
  z.union([
    z.array(entry),
    z.object({
      results: z.array(entry),
      next_page_results: z.boolean().optional(),
      next_cursor: z.string().nullable().optional(),
    }),
  ])
// The tag belongs to the final standalone paragraph. Owner text can itself
// contain what looks like a tag, including in the quoted request.
function projectionTag(item: z.output<typeof summary>) {
  const match = item.description_html?.match(
    /<p(?:\s[^>]*)?>\s*attache-v([1-9]\d*)-([a-f0-9]{32})\s*<\/p>\s*$/i,
  )
  if (match && Number.isSafeInteger(Number(match[1])))
    return { revision: Number(match[1]), version: match[2] }
}
const resources = ["comments", "links", "activities", "attachments", "relations"] as const
export class Plane implements Board, PersonalBoard {
  config: z.output<typeof planeConfig>
  api: Http
  store: Store
  prefix: string
  items: string
  constructor(api: Http, store: Store, config: PlaneConfig) {
    this.config = planeConfig.parse(config)
    this.api = api
    this.store = store
    this.prefix = "api/v1/workspaces/" + this.config.workspace + "/"
    this.items = this.prefix + "projects/" + this.config.project + "/work-items/"
  }
  async identity(signal: AbortSignal) {
    const me = await this.api.json("api/v1/users/me/", { signal }, z.object({ id: slug }))
    requireThat(me.id === this.config.assistant, "auth", "Plane must use the assistant’s service identity")
    return me.id
  }
  private normalize(item: z.infer<typeof summary>, request: string): Issue {
    requireThat(
      item.external_id === request &&
        item.external_source === "attache" &&
        (!item.project || item.project === this.config.project),
      "conflict",
    )
    const tag = projectionTag(item)
    requireThat(tag, "conflict", "The remote item lost its revision")
    const name = this.config.identifier + "-" + item.sequence_id
    const path = this.config.browse
      ? "browse/" + name + "/"
      : "projects/" + this.config.project + "/issues/" + item.id + "/"
    return {
      id: item.id,
      key: name,
      request,
      revision: tag.revision,
      version: tag.version,
      url: this.config.web.replace(/\/$/, "") + "/" + this.config.workspace + "/" + path,
    }
  }
  async lookup(request: string, signal: AbortSignal) {
    requireThat(/^[a-f0-9]{32}$/.test(request))
    const receipt = this.store.get<Commit>("plane-commit", request)
    const query = this.items + "?external_source=attache&external_id=" + request
    const result = await this.api
      .json(query, { signal }, z.union([summary, list(summary)]))
      .catch(async (error) => {
        // The installed Plane version uses a singular lookup for this filter.
        if (!(error instanceof Fault) || error.code !== "missing-capability") throw error
        await this.api.json(this.items + "?per_page=1", { signal }, list(summary))
        return []
      })
    const rows = Array.isArray(result) ? result : "results" in result ? result.results : [result]
    if (rows.length > 1 || (!Array.isArray(result) && "results" in result && result.next_page_results))
      return "unknown" as const
    if (!rows.length) return receipt ? ("unknown" as const) : ("absent" as const)
    const row = rows[0],
      issue = this.normalize(row, request)
    if (row.deleted_at || row.archived_at || row.is_draft || (receipt?.id && receipt.id !== row.id))
      return "unknown" as const
    if (receipt && receipt.version === issue.version) {
      if (
        row.state !== this.config.states[receipt.state] ||
        row.assignees?.length !== 1 ||
        row.assignees[0] !== receipt.assignee ||
        key(row.name) !== receipt.name
      )
        return "unknown" as const
      if (
        receipt.state === "done" &&
        (!receipt.comment ||
          !confirmComment(
            await this.resources(issue.id, "comments", signal),
            receipt.comment,
            this.config.assistant,
          ))
      )
        return "unknown" as const
      if (receipt.id !== issue.id) this.store.put("plane-commit", request, { ...receipt, id: issue.id })
    } else if (this.store.get<Projection>("plane-sync", request)?.version === issue.version) {
      // A marker copied onto another item cannot substitute for our own commit.
      return "unknown" as const
    }
    return issue
  }
  async byKey(name: string, signal: AbortSignal) {
    requireThat(/^[A-Z0-9_]+-\d+$/.test(name) && name.startsWith(this.config.identifier + "-"))
    const row = await this.api.json(this.prefix + "work-items/" + name + "/", { signal }, summary)
    requireThat(
      row.project === this.config.project && name === this.config.identifier + "-" + row.sequence_id,
      "conflict",
    )
    return row
  }

  private snapshot(r: z.output<typeof summary>): TaskSnapshot {
    requireThat(r.project === this.config.project, "auth")
    const c = this.config,
      code = c.identifier + "-" + r.sequence_id
    const owner = r.assignees?.length === 1 ? r.assignees[0] : undefined
    const assignee = owner === c.principal ? "principal" : owner === c.assistant ? "assistant" : "other"
    const state =
      r.archived_at || r.deleted_at || r.is_draft
        ? "archived"
        : r.state === c.states.done
          ? "done"
          : r.state === c.states.cancelled
            ? "cancelled"
            : "open"
    const path = c.browse ? "browse/" + code + "/" : "projects/" + c.project + "/issues/" + r.id + "/"
    const url = c.web.replace(/\/$/, "") + "/" + c.workspace + "/" + path
    const managed = r.external_source === "attache" ? r.external_id || "unresolved" : undefined
    return {
      key: code,
      id: r.id,
      title: sensitive(r.name) ? "Private item" : excerpt(r.name.replace(/[\x00-\x1f[\]<>]/g, " "), 200),
      assignee,
      state,
      url,
      managed,
      ...(managed ? { projection: projectionTag(r) } : {}),
      ...(r.target_date !== undefined ? { dueDate: r.target_date } : {}),
      version: key(
        r.id,
        r.project,
        r.name,
        r.updated_at,
        r.state,
        r.assignees,
        managed,
        ...(r.target_date === undefined ? [] : [r.target_date]),
      ),
    }
  }
  async task(code: string, signal: AbortSignal) {
    const row = await this.byKey(code, signal)
    return this.snapshot(row)
  }
  async openTasks(signal: AbortSignal) {
    await this.identity(signal)
    const out: TaskSnapshot[] = [],
      cursors = new Set<string>()
    let cursor = ""
    for (let i = 0; i < 20; i++) {
      const page = await this.api.json(this.items + "?per_page=100" + cursor, { signal }, list(summary))
      const rows = Array.isArray(page) ? page : page.results
      for (const row of rows) {
        const item = this.snapshot(row)
        if (item.assignee !== "other" && item.state === "open") out.push(item)
      }
      if (Array.isArray(page) || !page.next_page_results) return out
      requireThat(page.next_cursor && !cursors.has(page.next_cursor), "partial")
      cursors.add(page.next_cursor)
      cursor = "&cursor=" + encodeURIComponent(page.next_cursor)
    }
    throw new Fault("partial")
  }
  async commit(id: string, op: Operation, grant: Grant, signal: AbortSignal, eligible?: () => boolean) {
    requireThat(
      op.capability === "internal-write" &&
        op.action === "plane" &&
        grant.resource === op.target &&
        grant.basis === "explicit" &&
        grant.argumentsDigest === operationDigest(op),
      "auth",
    )
    await this.identity(signal)
    const row = await this.byKey(String(op.args.key), signal),
      item = this.snapshot(row)
    requireThat(
      item.state === "open" &&
        !item.managed &&
        item.assignee !== "other" &&
        operationDigest(taskOperation(item)) === grant.argumentsDigest,
      "conflict",
    )
    const at = this.store.clock.now()
    requireThat(
      !grant.revokedAt && (!grant.expiresAt || Date.parse(grant.expiresAt) > at) && !signal.aborted,
      "expired",
    )
    const res = await this.api.request(this.items + item.id + "/", {
      method: "PATCH",
      body: { state: this.config.states.done },
      signal,
      eligible: () => {
        const now = this.store.clock.now()
        requireThat(
          eligible?.() !== false &&
            !grant.revokedAt &&
            (!grant.expiresAt || Date.parse(grant.expiresAt) > now) &&
            now >= at &&
            now - at < 60_000,
          "expired",
        )
        requireThat(
          this.store.add(
            "task-submit",
            id,
            { subject: item.id, scope: grant.argumentsDigest, at: now },
            { due: now + 14 * day },
          ),
          "unknown",
        )
        return true
      },
    })
    await res.body?.cancel()
  }
  async reconcile(id: string, op: Operation, signal: AbortSignal): Promise<Observed<Proof>> {
    const sent = this.store.get<{ subject: string; scope: string }>("task-submit", id)
    if (!sent) return "absent"
    requireThat(
      sent.subject === op.target &&
        sent.scope === operationDigest(op) &&
        slug.safeParse(sent.subject).success,
      "conflict",
    )
    const item = this.snapshot(await this.api.json(this.items + sent.subject + "/", { signal }, summary))
    if (
      item.id !== sent.subject ||
      item.key !== op.args.key ||
      item.assignee !== op.args.assignee ||
      item.managed
    )
      return "unknown"
    if (item.state !== "done") return "unknown"
    return {
      key: id,
      target: item.id,
      at: this.store.clock.now(),
      state: "complete",
      ref: key(item.key, item.version),
    }
  }
  async resources(id: string, resource: (typeof resources)[number], signal: AbortSignal) {
    requireThat(slug.safeParse(id).success && resources.includes(resource))
    const rows: Record<string, unknown>[] = []
    let cursor = ""
    for (let page = 0; page < 20; page++) {
      const response = await this.api.json(
        this.items + id + "/" + resource + "/" + cursor,
        { signal },
        list(z.record(z.string(), z.unknown())),
      )
      if (Array.isArray(response)) return rows.concat(response)
      rows.push(...response.results)
      if (!response.next_page_results) return rows
      requireThat(response.next_cursor, "partial")
      cursor = "?cursor=" + encodeURIComponent(response.next_cursor)
    }
    throw new Error("Plane pagination limit")
  }
  async upsert(p: Projection, previous: Issue | undefined, signal: AbortSignal, eligible?: () => boolean) {
    requireThat(p.state !== "done" || p.receipt, "conflict", "Cannot close without delivery")
    const receipt = p.state === "done" ? receiptComment(p) : undefined
    if (receipt && !previous) {
      // A fast result can arrive while Plane is down. Make the open item
      // visible first, so its verified receipt can precede the Done state.
      const version = key("recording-receipt", p.version)
      await this.upsert(
        {
          ...p,
          state: "delivering",
          progress: "Recording the delivery receipt",
          remaining: "Verify the receipt and close",
          receipt: undefined,
          result: undefined,
          version,
        },
        undefined,
        signal,
        eligible,
      )
      const observed = await this.lookup(p.request, signal)
      requireThat(
        typeof observed !== "string" && observed.version === version && observed.revision === p.revision,
        "unknown",
      )
      previous = observed
    }
    await this.identity(signal)
    requireThat(!previous || (previous.request === p.request && previous.revision <= p.revision), "conflict")
    const prior = this.store.get<Commit>("plane-commit", p.request)
    if (!previous) requireThat(!prior, "unknown", "Reconcile an earlier create")
    else requireThat(!prior?.id || prior.id === previous.id, "conflict")
    const verifyItem = async (s: AbortSignal) => {
      if (!previous) return
      const observed = await this.lookup(p.request, s)
      requireThat(
        typeof observed !== "string" &&
          observed.id === previous.id &&
          observed.version === previous.version &&
          observed.revision === previous.revision,
        "conflict",
      )
    }
    const verifyComment = async (s: AbortSignal) => {
      requireThat(previous && receipt, "conflict")
      return confirmComment(
        await this.resources(previous.id, "comments", s),
        receipt.proof,
        this.config.assistant,
      )
    }
    if (receipt && previous && !(await verifyComment(signal))) {
      const ref = receipt.proof.ref
      const response = await this.api.request(this.items + previous.id + "/comments/", {
        signal,
        body: { comment_html: receipt.comment, external_source: "attache", external_id: ref },
        beforeDispatch: verifyItem,
        eligible: () => {
          requireThat(eligible?.() !== false, "expired")
          requireThat(this.store.add("plane-comment", ref, { request: p.request }), "unknown")
          return true
        },
      })
      await response.body?.cancel()
    }
    const assignee = p.assignee === "assistant" ? this.config.assistant : this.config.principal
    const description = [
      p.excerpt,
      "From " + p.source + " · " + new Date(p.when).toISOString(),
      ...p.acceptance,
      p.progress,
      p.remaining,
      p.deadline ? "Due " + new Date(p.deadline).toISOString() : "",
      p.wait ? "Next check " + new Date(p.wait).toISOString() : "",
      "attache-v" + p.revision + "-" + p.version,
    ]
      .filter(Boolean)
      .map((t) => "<p>" + html(t) + "</p>")
      .join("")
    const data = {
      name: excerpt(p.excerpt, 180),
      description_html: description,
      state: this.config.states[p.state],
      assignees: [assignee],
      external_id: p.request,
      external_source: "attache",
      parent: p.parent,
    }
    const update: Commit = {
      id: previous?.id,
      version: p.version,
      state: p.state,
      assignee,
      name: key(data.name),
      comment: receipt?.proof,
    }
    const saved = await this.api.json(
      this.items + (previous ? previous.id + "/" : ""),
      {
        signal,
        method: previous ? "PATCH" : "POST",
        body: data,
        beforeDispatch: async (s) => {
          if (receipt) requireThat(await verifyComment(s), "unknown")
          await verifyItem(s)
        },
        eligible: () => {
          requireThat(eligible?.() !== false, "expired")
          this.store.put("plane-commit", p.request, update)
          return true
        },
      },
      summary,
    )
    const issue = this.normalize(saved, p.request)
    requireThat(issue.version === p.version && (!previous || issue.id === previous.id), "unknown")
    requireThat(
      saved.state === data.state &&
        saved.name === data.name &&
        saved.assignees?.length === 1 &&
        saved.assignees[0] === assignee &&
        !saved.is_draft &&
        !saved.archived_at &&
        !saved.deleted_at,
      "unknown",
    )
    this.store.put("plane-commit", p.request, { ...update, id: issue.id })
  }
}
