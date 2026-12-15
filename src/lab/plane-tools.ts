import { z } from "zod"
import { ownerName } from "../core/names.ts"
import { excerpt, key } from "../core/util.ts"
import { ownerSurfaces } from "../tools/daily.ts"
import type { Registry, Tool } from "../tools/registry.ts"
import {
  planeHtml,
  planeText,
  priorities,
  type PlaneWorkspace,
  type Project,
} from "../adapters/plane-workspace.ts"
import { openStates, queueTask, type Queue } from "../work/plane-intake.ts"
import type { EffectGate } from "./effects.ts"

// The assistant's Plane tools: list and read anything in its workspace, and queue,
// comment on and update work. Writes reach Plane only in a project the
// workspace client admits (in the lab, the Attaché Lab project); anywhere else
// they go to the recorded sink with the exact payload.
const base = {
  version: 1,
  surfaces: ownerSurfaces,
  private: true,
  idempotency: "pure" as const,
  permission: "work",
  credential: "plane",
}
const any = z.unknown()
const planeKey = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_]{1,12}-[1-9]\d{0,7}$/)
export type PlaneToolOptions = { ws: PlaneWorkspace; web: string; queue?: Queue; gate: EffectGate }

export function registerPlaneTools(reg: Registry, o: PlaneToolOptions) {
  const { ws, gate } = o
  const names: string[] = []
  const add = <I, R>(tool: Tool<I, R>) => {
    reg.register(tool)
    names.push(tool.name)
  }
  const summary = async (p: Project, signal: AbortSignal, all = false) => {
    const states = new Map((await ws.states(p.id, signal)).map((s) => [s.id, s.name]))
    const me = (await ws.me(signal)).id
    const owner = await ws.principal(signal).catch(() => "")
    const labels = new Map((await ws.labels(p.id, signal).catch(() => [])).map((l) => [l.id, l.name]))
    return (await ws.list(p.id, signal))
      .filter(
        (i) => all || !["done", "cancelled", "failed"].includes((states.get(i.state) ?? "").toLowerCase()),
      )
      .sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? ""))
      .map((i) => ({
        key: ws.key(p, i),
        title: excerpt(i.name, 200),
        state: states.get(i.state),
        priority: i.priority,
        labels: i.labels.map((l) => labels.get(l)).filter(Boolean),
        owner: i.assignees.includes(me)
          ? "assistant"
          : i.assignees.includes(owner)
            ? "owner"
            : i.assignees.length
              ? "other"
              : "none",
        due: i.target_date ?? undefined,
        parent: i.parent ? true : undefined,
        url: ws.url(o.web, p, i),
      }))
  }
  add({
    ...base,
    effect: "read",
    name: "plane_tasks",
    deadline: 30_000,
    description:
      "List Plane work items. With a project (identifier like DEMO or HOST, or its name): its open items, or every item with all true. Without one: the assistant's own open queue (Backlog and In Progress, assigned to the assistant) across its projects. Read-only.",
    input: z
      .object({ project: z.string().trim().min(1).max(80).optional(), all: z.boolean().optional() })
      .strict(),
    result: any,
    execute: (q, ctx) =>
      gate.read("plane_tasks", "plane:" + (q.project ?? "queue"), async () => {
        if (q.project) {
          const p = await ws.project(q.project, ctx.signal)
          const rows = await summary(p, ctx.signal, q.all)
          return { project: p.identifier, total: rows.length, items: rows.slice(0, 60) }
        }
        const mine = []
        for (const p of await ws.projects(ctx.signal))
          for (const r of await summary(p, ctx.signal).catch(() => []))
            if (r.owner === "assistant" && openStates.includes((r.state ?? "").toLowerCase())) mine.push(r)
        return { queue: mine.length, items: mine.slice(0, 60) }
      }),
    verify: (_r, q) => [key("plane_tasks", q, Date.now())],
  })
  add({
    ...base,
    effect: "read",
    name: "plane_item",
    deadline: 30_000,
    description:
      "Read one Plane work item by key (like DEMO-12): title, state, priority, labels, description, links and recent comments. Read-only.",
    input: z.object({ key: planeKey }).strict(),
    result: any,
    execute: (q, ctx) =>
      gate.read("plane_item", "plane:" + q.key.toUpperCase(), async () => {
        const { project, item } = await ws.byKey(q.key, ctx.signal)
        const [state, labels, comments, links] = await Promise.all([
          ws.stateName(project.id, item.state, ctx.signal),
          ws.labels(project.id, ctx.signal),
          ws.comments(project.id, item.id, ctx.signal),
          ws.links(project.id, item.id, ctx.signal),
        ])
        return {
          key: ws.key(project, item),
          title: item.name,
          state,
          priority: item.priority,
          labels: labels.filter((l) => item.labels.includes(l.id)).map((l) => l.name),
          due: item.target_date ?? undefined,
          url: ws.url(o.web, project, item),
          description: excerpt(planeText(item.description_html), 6000),
          links: links.map((l) => ({ title: l.title, url: l.url })),
          comments: comments
            .sort((a, b) => a.created_at.localeCompare(b.created_at))
            .slice(-10)
            .map((c) => ({ at: c.created_at, text: excerpt(planeText(c.comment_html), 1500) })),
        }
      }),
    verify: (_r, q) => [key("plane_item", q, Date.now())],
  })
  const blocked = (tool: string, target: string, payload: unknown) =>
    gate.sink(tool, target, "RIW", payload, "Plane writes reach only the lab project here")
  const writable = async (code: string, signal: AbortSignal) => {
    const { project, item } = await ws.byKey(code, signal)
    return { project, item, ok: ws.writable(project) }
  }
  if (o.queue) {
    const queue = o.queue
    add({
      ...base,
      effect: "prepare",
      name: "plane_queue",
      deadline: 45_000,
      description:
        "Queue a piece of the assistant's own work as a Plane item for its paced worker: assigned to the assistant, Backlog. Give a short imperative title, the goal and when it is done. Include the owner's exact words in quote when they asked for it. Duplicates and a full queue (15 open) are refused; server work needs their quote.",
      input: z
        .object({
          title: z.string().trim().min(4).max(200),
          goal: z.string().trim().min(10).max(2000),
          done: z.string().trim().min(10).max(2000),
          why: z.string().trim().max(1000).optional(),
          priority: z.enum(["urgent", "high", "medium", "low"]).optional(),
          quote: z.string().trim().max(1000).optional(),
        })
        .strict(),
      result: any,
      execute: async (q, ctx) => {
        if (!ws.writable(queue.project)) return blocked("plane_queue", "plane:" + queue.project.identifier, q)
        const at = new Date(ctx.run.created).toISOString().slice(0, 10)
        return queueTask(
          queue,
          {
            title: q.title,
            goal: q.goal,
            done: q.done,
            why: q.why,
            priority: q.priority,
            sourceKey: ctx.run.origin.surface + ":" + ctx.run.origin.message + ":" + q.title,
            request: q.quote ? { quote: q.quote, source: ctx.run.origin.surface, at } : undefined,
          },
          ctx.signal,
        )
      },
      verify: (r) => [key("plane_queue", r)],
    })
  }
  add({
    ...base,
    effect: "prepare",
    name: "plane_comment",
    deadline: 30_000,
    description:
      "Add a comment to a Plane work item by key. Plain text; links as [title](https://...). In the Attaché Lab project (ALAB) the write really happens; elsewhere it is recorded only.",
    input: z.object({ key: planeKey, text: z.string().trim().min(2).max(6000) }).strict(),
    result: any,
    execute: async (q, ctx) => {
      const { project, item, ok } = await writable(q.key, ctx.signal)
      if (!ok) return blocked("plane_comment", "plane:" + q.key, q)
      const c = await ws.comment(project, item, planeHtml(q.text), key(ctx.run.id, q), "attache", ctx.signal)
      return { key: ws.key(project, item), comment: c.id, done: true }
    },
    verify: (r) => [key("plane_comment", r)],
  })
  add({
    ...base,
    effect: "prepare",
    name: "plane_update",
    deadline: 30_000,
    description:
      "Change one or more Plane work items by key (keys: up to 20, same change for each): the state (exact name such as Backlog, In Progress, Waiting, Needs owner, Done), the priority, or add a label. In the Attaché Lab project (ALAB) the write really happens and is read back; elsewhere it is recorded only.",
    input: z
      .object({
        keys: z.array(planeKey).min(1).max(20),
        state: z.string().trim().min(2).max(40).optional(),
        priority: z.enum(priorities).optional(),
        add_label: z.string().trim().min(2).max(40).optional(),
      })
      .strict(),
    result: any,
    execute: async (q, ctx) => {
      const results = []
      for (const code of [...new Set(q.keys.map((k) => k.toUpperCase()))]) {
        const { project, item, ok } = await writable(code, ctx.signal)
        if (!ok) {
          results.push({ key: code, ...blocked("plane_update", "plane:" + code, { ...q, keys: [code] }) })
          continue
        }
        const body: Record<string, unknown> = {}
        if (q.state) body.state = await ws.stateId(project.id, q.state, ctx.signal)
        if (q.priority) body.priority = q.priority
        if (q.add_label)
          body.labels = [...new Set([...item.labels, await ws.ensureLabel(project, q.add_label, ctx.signal)])]
        if (!Object.keys(body).length) {
          results.push({ key: code, done: false, refused: "Nothing to change" })
          continue
        }
        await ws.update(project, item, body, ctx.signal)
        const back = await ws.item(project.id, item.id, ctx.signal)
        const read =
          (!body.state || back.state === body.state) &&
          (!q.priority || back.priority === q.priority) &&
          (!body.labels || (body.labels as string[]).every((l) => back.labels.includes(l)))
        results.push({
          key: code,
          done: read,
          readBack: read,
          ...(read ? {} : { refused: "The change did not read back" }),
        })
      }
      return { results, done: results.every((r) => r.done) }
    },
    verify: (r) => [key("plane_update", r)],
  })
  return names
}

// The lab's Plane binding: the assistant's key from the vault, writes admitted
// only in the dedicated lab project (no other worker acts there), each write
// receipted on the effect gate as an allowed reversible internal write.
export const labProjectName = () => process.env.ATTACHE_LAB_PLANE_PROJECT ?? "Attaché Lab"
export const labProjectIdentifier = () => process.env.ATTACHE_LAB_PLANE_IDENTIFIER ?? "ALAB"
export const planeWeb = () => process.env.ATTACHE_LAB_PLANE_WEB ?? "https://plane.example.com"
export async function labPlane(
  api: import("../adapters/http.ts").Http,
  workspace: string,
  gate: EffectGate,
  signal: AbortSignal,
) {
  const { PlaneWorkspace } = await import("../adapters/plane-workspace.ts")
  const name = labProjectName()
  const ws = new PlaneWorkspace({
    api,
    workspace,
    ownerMember: process.env.ATTACHE_LAB_PLANE_OWNER ?? ownerName(),
    writable: (p) => p.name === name && !p.archived_at,
    onWrite: (kind, target, ms) =>
      gate.record({
        tool: "plane_" + kind,
        target: "plane:" + target,
        class: "RIW",
        verdict: "allowed",
        reason: "lab project",
        ms,
      }),
  })
  const project = (await ws.projects(signal)).find((p) => p.name === name && !p.archived_at)
  return { ws, project, queue: project ? ({ ws, project, web: planeWeb() } satisfies Queue) : undefined }
}
