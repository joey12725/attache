import { z } from "zod"
import { day, iso, minute, requireThat } from "../core/util.ts"
import type { Store } from "../core/store.ts"
import type { Http } from "../adapters/http.ts"
import type { JobHandler } from "./jobs.ts"

// Handlers for the job host. Each one either finishes its work in the run or
// reports a receipt for what it checked. None of them sends anything itself:
// output goes through the host's delivery, which the lab routes to its sink.

// A reminder the owner asked for. The text is their request, delivered once per occurrence.
export const reminder: JobHandler = async ({ job }) => {
  requireThat(job.text, "bad-input")
  return { output: job.text }
}

// The paced Plane worker's pacing rule, ported from Hermes: count the assistant's
// open items and dispatch one bounded worker run no more often than every
// 24 h divided by that count, clamped between 15 minutes and a week. With no
// eligible items it stays silent.
export function paceInterval(count: number) {
  if (count <= 0) return undefined
  return Math.min(7 * day, Math.max(15 * minute, Math.round(day / count)))
}
export type PlaneQueue = (
  signal: AbortSignal,
  only?: string[],
) => Promise<{ eligible: number; projects: number }>
export type Dispatch = (signal: AbortSignal) => Promise<string>
export function planePace(store: Store, queue: PlaneQueue, dispatch: Dispatch): JobHandler {
  return async ({ job, signal, checkpoint }) => {
    const { eligible, projects } = await queue(signal, job.scope)
    checkpoint("eligible " + eligible)
    const interval = paceInterval(eligible)
    const now = store.clock.now()
    const last = store.get<number>("plane-pace", job.id)
    const base = `eligible=${eligible} projects=${projects}`
    if (interval === undefined) return { silent: true, receipt: base + " idle" }
    if (last !== undefined && now - last < interval)
      return {
        silent: true,
        receipt: `${base} interval=${Math.round(interval / minute)}m next=${iso(last + interval)}`,
      }
    const ref = await dispatch(signal)
    store.put("plane-pace", job.id, now)
    return { silent: true, receipt: `${base} interval=${Math.round(interval / minute)}m dispatched=${ref}` }
  }
}

// The assistant's open Plane items: assigned to the assistant's identity and in Backlog or In
// Progress, in the projects the job names by identifier (all readable
// projects when it names none). Read-only.
const loose = z.record(z.string(), z.unknown())
const page = z
  .object({
    results: z.array(loose).max(1000),
    next_cursor: z.string().nullish(),
    next_page_results: z.boolean().nullish(),
  })
  .passthrough()
export function planeQueue(api: Http, workspace: () => Promise<string>): PlaneQueue {
  return async (signal, only) => {
    const slug = await workspace()
    requireThat(/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(slug), "bad-input")
    const me = await api.json("users/me/", { signal }, z.object({ id: z.string() }).passthrough())
    const base = "workspaces/" + slug + "/projects/"
    const projects = await api.json(base, { signal }, page)
    let eligible = 0,
      readable = 0
    for (const p of projects.results) {
      if (p.archived_at || (only && !only.includes(String(p.identifier)))) continue
      const id = String(p.id)
      requireThat(/^[0-9a-f-]{36}$/.test(id), "partial")
      const states = await api.json(base + id + "/states/", { signal }, page).catch(() => undefined)
      if (!states) continue
      readable++
      // Exactly Backlog and In Progress, as on Hermes. Waiting and Needs owner are not work to take.
      const open = new Set(
        states.results
          .filter((s) =>
            ["backlog", "in progress"].includes(
              String(s.name ?? "")
                .trim()
                .toLowerCase(),
            ),
          )
          .map((s) => String(s.id)),
      )
      let cursor: string | undefined
      for (let i = 0; i < 20; i++) {
        const q = new URLSearchParams({ per_page: "100", ...(cursor ? { cursor } : {}) })
        const items = await api.json(base + id + "/issues/?" + q, { signal }, page)
        for (const it of items.results)
          if (open.has(String(it.state)) && Array.isArray(it.assignees) && it.assignees.includes(me.id))
            eligible++
        if (!items.next_page_results || !items.next_cursor) break
        cursor = items.next_cursor
      }
    }
    return { eligible, projects: readable }
  }
}
