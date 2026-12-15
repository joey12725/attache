import { z } from "zod"
import type { Http } from "./http.ts"
import type { PlaneConfig } from "./plane.ts"
import type { CheckedList, ListBackend } from "../work/list-source.ts"
import { safeLabel } from "../work/list-source.ts"
import { Fault, key, requireThat } from "../core/util.ts"

const id = z.string().regex(/^[a-zA-Z0-9_-]+$/)
const definition = z
  .object({
    name: z
      .string()
      .regex(/^[a-z][a-z0-9 -]{0,34}$/)
      .refine(
        (n) =>
          n.trim() === n && !/ + /u.test(n) && !["task", "guest", "play", "watch", "contact"].includes(n),
      ),
    id,
    code: z.string().regex(/^[A-Z0-9_]+-[1-9]\d*$/),
    title: z.string().refine(safeLabel),
  })
  .strict()
export const planeLists = z
  .array(definition)
  .max(10)
  .refine((rows) =>
    ["name", "id", "code"].every(
      (k) => new Set(rows.map((r) => r[k as keyof typeof r])).size === rows.length,
    ),
  )
const item = z.object({
  id,
  project: id,
  sequence_id: z.int().positive(),
  name: z.string(),
  state: id,
  assignees: z.array(id),
  parent: id.nullable(),
  updated_at: z.string().min(1),
  archived_at: z.string().nullish(),
  deleted_at: z.string().nullish(),
  is_draft: z.boolean().optional(),
  external_source: z.string().nullish(),
  external_id: z.string().nullish(),
})
const page = z.object({
  results: z.array(item).max(100),
  total_results: z.int().min(1).max(2000),
  next_page_results: z.boolean(),
  next_cursor: z.string().nullish(),
})

// This binding is opt-in. A project label or fuzzy title cannot identify a
// list. Read every page because the v1 filter need not enforce the parent.
export function planeListSource(api: Http, c: PlaneConfig): ListBackend {
  const prefix = "api/v1/workspaces/" + c.workspace + "/",
    items = prefix + "projects/" + c.project + "/work-items/"
  const definitions = planeLists.parse(c.lists ?? [])
  const find = (name: string) => {
    const match = definitions.find((v) => v.name === name)
    requireThat(match && match.code.startsWith(c.identifier + "-"), "missing-capability")
    return match
  }
  const current = (r: z.output<typeof item>) =>
    !r.deleted_at && !r.is_draft && !r.archived_at && r.state !== c.states.cancelled
  const owned = (r: z.output<typeof item>) =>
    r.assignees.length === 1 &&
    r.assignees[0] === c.principal &&
    r.external_source !== "attache" &&
    Object.values(c.states).includes(r.state)
  async function read(name: string, signal: AbortSignal): Promise<CheckedList> {
    const parent = find(name)
    await api.json("api/v1/users/me/", { signal }, z.object({ id: z.literal(c.assistant) }))
    const check = async () => {
      const row = await api.json(prefix + "work-items/" + parent.code + "/", { signal }, item)
      requireThat(
        row.id === parent.id &&
          row.project === c.project &&
          parent.code === c.identifier + "-" + row.sequence_id &&
          row.name === parent.title &&
          owned(row) &&
          current(row) &&
          row.state !== c.states.done,
        "conflict",
      )
      return key(row)
    }
    const before = await check(),
      ids = new Set<string>(),
      cursors = new Set<string>()
    const target = key(api.base.href, c.workspace, c.project, c.principal, c.assistant, c.states, parent)
    const rows: CheckedList["rows"] = []
    let seen = false,
      cursor = "",
      total: number | undefined
    for (let i = 0; i < 20; i++) {
      const data = await api.json(items + "?per_page=100" + cursor, { signal }, page)
      total ??= data.total_results
      requireThat(total === data.total_results && data.results.length, "partial")
      for (const r of data.results) {
        requireThat(r.project === c.project && !ids.has(r.id), "partial")
        ids.add(r.id)
        if (r.id === parent.id) {
          requireThat(before === key(r), "conflict")
          seen = true
        }
        if (r.parent !== parent.id || !current(r)) continue
        requireThat(
          owned(r) && safeLabel(r.name) && r.name === r.name.trim() && r.state !== c.states.failed,
          "conflict",
        )
        rows.push({
          id: r.id,
          label: r.name,
          done: r.state === c.states.done,
          version: key(target, r),
          createdBy: r.external_source === "attache-list" ? (r.external_id ?? undefined) : undefined,
        })
      }
      if (!data.next_page_results) {
        requireThat(seen && ids.size === total, "partial")
        requireThat(before === (await check()), "conflict")
        return { target, rows }
      }
      requireThat(ids.size < total && data.next_cursor && !cursors.has(data.next_cursor), "partial")
      cursors.add(data.next_cursor)
      cursor = "&cursor=" + encodeURIComponent(data.next_cursor)
    }
    throw new Fault("partial")
  }
  return {
    bound: (name) => definitions.some((r) => r.name === name),
    read,
    write: async (ref, change, signal, guards) => {
      const parent = find(change.list)
      if (change.change === "done")
        requireThat(id.safeParse(change.item).success && change.item !== parent.id, "auth")
      const body =
        change.change === "add"
          ? {
              name: change.label,
              parent: parent.id,
              state: c.states.backlog,
              assignees: [c.principal],
              external_id: ref,
              external_source: "attache-list",
            }
          : { state: c.states.done }
      const res = await api.request(items + (change.change === "done" ? change.item + "/" : ""), {
        method: change.change === "add" ? "POST" : "PATCH",
        body,
        signal,
        ...guards,
      })
      await res.body?.cancel()
    },
  }
}
