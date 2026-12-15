import { html, key, requireThat } from "../core/util.ts"
import {
  planeHtml,
  planeText,
  type PlaneWorkspace,
  type Project,
  type WorkItem,
} from "../adapters/plane-workspace.ts"

// Queue the assistant's autonomous work as Plane items: assigned to the
// assistant, Backlog, with the owner's request block. All autonomous work goes
// through Plane. Server work is filed only when the owner asked for it with
// clear instructions, and the item then carries their quote, source and date
// and the server label (default "server-work"). Media requests are always fine.

export const maxOpen = 15
export const openStates = ["backlog", "in progress"]
export const intakeSource = "attache-intake"

export type OwnerRequest = { quote: string; source: string; at: string }
export type IntakeRequest = {
  title: string
  priority?: "urgent" | "high" | "medium" | "low"
  // The stable origin, for example "discord:<message id>" or "lens:<row>".
  sourceKey?: string
  request?: OwnerRequest
  goal: string
  why?: string
  done: string
  boundaries?: string
  proactive?: boolean
  labels?: string[]
}
export type IntakeResult =
  | { status: "created"; key: string; url: string; id: string }
  | { status: "duplicate"; reason: string; key: string; url: string }
  | { status: "queue_full"; open: number }
  | { status: "refused"; reason: string }

export const norm = (title: string) =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()

// Installation policy for what may be queued. `protected` names organisations
// (an employer, a client, a bank) where the assistant only answers, suggests
// and drafts proposals: nothing that changes their systems is ever queued.
// `serverWords` adds the owner's own host and service names to the generic
// server vocabulary below. `serverLabel` marks server items.
export type IntakePolicy = { protected: string[]; serverWords: string[]; serverLabel: string }
export const defaultIntakePolicy: IntakePolicy = {
  protected: [],
  serverWords: [],
  serverLabel: "server-work",
}
let current: IntakePolicy = defaultIntakePolicy
export function configureIntake(policy: Partial<IntakePolicy> = {}) {
  current = { ...defaultIntakePolicy, ...policy }
  return current
}
export const intakePolicy = () => current
const escape = (s: string) =>
  s
    .trim()
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\s+/g, "\\s+")
const words = (list: string[]) => list.map(escape).filter(Boolean)

// Links are dropped first: a Plane workspace slug may itself name a protected organisation.
export function hardBoundary(text: string, policy: IntakePolicy = current) {
  const names = words(policy.protected)
  if (!names.length) return false
  return new RegExp("\\b(?:" + names.join("|") + ")\\b", "i").test(text.replace(/\bhttps?:\/\/\S+/gi, " "))
}
// Generic server vocabulary: hosts, stacks, shares, storage, network and the
// assistant's own containers. Requesting media is the standing exception.
const serverWords =
  /\b(?:nas|homelab|plex|kavita|audiobookshelf|sonarr|radarr|lidarr|prowlarr|bazarr|qbittorrent|gluetun|docker|compose (?:files?|stacks?)|zfs|(?:the )?array disks?|cache pool|mover|(?:smb|nfs|media) shares?|\/boot|crontab|cron jobs? on|user scripts?|cloudflare|tunnel routes?|dns records?|port forward\w*|reverse proxy|infisical|hermes (?:gateway|container)|ssh|as root|root access|(?:audiobook|media|plex|book|game|minecraft|home) server)\b/i
const serverVerbs =
  /\b(?:restart|reboot|install|upgrade|update|configure|reconfigure|change|edit|fix|repair|restore|clean ?up|delete|remove|migrate|move|mount|expose|open|deploy|redeploy|rebuild|set ?up|give\b.{0,40}\baccess|grant|add (?:a |an )?(?:user|account))\b/i
const mediaRequest =
  /\b(?:request|add|download|grab|queue)\b[^.]{0,60}\b(?:movie|film|show|series|season|episode|album|book|audiobook)\b/i
export function serverWork(text: string, policy: IntakePolicy = current) {
  if (mediaRequest.test(text) && !/\b(?:settings?|config|container|restart)\b/i.test(text)) return false
  const own = words(policy.serverWords)
  const named =
    serverWords.test(text) ||
    (own.length > 0 && new RegExp("\\b(?:" + own.join("|") + ")\\b", "i").test(text))
  return named && serverVerbs.test(text)
}

const requestHeading = "<h3>Owner's request</h3>"
export function requestBlock(r: OwnerRequest) {
  return (
    requestHeading +
    "<blockquote><p>" +
    html(r.quote.trim()) +
    "</p><p>" +
    html(r.source.trim()) +
    ", " +
    html(r.at.trim()) +
    "</p></blockquote>"
  )
}
// The owner's quoted request on an item, if it carries one.
export function quotedRequest(description: string | null | undefined): OwnerRequest | undefined {
  const at = (description ?? "").indexOf(requestHeading)
  if (at < 0) return undefined
  const m = /^<blockquote><p>([\s\S]*?)<\/p><p>([\s\S]*?), ([^<]*?)<\/p><\/blockquote>/.exec(
    (description ?? "").slice(at + requestHeading.length),
  )
  if (!m) return undefined
  const quote = planeText(m[1])
  return quote.length >= 3 ? { quote, source: planeText(m[2]), at: planeText(m[3]) } : undefined
}

export function describe(r: IntakeRequest) {
  const part = (label: string, text?: string) =>
    text?.trim() ? "<h3>" + label + "</h3>" + planeHtml(text) : ""
  return (
    (r.request ? requestBlock(r.request) : "") +
    part("Goal", r.goal) +
    part("Why now", r.why) +
    part("Done when", r.done) +
    part("Boundaries", r.boundaries ?? "No purchases, messages, RSVPs or other outward actions.") +
    (r.proactive ? "<p><em>Proactive: the assistant noticed this; the owner did not ask.</em></p>" : "") +
    (r.sourceKey ? "<p><code>source: " + html(r.sourceKey) + "</code></p>" : "")
  )
}

export type Queue = {
  ws: PlaneWorkspace
  project: Project
  web: string
}
export async function openAssistantTasks(q: Queue, signal: AbortSignal) {
  const me = (await q.ws.me(signal)).id
  const states = await q.ws.states(q.project.id, signal)
  const open = new Set(
    states.filter((s) => openStates.includes(s.name.trim().toLowerCase())).map((s) => s.id),
  )
  const all = await q.ws.list(q.project.id, signal)
  return {
    all,
    open: all.filter((i) => open.has(i.state) && i.assignees.includes(me) && !i.archived_at),
  }
}
const row = (q: Queue, i: WorkItem) => ({ key: q.ws.key(q.project, i), url: q.ws.url(q.web, q.project, i) })

export async function queueTask(q: Queue, r: IntakeRequest, signal: AbortSignal): Promise<IntakeResult> {
  const title = r.title.trim().replace(/\s+/g, " ")
  requireThat(title.length >= 4 && title.length <= 250, "bad-input", "A short imperative title")
  if ((r.goal + " " + r.done).trim().length < 40)
    return { status: "refused", reason: "The description must state the goal and when it is done" }
  const text = [title, r.goal, r.why, r.done].join(" ")
  if (hardBoundary(text))
    return {
      status: "refused",
      reason: "Work that changes a protected organisation's systems is never queued for execution",
    }
  const server = serverWork(text)
  if (server && !(r.request?.quote.trim() && r.request.source.trim() && r.request.at.trim()))
    return {
      status: "refused",
      reason: "Server work is filed only with the owner's quoted request, its source and date",
    }
  const external = r.sourceKey ? key(intakeSource, r.sourceKey) : undefined
  const { all, open } = await openAssistantTasks(q, signal)
  // A source already queued stays queued, whatever its state now.
  const same = external && all.find((i) => i.external_source === intakeSource && i.external_id === external)
  if (same) return { status: "duplicate", reason: "This source is already queued", ...row(q, same) }
  const twin = open.find((i) => norm(i.name) === norm(title))
  if (twin) return { status: "duplicate", reason: "The same title is open", ...row(q, twin) }
  if (open.length >= maxOpen) return { status: "queue_full", open: open.length }
  const me = (await q.ws.me(signal)).id
  const labels = [...new Set([...(r.labels ?? []), ...(server ? [current.serverLabel] : [])])]
  const labelIds = []
  for (const l of labels) labelIds.push(await q.ws.ensureLabel(q.project, l, signal))
  const body = {
    name: title.slice(0, 250),
    priority: r.priority ?? "medium",
    state: await q.ws.stateId(q.project.id, "Backlog", signal),
    assignees: [me],
    labels: labelIds,
    description_html: describe(r),
    ...(external ? { external_source: intakeSource, external_id: external } : {}),
  }
  let made: WorkItem
  try {
    made = await q.ws.create(q.project, body, signal)
  } catch (err) {
    // A lost acknowledgement: the source key finds the item that did land.
    if (!external) throw err
    const landed = (await q.ws.list(q.project.id, signal)).find(
      (i) => i.external_source === intakeSource && i.external_id === external,
    )
    if (!landed) throw err
    made = landed
  }
  const back = await q.ws.item(q.project.id, made.id, signal)
  requireThat(
    back.name === body.name && back.state === body.state && back.assignees.includes(me),
    "unknown",
    "The created item did not read back",
  )
  return { status: "created", id: back.id, ...row(q, back) }
}
