import type { Inbox } from "../core/inbox.ts"
import { blockedBy, sameConversation } from "../core/queue.ts"
import { terminal, type Child, type Run, type Turn } from "../core/types.ts"
import { day, excerpt, key, minute, redact, sensitive } from "../core/util.ts"
import type { Occurrence } from "../ops/compatibility.ts"
import type { Execution, Reading } from "../ops/monitor.ts"

export function progressQuestion(text: string) {
  const q = text.replace(/[.!?]+$/, "").trim()
  if (
    /^(?:how(?:['’]s| is) (?:that|it|the job) (?:going|coming along)|any (?:progress|updates?)|what(?:['’]s| is) the (?:status|progress)(?: on (?:that|it))?|where are we (?:on|with) (?:that|it))$/i.test(
      q,
    )
  )
    return ""
  return /^(?:any (?:progress|updates?) on|what(?:['’]s| is) the (?:status|progress) (?:of|on)|where are we (?:on|with)|how(?:['’]s| is)) (?:(?:the|my|that) )?((?:.{1,110} )?(?:build|page|site|website|project|app|script|report)|[A-Z][\w-]*-\d+)(?: going| coming along)?$/i.exec(
    q,
  )?.[1]
}

function buildMatches(r: Run, q: string) {
  if (r.intent !== "worker" && r.intent !== "repair") return false
  const m = /^(?:(.+) )?(build|page|site|website|project|app|script|report)$/.exec(q)
  if (!m) return false
  const [, topic, kind] = m
  const text = r.text.toLowerCase()
  if (topic && (topic.length < 3 || !text.includes(topic))) return false
  if (kind === "build" || kind === "project") return true
  if (kind === "website" || kind === "site" || kind === "page") return /\b(?:website|site|page)\b/.test(text)
  return text.split(/\W+/).includes(kind)
}

// Keep diagnostics, private transcript fragments and remote markup out of
// progress, including summaries sent to an owner on a shared-room request.
export function stepText(text: string, fallback: string) {
  const s = text.trim()
  if (
    !s ||
    sensitive(s) ||
    /[{}\n\r\p{Cf}]|<[@#]|@(?:here|everyone)|https?:|```|\b(?:traceback|stdout|stderr|stack trace)\b/iu.test(
      s,
    )
  )
    return fallback
  return excerpt(redact(s).replace(/\s+/g, " "), 260)
}
const phrase = (s: string) => s && s + (/[.!?]$/.test(s) ? "" : ".")
function age(now: number, at: number) {
  const delta = Math.max(0, now - at)
  if (delta < minute) return "just now"
  if (delta < minute * 60) return Math.floor(delta / minute) + " min ago"
  if (delta < day) return Math.floor(delta / (minute * 60)) + " hr ago"
  const days = Math.floor(delta / day)
  return days + (days === 1 ? " day ago" : " days ago")
}
export function progressText(inbox: Inbox, r: Run) {
  const { store } = inbox,
    now = store.clock.now()
  const prior = blockedBy(inbox, r)
  if (prior && !terminal.has(r.state)) return "Queued here after " + prior.id.slice(0, 8) + "."
  const expired = r.state === "needs-owner" && (r.due ?? 0) <= now
  const blocker = r.lastFailure
    ? phrase(stepText(r.lastFailure, "Waiting for confirmation")) +
      ((r.failures ?? 0) > 1 ? " " + r.failures + " consecutive failures." : "")
    : r.state === "needs-owner"
      ? expired
        ? "The decision window closed. Work is still on hold."
        : "Waiting for your answer."
      : (r.lease ?? Infinity) < now
        ? "The worker lease expired. Recovery is due."
        : (r.due ?? Infinity) < now - minute
          ? "A wake was missed. Recovery is due."
          : r.worker &&
              !terminal.has(r.state) &&
              r.state !== "delivering" &&
              now - r.updated >= inbox.settings.work.tripwireMinutes * minute
            ? "No new checkpoint in " + Math.floor((now - r.updated) / minute) + " minutes."
            : ""
  const title = stepText(r.progress, r.state === "failed" ? "The result couldn’t be verified" : "Working")
  const remaining = expired || terminal.has(r.state) ? "" : stepText(r.remaining, "")
  const pending = store.get<{ since: number; revision: number }>("plane-retry", r.id)
  const sync =
    pending?.revision === r.revision && now - pending.since >= minute ? "The Plane update is pending." : ""
  return [
    phrase(title),
    blocker,
    remaining &&
      (r.state === "needs-owner"
        ? phrase(remaining)
        : phrase("Next, " + remaining.slice(0, 1).toLowerCase() + remaining.slice(1))),
    sync,
    "Last change " + age(now, r.updated) + ".",
  ]
    .filter(Boolean)
    .join(" ")
}

type Choice = { work?: Run; reason?: string }
function replied(inbox: Inbox, run: Run, t: Turn) {
  const q = t.reply!
  if (q.venue !== t.venue || q.thread !== t.thread) return
  const ref = key(t.actor, t.source, q.venue, q.thread, q.message)
  const sent = inbox.store.get<{ run: string; revision: number; kind: string; edition?: string }>(
    "sent-detail",
    ref,
  )
  const original = inbox.store.get<{ request: string; event: string; revision: number }>("message", ref)
  if (!!sent === !!original || sent?.edition === "attention") return
  const prior = inbox.get(sent?.run ?? original!.request)
  if (
    !prior ||
    prior.id === run.id ||
    !sameConversation(inbox, run, prior, t) ||
    (sent && prior.revision !== sent.revision) ||
    (original && prior.current !== original.event) ||
    (q.revision !== undefined && q.revision !== (sent?.revision ?? original?.revision))
  )
    return
  return prior
}

function exact(inbox: Inbox, r: Run, q: string) {
  const child = r.worker && inbox.store.get<Pick<Child, "id">>("child", r.worker)
  return (
    r.id === q ||
    r.id.slice(0, 8) === q ||
    r.plane?.key.toLowerCase() === q ||
    r.worker === q ||
    (child && child.id.toLowerCase() === q)
  )
}

export function chooseWork(
  inbox: Inbox,
  run: Run,
  query?: string,
  purpose: "progress" | "stop" | "answer" = "progress",
): Choice {
  const t = inbox.source(run)
  if (!t) return {}
  const q = query?.trim().toLowerCase()
  const here = (r: Run) => sameConversation(inbox, run, r, t)
  const matches = (r: Run) =>
    r.intent !== "turn" &&
    !!q &&
    q.length >= 3 &&
    (r.text.toLowerCase().includes(q) || (purpose === "progress" && buildMatches(r, q)))
  if (t.reply) {
    const work = replied(inbox, run, t)
    if (work && (!q || exact(inbox, work, q) || matches(work))) return { work }
    return { reason: "That reply doesn’t identify current work here. Use the handle from /agents or /queue." }
  }
  const focus = inbox.focus(run.focus)
  const focused = (id?: string) => {
    const prior = id && id !== run.id ? inbox.get(id) : undefined
    return prior && here(prior) ? prior : undefined
  }
  const current = focused(focus?.active)
  if (!q) {
    if (current && !terminal.has(current.state)) return { work: current }
    const last = focused(focus?.last)
    if (purpose !== "answer" && last && !terminal.has(last.state) && !last.dependency) return { work: last }
    return current ? { work: current } : {}
  }
  const cross = t.audience === "owner" && purpose === "progress"
  const rows = inbox.store
    .rows<Run>("run", { newest: true, group: cross ? undefined : run.focus })
    .map((x) => x.data)
    .filter(
      (r) => r.id !== run.id && r.origin.principal === t.actor && (here(r) || (cross && r.intent !== "turn")),
    )
  const byId = rows.filter((r) => exact(inbox, r, q))
  const related = byId.length ? byId : rows.filter((r) => here(r) && matches(r))
  const active = related.filter((r) => !terminal.has(r.state))
  let picks = !byId.length && active.length ? active : related
  if (
    purpose === "progress" &&
    !byId.length &&
    /^(build|page|site|website|project|app|script|report)$/.test(q)
  ) {
    const builds = picks.filter((r) => buildMatches(r, q))
    const started = builds.filter((r) => !r.dependency)
    picks = started.length ? started : builds
    if (current && picks.some((r) => r.id === current.id)) return { work: current }
  }
  if (picks.length === 1) return { work: picks[0] }
  if (picks.length > 1)
    return {
      reason:
        "Which request did you mean? Use one of these handles — " +
        picks
          .slice(0, 5)
          .map((r) => r.id.slice(0, 8))
          .join(", ") +
        ".",
    }
  return {}
}

function observationProgress(inbox: Inbox, id: string, now: number) {
  const read = inbox.store.get<Reading>("probe", id)
  if (!read || read.id !== id) return
  if (!read.checked || read.checked > now) return id + "\nNo current independent check."
  const verified =
    read.state === "healthy" &&
    read.proof &&
    read.lastSuccess !== undefined &&
    read.lastSuccess <= read.checked &&
    read.expires !== undefined &&
    read.expires >= now
  const detail = verified
    ? "Verified at the destination."
    : read.state === "healthy" || (read.expires !== undefined && read.expires < now)
      ? "The check has expired."
      : phrase(stepText(read.reason, "No verified result").replace(/^./, (c) => c.toUpperCase()))
  const last =
    !verified && read.lastSuccess && read.lastSuccess <= read.checked
      ? " Last verified result " + age(now, read.lastSuccess) + "."
      : ""
  return id + "\n" + detail + " Checked " + age(now, read.checked) + "." + last
}

export function scheduledProgress(inbox: Inbox, query: string) {
  const { store } = inbox,
    now = store.clock.now()
  const q = query
    .trim()
    .toLowerCase()
    .replace(/^(?:job|cron)\s+/, "")
  if (!/^[\w.-]{1,128}$/.test(q)) return
  const jobs = store.rows<Occurrence>("job-command", { newest: true })
  const byKey = (id: string) => id === q || id.slice(0, 8) === q
  const history = store.rows<Execution>("occurrence", { newest: true })
  if (jobs.filter((j) => byKey(j.id)).length + history.filter((j) => byKey(j.id)).length > 1)
    return "That handle matches multiple occurrences. Use the full ID."
  const job = jobs.find((row) => byKey(row.id)) ?? jobs.find((row) => row.data.role === q)
  if (job) {
    const { data: j } = job
    const step =
      j.state === "done" && !j.proof
        ? "Missing the destination receipt"
        : j.state === "pending" && j.generation > 0
          ? "Awaiting a retry"
          : j.state === "running" && (job.due ?? Infinity) < now
            ? "Past its deadline"
            : j.progress
    return (
      j.role +
      " · " +
      j.date +
      " · " +
      job.id.slice(0, 8) +
      "\n" +
      phrase(stepText(step, "No verified progress")) +
      " Last change " +
      age(now, job.updated) +
      "."
    )
  }
  const occurrence = history.find((row) => byKey(row.id)) ?? history.find((row) => row.data.job === q)
  if (!occurrence) return observationProgress(inbox, q, now)
  const { data: r } = occurrence
  const state =
    r.state === "running" && r.until < now
      ? "Past its deadline"
      : r.state === "unverified"
        ? "Finished, awaiting a destination check"
        : r.state === "credential"
          ? "Blocked on access"
          : r.state
  return (
    stepText(r.job, "Scheduled job") +
    " · " +
    occurrence.id.slice(0, 8) +
    "\n" +
    phrase(stepText(state, "Unverified")) +
    " Last change " +
    age(now, occurrence.updated) +
    "."
  )
}
