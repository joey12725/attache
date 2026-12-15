import type { Inbox } from "./inbox.ts"
import { terminal, type Focus, type Run, type Turn } from "./types.ts"
import { excerpt, requireThat, sensitive } from "./util.ts"

export const queuedRequest = (text: string) => /^\/queue\s+(\S[\s\S]*)$/i.exec(text)?.[1]

export function sameConversation(inbox: Inbox, run: Run, candidate: Run, source: Turn) {
  const earlier = inbox.source(candidate)
  return (
    candidate.focus === run.focus &&
    candidate.session === run.session &&
    candidate.origin.principal === source.actor &&
    !!earlier &&
    earlier.device === source.device &&
    earlier.room === source.room
  )
}

const occupies = (run: Run) =>
  !terminal.has(run.state) &&
  run.intent !== "obligation" &&
  !(run.intent === "reminder" && run.state === "waiting")

// Dependencies stay attached to a queued entry until its first claim. If a
// middle entry is cancelled, walk straight through it to the unfinished work.
export function blockedBy(inbox: Inbox, run: Run) {
  const seen = new Set([run.id])
  let id = run.dependency
  while (id) {
    const prior = inbox.get(id)
    requireThat(
      prior && !seen.has(id) && prior.focus === run.focus && prior.session === run.session,
      "conflict",
    )
    if (occupies(prior)) return prior
    seen.add(id)
    id = prior.dependency
  }
}

// The request keeps its own source and answer. A queue is an ordering
// constraint, never authority to act on behalf of an earlier request.
export function enqueue(inbox: Inbox, run: Run, focus: Focus, t: Turn, anchor?: string) {
  const eligible = (r: Run) => r.id !== run.id && sameConversation(inbox, run, r, t)
  const prior = anchor ? inbox.get(anchor) : undefined
  if (anchor && (!prior || !eligible(prior))) return false
  const active = focus.active && inbox.get(focus.active)
  const rows = inbox.store
    .rows<Run>("run", { group: run.focus, newest: true })
    .map((row) => row.data)
    .filter((r) => occupies(r) && eligible(r))
  // A quick question arriving alongside a worker must not steal its queue.
  const selected =
    prior ??
    (active && eligible(active) && occupies(active)
      ? active
      : (rows.find((r) => r.intent === "worker" || r.dependency) ??
        rows.find((r) => r.state === "running" || r.state === "delivering")))
  if (!selected) return true
  const root = selected.queueRoot ?? selected.id
  const tail = rows.find((r) => r.queueRoot === root) ?? selected
  if (!occupies(tail)) return true
  run.queueRoot = root
  run.dependency = tail.id
  run.progress = "Queued behind " + tail.id.slice(0, 8)
  run.remaining = "Start when the preceding request ends"
  return true
}

export function promote(inbox: Inbox, run: Run) {
  if (!run.dependency) return
  const focus = inbox.focus(run.focus)
  const active = focus?.active ? inbox.get(focus.active) : undefined
  if (
    focus?.session === run.session &&
    (!active ||
      active.id === run.dependency ||
      active.id === run.queueRoot ||
      active.queueRoot === run.queueRoot ||
      terminal.has(active.state))
  ) {
    if (!focus.last || focus.last === run.dependency || focus.last === focus.active) focus.last = run.id
    focus.active = run.id
    inbox.store.put("focus", run.focus, focus)
  }
  run.dependency = undefined
  run.progress = "Starting the queued request"
  run.remaining = "Check the result"
  run.updated = inbox.store.clock.now()
}

export function describeQueue(inbox: Inbox, run: Run, t: Turn) {
  const pending = inbox.store
    .rows<Run>("run", { group: run.focus, status: "backlog" })
    .map((row) => row.data)
    .filter((r) => r.dependency && sameConversation(inbox, run, r, t))
  if (!pending.length) return "Nothing queued here."
  const lines = pending.slice(0, 12).map((entry) => {
    const title = entry.text
      .replace(/[\p{Cc}\p{Cf}]/gu, " ")
      .replace(/\s+/g, " ")
      .trim()
    const safe = !sensitive(title) && !/https?:|<[@#]|@everyone|@here/i.test(title)
    const prior = blockedBy(inbox, entry)
    return (
      entry.id.slice(0, 8) +
      " · " +
      (safe ? excerpt(title, 120) : "Private request") +
      (prior ? " · after " + prior.id.slice(0, 8) : " · ready")
    )
  })
  if (pending.length > lines.length) lines.push("And " + (pending.length - lines.length) + " more.")
  return ["Queued here", ...lines].join("\n")
}
