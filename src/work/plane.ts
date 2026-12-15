import { stepText } from "./progress.ts"
import { activeCommitment, discardTaskIndex } from "./commitment-state.ts"
import { bounded, excerpt, key, minute, Mutex, redact, safeURL } from "../core/util.ts"
import { Inbox } from "../core/inbox.ts"
import { terminal, type Board, type Projection, type Run } from "../core/types.ts"

export function acceptance(run: Run) {
  if (run.intent === "repair" && run.payload?.section)
    return [
      "Verify a fresh section in the delivered edition",
      "Verify the private Markdown and memory archives",
    ]
  if (run.intent === "errand")
    return ["Verify the original submission using the remote receipt", "Never replay an uncertain send"]
  if (run.intent === "reminder" && (run.payload?.replyCheck || run.payload?.replyChange))
    return [
      "Check the original private exchange at the requested time",
      "Close quietly on verified matching activity or confirm one private reminder",
    ]
  if (run.intent === "reminder" && run.payload?.libraryWatch)
    return [
      "Recheck the same request, edition and season",
      "Require independent library presence",
      "Verify one private delivery without another submission",
    ]
  if (run.intent === "reminder" && run.payload?.outingWatch)
    return [
      "Check current listings against all calendars in the requested window",
      "Verify one private match receipt or close the window with evidence",
      "Never add an event or make a booking from a watch",
    ]
  if (
    run.intent === "reminder" &&
    (run.payload?.departure as { listTarget?: string } | undefined)?.listTarget
  )
    return [
      "Recheck the original calendar event and private list",
      "Report current outstanding items privately and verify delivery",
    ]
  if (run.intent === "reminder" && run.payload?.eventRule)
    return ["Confirm the scoped event after the request", "Verify one private reminder and retire its wake"]
  if (run.intent === "reminder")
    return ["Wake at the requested local time", "Confirm delivery at the requested destination"]
  if (run.intent === "obligation") return ["Verify explicit resolution from the source or owner"]
  if (/\b(?:site|website|page)\b/i.test(run.text))
    return [
      "Read the final page back at its link",
      "Inspect the rendered phone and desktop layouts",
      "Check each action and link",
    ]
  return [
    "Reproduce the request",
    "Verify the actual change and its tests",
    "Return the usable result to the origin",
  ]
}

type Delay = { since: number; revision: number; state: Run["state"]; attempt: number; next: number }

export class PlaneSync {
  private checked = new Map<string, { at: number; version: string }>()
  inbox: Inbox
  board: Board
  locks = new Mutex()
  constructor(inbox: Inbox, board: Board) {
    this.inbox = inbox
    this.board = board
  }
  stage(run: Run) {
    if (run.intent === "turn") {
      // A message edit can replace a durable task with a simple question.
      // Close the superseded projection without copying the private new turn.
      if (run.revision <= 1 || !terminal.has(run.state)) return
      const old = this.inbox.store.get<Projection>("plane-sync", run.id)
      if ((!old && !run.plane) || (old && old.revision >= run.revision)) return
      const payload = {
        request: run.id,
        revision: run.revision,
        excerpt: old?.excerpt ?? "Earlier request",
        source: old?.source ?? run.origin.surface + "/" + run.origin.venue + "/" + run.origin.message,
        when: old?.when ?? run.created,
        acceptance: old?.acceptance ?? ["Retire the prior continuation"],
        state: "cancelled" as const,
        progress: "Superseded by an owner edit",
        remaining: "",
        assignee: "assistant" as const,
      }
      this.inbox.store.put(
        "plane-sync",
        run.id,
        { ...payload, version: key(payload) },
        { status: "pending", group: run.id, due: this.inbox.store.clock.now() },
      )
      return
    }
    // Waiting for the next observation of an active child is internal.
    // Only meaningful changes and owner-facing waits belong on the board.
    const building = run.intent === "worker" && run.state === "waiting" && !!run.worker && !run.lastFailure
    const bottomLine =
      run.intent === "worker" && run.state === "done" && run.proof && run.outcome?.url && !run.outcome.failed
        ? stepText(run.outcome.text, "")
        : ""
    const payload = {
      request: run.id,
      revision: run.revision,
      excerpt:
        run.intent === "errand"
          ? ["calendar", "calendar-move", "calendar-remove"].includes(String(run.payload?.errand))
            ? "Verify a private calendar receipt"
            : run.payload?.errand === "library"
              ? "Verify a private library receipt"
              : run.payload?.errand === "print"
                ? "Confirm physical print progress"
                : "Verify a private message receipt"
          : run.payload?.replyCheck || run.payload?.replyChange
            ? "Check for a private reply"
            : excerpt(redact(run.text), 1200),
      source: run.origin.surface + "/" + run.origin.venue + "/" + run.origin.message,
      when: run.created,
      deadline: run.deadline,
      acceptance: acceptance(run),
      state: building ? ("running" as const) : run.state,
      progress: bottomLine ? "Delivered — " + bottomLine : run.progress,
      remaining: run.remaining,
      result: run.outcome?.url,
      receipt: run.proof,
      wait: building ? undefined : run.due,
      assignee: run.intent === "obligation" ? ("principal" as const) : ("assistant" as const),
      parent: run.parent,
    }
    const version = key(payload)
    if (this.inbox.store.get<Projection>("plane-sync", run.id)?.version !== version)
      this.inbox.store.put(
        "plane-sync",
        run.id,
        { ...payload, version },
        { status: "pending", group: run.id, due: this.inbox.store.clock.now() },
      )
  }
  async flush(id: string, background = false) {
    return this.locks.with(id, async () => {
      const store = this.inbox.store,
        p = store.get<Projection>("plane-sync", id)
      if (!p) return false
      const current = () => {
        const run = this.inbox.get(id)
        return (
          run?.revision === p.revision &&
          (run.intent !== "obligation" || run.state !== "waiting" || !!activeCommitment(store, run)) &&
          store.get<Projection>("plane-sync", id)?.version === p.version
        )
      }
      if (!current()) return false
      const last = this.checked.get(id),
        now = store.clock.now()
      const delay = store.get<Delay>("plane-retry", id)
      const same = delay?.revision === p.revision && delay.state === p.state
      if (background && same && delay.next > now) {
        store.put("plane-sync", id, p, { status: "pending", group: id, due: delay.next })
        return false
      }
      if (
        background &&
        !delay &&
        last?.version === p.version &&
        last.at <= now &&
        now - last.at < 5 * minute &&
        this.inbox.get(id)?.plane
      )
        return true
      let verified = false
      try {
        const lookup = () => bounded(4000, (s) => this.board.lookup(id, s))
        let issue = await lookup()
        if (
          !current() ||
          issue === "unknown" ||
          (typeof issue !== "string" && (issue.request !== id || issue.revision > p.revision))
        )
          return false
        if (issue === "absent" || issue.version !== p.version) {
          const previous = issue === "absent" ? undefined : issue
          await bounded(5000, (s) => this.board.upsert(p, previous, s, current))
          if (p.assignee === "principal") discardTaskIndex(store)
          issue = await lookup()
        }
        if (
          typeof issue === "string" ||
          issue.version !== p.version ||
          issue.request !== id ||
          issue.revision !== p.revision ||
          !safeURL(issue.url, true) ||
          !current()
        )
          return false
        const run = this.inbox.get(id)!
        run.plane = { id: issue.id, key: issue.key, url: issue.url }
        store.tx(() => {
          this.inbox.save(run)
          store.put("plane-sync", id, p, { status: "verified" })
          store.remove("plane-retry", id)
        })
        if (terminal.has(run.state)) this.checked.delete(id)
        else if (run.intent === "worker" || run.intent === "repair")
          this.checked.set(id, { at: store.clock.now(), version: p.version })
        verified = true
        return true
      } catch {
        return false
      } finally {
        // A missing readback is just as uncertain as a thrown request.
        if (!verified && current()) {
          const attempt = same ? Math.min(10, delay.attempt + 1) : 1
          const next = store.clock.now() + Math.min(5 * minute, 15_000 * 2 ** (attempt - 1))
          const since = delay?.revision === p.revision ? delay.since : now
          this.checked.delete(id)
          store.tx(() => {
            store.put("plane-retry", id, {
              since,
              next,
              attempt,
              revision: p.revision,
              state: p.state,
            } satisfies Delay)
            store.put("plane-sync", id, p, { status: "pending", group: id, due: next })
          })
        }
      }
    })
  }
}
