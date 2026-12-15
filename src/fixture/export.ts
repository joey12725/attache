import { writeFileSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { atomic } from "../core/files.ts"
import { html, requireThat } from "../core/util.ts"
import type { Run } from "../core/types.ts"
import type { World } from "./world.ts"
import { assistantName } from "../core/names.ts"

export function exportResult(world: World, run: Run, root: string, name?: string) {
  const link = run.outcome?.url
  requireThat(
    link && run.state === "done" && run.proof && link.startsWith("https://fixture.invalid/result/"),
    "partial",
  )
  const raw = world.db.get<string>("artifacts", link)
  const ticket = world.board.items().find((x) => x.issue.request === run.id)
  requireThat(
    raw && ticket && ticket.projection.state === "done" && ticket.projection.receipt === run.proof,
    "partial",
  )
  const base = name ?? run.id
  requireThat(/^[\w-]+$/.test(base) && /^LAB-\d+$/.test(ticket.issue.key))
  const path = join(root, base + (raw.startsWith("<!") ? ".html" : ".txt"))
  const detail = base + "-work.html"
  const result = raw.replaceAll(ticket.issue.url, detail)
  const p = ticket.projection
  mkdirSync(root, { recursive: true, mode: 0o700 })
  writeFileSync(path, result, { mode: 0o600 })
  writeFileSync(
    join(root, detail),
    `<!doctype html><html lang="en"><head><meta charset=utf-8><meta name="viewport" content="width=device-width,initial-scale=1"><title>${html(ticket.issue.key)} · Fixture</title>
  <style>body{background:#f6f1df;color:#192b27;margin:8vh auto;max-width:42rem;font:18px/1.55 system-ui;padding:0 6vw}h1{font:normal clamp(2rem,6vw,4rem)/1.1 Georgia,serif;letter-spacing:-.035em}a{color:inherit;padding:14px;border:1px solid;border-radius:6px;display:inline-block;margin-top:12px}strong{color:#97341a}</style></head>
  <main><strong>${html(ticket.issue.key)} · Local Plane fixture</strong><h1>${html(p.excerpt)}</h1><p>Delivered · Revision ${p.revision}</p>
  <h2>Acceptance criteria</h2><ul>${p.acceptance.map((x) => "<li>" + html(x) + "</li>").join("")}</ul><a href="${html(path.split("/").at(-1)!)}">Open the result ↗</a></main></html>`,
    { mode: 0o600 },
  )
  return { path, issue: join(root, detail) }
}

// Fixture work links are local, dated snapshots. Only export an item the
// private response actually linked, with its corresponding external record.
export function localWorkLinks(world: World, r: Run, text: string, root: string) {
  if (!text.includes("https://fixture.invalid/lab/browse/")) return text
  const tickets = world.board.items()
  return text.replace(/https:\/\/fixture\.invalid\/lab\/browse\/LAB-\d+\//g, (url) => {
    const ticket = tickets.find((t) => t.issue.url === url)
    if (!ticket) return url
    const { issue, projection: p } = ticket
    const self = r.plane?.id === issue.id
    if (!self && r.outcome?.url !== url && !r.outcome?.evidence?.includes(issue.id) && !r.payload?.rundown)
      return url
    if (
      !/^LAB-\d+$/.test(issue.key) ||
      issue.request !== p.request ||
      issue.revision !== p.revision ||
      issue.version !== p.version ||
      !/^[a-f0-9]{32}$/.test(p.version)
    )
      return url
    const file = join(root, "work", issue.key + "-" + p.version.slice(0, 10) + ".txt")
    const title = p.assignee === "principal" ? p.excerpt.split(" — “")[0] : p.excerpt
    const status = [
      issue.key + " · " + p.state + " · Revision " + p.revision,
      title,
      "",
      p.assignee === "principal" ? "Assigned to you" : "Assigned to " + assistantName(),
      p.deadline ? "Due " + new Date(p.deadline).toISOString() : "",
      p.progress,
      p.remaining,
      "Snapshot of the simulated Plane item at " + new Date(world.db.clock.now()).toISOString(),
      "Use /work in this lab to check the current state.",
    ]
      .filter(Boolean)
      .join("\n")
    atomic(file, status + "\n")
    return pathToFileURL(file).href
  })
}
