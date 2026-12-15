import type { Settings } from "./settings.ts"
import type { Store } from "./store.ts"
import { Inbox, isVoice, revisionOf } from "./inbox.ts"
import { blockedBy, describeQueue } from "./queue.ts"
import { chooseWork, progressQuestion, progressText, scheduledProgress, stepText } from "../work/progress.ts"
import { Retention } from "./retention.ts"
import { directAnswer } from "./fast.ts"
import { bounded, day, failure, key, minute, parallel, requireThat, token } from "./util.ts"
import {
  terminal,
  type Accepted,
  type Board,
  type Busy,
  type Input,
  type Message,
  type Outcome,
  type Run,
  type Runner,
  type Transport,
  type Turn,
} from "./types.ts"
import { readRetry, expiredAnswer } from "./expired.ts"
import { interrupted } from "../work/interrupted.ts"
import { Authority, type Effect } from "../work/authority.ts"
import { PlaneSync } from "../work/plane.ts"
import { Workers, questionKey, decisionEdition, type Consultation } from "../work/workers.ts"
import { Outbox, type Letter } from "../delivery/outbox.ts"
import { homeTurn, type HomePort, type LearnedVolume } from "../surfaces/home.ts"

export type Context = {
  run: Run
  turn: Turn
  fence: Busy
  signal: AbortSignal
  runtime: Runtime
  files?: { summary: string; refs: string[] }
}
export type Handler = (ctx: Context) => Promise<Outcome | undefined>
export type Ports = {
  board: Board
  runner: Runner
  transport: Transport
  home: HomePort
  answer?: Handler
  before?: Handler
  literal?: Handler
  after?: (run: Run, turn: Turn) => void
  learnedVolume?: LearnedVolume
  consult?: (question: string, run: Run, signal: AbortSignal) => Promise<Consultation>
  onDrain?: () => Promise<void>
  admit?: () => void
  onCancel?: (r: Run) => void
  onEvent?: (event: Accepted) => void
  currentOutcome?: (r: Run) => boolean
  refreshUnsent?: (run: Run, attempt: number) => Outcome | undefined
  callAvailable?: (r: Run) => boolean
  noticeCurrent?: (m: Message) => boolean
}
const errors: Record<string, string> = {
  auth: "Access wasn’t confirmed for that action.",
  conflict: "The target or scope changed before I could finish.",
  "missing-capability": "That connection isn’t configured here.",
  unavailable: "I couldn’t reach the service to verify this.",
  "bad-input": "I couldn’t match that to a valid request.",
  partial: "I couldn’t verify every part of that.",
  cancelled: "Stopped.",
  quota: "That model has no capacity right now.",
  "model-changed":
    "I couldn’t verify the current Codex release. I held this request. You can check /models in our private chat.",
  expired: "The required confirmation expired.",
}
export class Runtime {
  store: Store
  settings: Settings
  ports: Ports
  inbox: Inbox
  authority: Authority
  plane: PlaneSync
  workers: Workers
  outbox: Outbox
  retention: Retention
  receivers = new Map<string, Set<(r: Run) => void>>()
  active = new Map<string, { controller: AbortController; revision: number; pending: Promise<void> }>()
  open = true
  foreground = 0
  constructor(store: Store, settings: Settings, ports: Ports) {
    requireThat(
      !store.get("recovery", "hold"),
      "conflict",
      "Reconcile the restored volume before admitting work",
    )
    this.store = store
    this.settings = settings
    this.ports = ports
    this.inbox = new Inbox(store, settings)
    this.retention = new Retention(this.inbox)
    this.authority = new Authority(this.inbox)
    this.plane = new PlaneSync(this.inbox, ports.board)
    this.workers = new Workers(this.inbox, ports.runner, ports.consult)
    this.outbox = new Outbox(store, ports.transport)
  }
  accept(input: Input) {
    this.ports.admit?.()
    requireThat(this.open, "unavailable", "Draining")
    const event = this.store.tx(() => {
      const event = this.inbox.record(input)
      if (!event.duplicate && !event.stale) {
        const run = this.inbox.get(event.request)!
        this.plane.stage(run)
        if (run.dependency && run.origin.surface === "discord") this.queueReceipt(run)
      }
      return event
    })
    const prior = this.active.get(event.request)
    if (prior && prior.revision < event.revision) prior.controller.abort()
    if (!event.duplicate && !event.stale) this.ports.onEvent?.(event)
    return event
  }
  private queueReceipt(run: Run) {
    return this.outbox.stage({
      ref: run.id,
      revision: run.revision,
      origin: run.origin,
      kind: "ack",
      edition: "queued",
      text: "Queued " + run.id.slice(0, 8) + " here after " + run.dependency!.slice(0, 8) + ".",
    })
  }
  async receive(input: Input) {
    const event = this.accept(input)
    let direct: Run | undefined
    const receivers = this.receivers.get(event.request) ?? new Set<(r: Run) => void>()
    const receive = (r: Run) => {
      if (event.revision === r.revision) direct = r
    }
    receivers.add(receive)
    this.receivers.set(event.request, receivers)
    try {
      if (!event.stale) await this.process(event.request)
      const stored = this.inbox.get(event.request)!
      return stored.payload?.retired && direct?.revision === stored.revision ? direct : stored
    } finally {
      receivers.delete(receive)
      if (!receivers.size) this.receivers.delete(event.request)
    }
  }
  target(run: Run, query?: string) {
    return chooseWork(this.inbox, run, query).work
  }
  progress(run: Run) {
    return progressText(this.inbox, run)
  }
  stop(id: string) {
    const run = this.inbox.get(id)
    if (!run || terminal.has(run.state)) return "That work already ended."
    this.active.get(id)?.controller.abort()
    this.store.tx(() => {
      run.state = "cancelled"
      run.updated = this.store.clock.now()
      run.lease = run.due = undefined
      run.progress = "Stopped"
      run.remaining = ""
      this.inbox.save(run)
      this.plane.stage(run)
      this.workers.queueSettlement(run)
      for (const b of ["wake", "grant", "decision", "prepared"])
        for (const r of this.store.rows(b, { group: revisionOf(run) })) this.store.remove(b, r.id)
      for (const row of this.store.rows<Run>("run"))
        if (row.data.parent === id && !terminal.has(row.data.state)) this.stop(row.id)
    })
    this.ports.onCancel?.(run)
    this.retention.finish(run)
    const effects = this.store.rows<Effect>("effect", { group: id })
    if (effects.some((x) => ["ambiguous", "submitted"].includes(x.status)))
      return "Stopped new work. An earlier submission still needs confirmation."
    if (effects.some((x) => x.status === "verified"))
      return "Stopped. The confirmed change already went through."
    return "Stopped."
  }
  async answerWorker(ctx: Context): Promise<Outcome | undefined> {
    const { turn, run, signal } = ctx,
      reply = turn.reply
    const source =
      reply &&
      this.store.get<{ run: string; revision: number; kind: string; edition?: string }>(
        "sent-detail",
        key(turn.actor, turn.source, reply.venue, reply.thread, reply.message),
      )
    const named = run.text.match(/^\/answer\s+(\S+)\s+(.+)$/is)
    if (
      source?.kind !== "decision" &&
      !named &&
      !/^(?:go with|use|choose|pick) (?:the )?(?:first|second|third|[abc])(?: one| option)?[.!]?$/i.test(
        run.text,
      )
    )
      return
    const direct = source?.kind === "decision"
    const target = direct
      ? this.inbox.get(source.run)
      : chooseWork(this.inbox, run, named?.[1], "answer").work
    if (
      !target ||
      target.state !== "needs-owner" ||
      !target.worker ||
      target.decision ||
      target.origin.principal !== turn.actor ||
      (target.due ?? 0) <= this.store.clock.now() ||
      turn.audience !== "owner" ||
      (!direct && target.focus !== run.focus) ||
      (direct && (target.revision !== source.revision || source.edition !== decisionEdition(target)))
    ) {
      if (direct || named)
        return { text: "That question is no longer open in this conversation.", failed: true }
      return
    }
    const answer = (named?.[2] ?? run.text).trim()
    if (!answer || answer.startsWith(">") || answer.length > 1200)
      return { text: "I need a short answer to the open question.", failed: true }
    const worker = target.worker,
      child = await bounded(4000, (s) => this.ports.runner.read(worker, s), signal)
    const stillOpen = () => {
      const live = this.inbox.get(target.id)
      return (
        this.inbox.current(ctx.fence) &&
        live?.revision === target.revision &&
        live.state === "needs-owner" &&
        live.remaining === target.remaining &&
        decisionEdition(live) === decisionEdition(target)
      )
    }
    requireThat(
      stillOpen() && typeof child !== "string" && child.owner === target.id && child.key === worker,
      "cancelled",
    )
    const changed = () => {
      requireThat(stillOpen(), "cancelled")
      target.state = "waiting"
      target.due = this.store.clock.now()
      target.updated = target.due
      target.progress = "The worker’s question changed"
      target.remaining = "Check the current request"
      this.store.tx(() => {
        this.inbox.save(target)
        this.plane.stage(target)
      })
      return {
        text: "That question changed. I didn’t apply your answer to the new one.",
        failed: true,
        private: true,
      }
    }
    if (child.state === "question") {
      if (target.payload?.questionKey !== questionKey(child)) return changed()
      const proof = key(target.id, target.revision, decisionEdition(target))
      const decision = this.store.get<{ answer: string; state: string }>("worker-answer", proof)
      requireThat(!decision || decision.answer === key(answer), "conflict")
      if (!decision) {
        this.store.add("worker-answer", proof, {
          answer: key(answer),
          state: "submitted",
          at: this.store.clock.now(),
        })
        await bounded(
          6000,
          (s) => this.ports.runner.control(worker, "answer", s, answer, child.instance),
          signal,
        ).catch(() => {})
      }
      const result = await bounded(4000, (s) => this.ports.runner.read(worker, s), signal)
      requireThat(
        typeof result !== "string" && result.owner === target.id && result.key === worker,
        "unknown",
      )
      if (result.state === "question" && questionKey(result) !== questionKey(child)) return changed()
      requireThat(["running", "complete"].includes(result.state), "unknown")
      this.store.put("worker-answer", proof, {
        answer: key(answer),
        state: "verified",
        at: this.store.clock.now(),
      })
    }
    requireThat(stillOpen() && ["question", "running", "complete"].includes(child.state), "cancelled")
    target.state = "waiting"
    target.due = this.store.clock.now()
    target.updated = target.due
    target.progress = "The worker has moved past that question"
    target.remaining = "Review the next result"
    this.store.tx(() => {
      this.inbox.save(target)
      this.plane.stage(target)
    })
    return { text: "The work’s moving again.", evidence: [worker] }
  }
  command(run: Run): Outcome | undefined {
    const c = run.text.match(/^\/(agents|progress|status|stop|reset|queue|bg)\b\s*(.*)$/is)
    const topic = progressQuestion(run.text)
    const op = c?.[1].toLowerCase() ?? (topic === undefined ? undefined : "progress")
    if (!op) return
    if (op === "progress" || op === "stop") {
      const q = c?.[2] ?? topic
      const { work, reason } = chooseWork(this.inbox, run, q, op)
      if (reason) return { text: reason, private: true, failed: true }
      if (op === "stop") return { text: work ? this.stop(work.id) : "I don’t see an active request here." }
      if (work) {
        const label = [work.plane?.key, work.id.slice(0, 8)].filter(Boolean).join(" · ")
        return { text: label + "\n" + this.progress(work), private: true }
      }
      const scheduled = run.origin.audience === "owner" && q ? scheduledProgress(this.inbox, q) : undefined
      return {
        text: scheduled ?? "I don’t see matching work in this conversation.",
        private: true,
      }
    }
    if (op === "agents") {
      const active = this.store
        .rows<Run>("run", { group: run.focus })
        .filter((x) => x.data.session === run.session && x.data.worker && !terminal.has(x.status))
      return {
        text:
          active
            .slice(0, 12)
            .map(({ id, data }) => id.slice(0, 8) + " — " + stepText(data.progress, "In progress"))
            .join("\n") || "No active workers.",
        private: true,
      }
    }
    if (op === "status")
      return {
        text:
          this.settings.profile.name +
          " · " +
          this.settings.mode +
          " · " +
          this.settings.profile.timeZone +
          " · " +
          (this.inbox.focus(run.focus)?.model ?? "automatic routing"),
      }
    if (op === "reset") {
      if (this.inbox.focus(run.focus)?.session !== run.session)
        return { text: "That reset belongs to an earlier conversation. This one is unchanged.", failed: true }
      this.store.put("focus", run.focus, { session: token(), latestAt: this.store.clock.now() })
      return { text: "Fresh conversation. Your ongoing work is still running." }
    }
    if (op === "queue" && !c?.[2]) {
      return { text: describeQueue(this.inbox, run, this.inbox.source(run)!), private: true }
    }
  }
  process(id: string): Promise<void> {
    const run = this.inbox.get(id)
    if (!run || run.intent === "obligation" || terminal.has(run.state)) return Promise.resolve()
    const active = this.active.get(id)
    if (active?.revision === run.revision) return active.pending
    const controller = new AbortController()
    const entry = { controller, revision: run.revision, pending: Promise.resolve() }
    this.active.set(id, entry)
    entry.pending = this.execute(run, controller.signal).finally(() => {
      if (this.active.get(id) === entry) this.active.delete(id)
    })
    return entry.pending
  }
  async execute(run: Run, signal: AbortSignal) {
    if (run.state === "delivering") {
      await this.publish(run)
      return
    }
    const turn = this.inbox.source(run)
    if (!turn) return
    const fence = this.inbox.claim(run, 2 * minute)
    if (!fence) {
      if (run.dependency && run.state === "backlog" && run.origin.surface === "discord")
        await this.outbox.flush(this.queueReceipt(run), (message) => this.eligible(message))
      return
    }
    const current = () => this.inbox.current(fence)
    const live = current()!
    const now = () => this.store.clock.now()
    const quick = run.intent === "turn"
    if (quick) this.foreground++
    try {
      if (live.intent === "worker" || live.intent === "repair") {
        await this.plane.flush(live.id, true)
        if (!current()) return
        const step = await this.workers.step(fence, signal)
        const r = current()
        if (!r) return
        r.failures = undefined
        r.lastFailure = undefined
        if (step.kind === "wait") {
          r.state = "waiting"
          r.lease = undefined
          r.due = step.next
          if (r.progress !== step.progress) r.updated = now()
          r.progress = step.progress
          r.remaining = step.remaining
          this.store.tx(() => {
            this.inbox.save(r)
            this.plane.stage(r)
          })
          if (isVoice(turn.source) || /^\/bg\b/i.test(turn.text))
            await this.notice(
              r,
              "I’m working on it. I’ll send the result " +
                (isVoice(turn.source) ? "privately" : "here") +
                ". " +
                r.id.slice(0, 8),
              "ack",
            )
          return
        }
        if (step.kind === "question") {
          r.state = "needs-owner"
          r.lease = undefined
          r.due = Math.min(r.deadline ?? Infinity, now() + this.settings.work.needsOwnerDays * day)
          r.remaining = step.text
          r.payload = { ...r.payload, questionKey: step.questionKey }
          r.updated = now()
          this.inbox.save(r)
          this.plane.stage(r)
          await this.notice(r, step.text, "decision")
          return
        }
        const result =
          step.kind === "failed"
            ? { text: step.text, failed: true }
            : { text: step.text, url: step.url, evidence: [step.proof] }
        await this.finish(fence, result)
        return
      }
      const ctx = { run: live, turn, signal, fence, runtime: this }
      if (live.payload?.invalidQueue) {
        await this.finish(fence, {
          failed: true,
          text:
            live.payload.invalidQueue === "nested"
              ? "Queue the request itself. Controls like /stop take effect when you send them."
              : "I couldn’t match that reply to current work here. I left the queue alone.",
        })
        return
      }
      const task = live.text
      let outcome: Outcome | undefined = live.payload?.clarifyAmendment
        ? {
            text: live.payload.invalidTime
              ? "I couldn’t use that time. I left the existing schedule alone."
              : "Which request should I change? Reply to that message with the correction.",
            failed: true,
          }
        : await this.ports.literal?.(ctx)
      if (current()?.state !== "running") return
      const fast = outcome ? undefined : directAnswer(task, now(), this.settings.profile.timeZone)
      outcome ??= fast ? { text: fast } : (this.command(live) ?? (await this.answerWorker(ctx)))
      if (!outcome)
        outcome = await homeTurn(
          { ...live, text: task },
          turn,
          fence,
          this.ports.home,
          this.authority,
          signal,
          this.ports.learnedVolume,
        )
      if (!outcome && current()) outcome = await this.ports.before?.(ctx)
      if (!outcome && current()?.state === "running") {
        const answer = this.ports.answer
        if (answer)
          outcome = await bounded(
            this.settings.work.tripwireMinutes * minute,
            (s) => answer({ ...ctx, signal: s }),
            signal,
          )
      }
      if (!current() || current()?.state !== "running") return
      await this.finish(
        fence,
        outcome ?? { text: "I don’t have a verified answer from the connected sources.", failed: true },
      )
    } catch (e) {
      const r = current()
      if (!r || r.state === "delivering") return
      const code = failure(e)
      this.store.metric(run.id, "error", { code })
      const worker = r.intent === "worker" || r.intent === "repair"
      if (worker && code === "unavailable") r.failures = (r.failures ?? 0) + 1
      if (code === "unavailable" && r.intent !== "turn" && (worker ? (r.failures ?? 0) : r.attempt) < 3) {
        r.state = "waiting"
        r.lease = undefined
        r.due = now() + minute * (r.failures ?? 1)
        r.lastFailure = worker ? "Worker connection lost" : "Connection lost"
        r.remaining = "Reconcile the last checkpoint"
        this.inbox.save(r)
        this.plane.stage(r)
        return
      }
      const progress = interrupted(
        r,
        this.store.rows<Effect>("effect", { group: r.id }).map((row) => row.data),
      )
      await this.finish(
        fence,
        progress ?? {
          text:
            worker && code === "unavailable"
              ? "I couldn’t verify the worker after three consecutive checks. I kept the last checkpoint and didn’t launch a replacement."
              : (errors[code] ?? "I couldn’t verify the outcome. I’ve held off on repeating it."),
          failed: true,
        },
      )
    } finally {
      if (quick) this.foreground--
    }
  }
  async notice(run: Run, text: string, kind: "ack" | "decision" | "notice") {
    const origin = run.origin.audience === "owner" || kind === "ack" ? run.origin : this.privateOrigin(run)
    const group = this.outbox.stage({
      ref: run.id,
      revision: run.revision,
      origin,
      text,
      kind,
      edition: kind === "decision" ? decisionEdition(run, text) : undefined,
    })
    return this.outbox.flush(group, (m) => this.eligible(m))
  }
  privateOrigin(run: Run) {
    return {
      ...run.origin,
      venue: this.settings.privateVenue,
      surface: "discord" as const,
      audience: "owner" as const,
      thread: undefined,
    }
  }
  eligible(m: Message) {
    const r = this.inbox.get(m.ref)
    if (
      m.kind === "ack" &&
      m.edition === "queued" &&
      (!r || r.state !== "backlog" || !r.dependency || !blockedBy(this.inbox, r))
    )
      return false
    if (
      m.kind === "ack" &&
      (r?.intent === "reminder" || r?.payload?.departure || r?.payload?.outingWatch) &&
      r.state !== "waiting"
    )
      return false
    if (m.kind === "notice" && this.ports.noticeCurrent?.(m) === false) return false
    if (m.edition?.startsWith("printer.")) {
      const f = this.store.get<{ expires: number; request: string; revision: number }>(
        "print-form",
        m.edition.slice(8),
      )
      if (
        r?.state !== "waiting" ||
        !f ||
        f.request !== m.ref ||
        f.revision !== m.revision ||
        f.expires <= this.store.clock.now()
      )
        return false
    }
    return (
      !!r &&
      r.revision === m.revision &&
      r.state !== "cancelled" &&
      (r.intent !== "obligation" || r.state === "waiting") &&
      m.origin.principal === this.settings.profile.principalRef &&
      (m.kind !== "answer" || (r.state === "delivering" && this.ports.currentOutcome?.(r) !== false)) &&
      (m.kind !== "decision" ||
        (r.state === "needs-owner" && (!m.edition || m.edition === decisionEdition(r))))
    )
  }
  async finish(fence: Busy, outcome: Outcome) {
    const run = this.inbox.current(fence)
    if (!run) return
    const voice = isVoice(run.origin.surface)
    const privateDelivery =
      run.payload?.privateDelivery === true ||
      (outcome.private && run.origin.audience === "shared") ||
      (voice && run.intent === "worker") ||
      (voice &&
        (outcome.text.split(/\s+/).length > 40 || !!outcome.url || this.ports.callAvailable?.(run) === false))
    const origin = privateDelivery ? this.privateOrigin(run) : run.origin
    const text = [
      outcome.text,
      outcome.url,
      run.plane && run.intent !== "turn" && !outcome.failed && !isVoice(origin.surface)
        ? "[" + run.plane.key + "](" + run.plane.url + ")"
        : undefined,
    ]
      .filter(Boolean)
      .join("\n")
    this.store.tx(() => {
      const group = this.outbox.stage({
        ref: run.id,
        origin,
        revision: run.revision,
        text,
        media: outcome.media,
        edition: run.payload?.replyRetry
          ? "reply-" + String(run.payload.replyRetry)
          : run.payload?.libraryRetries
            ? "library-" + String(run.payload.libraryRetries)
            : run.payload?.listingRetry
              ? "outing-" + String(run.payload.listingRetry)
              : run.payload?.tripRetry
                ? "trip-" + String(run.payload.tripRetry)
                : run.payload?.readRetry
                  ? "read-" + String(run.payload.readRetry)
                  : undefined,
      })
      run.outcome = outcome
      run.state = "delivering"
      run.lease = undefined
      run.due = this.store.clock.now()
      run.payload = { ...run.payload, group }
      run.remaining = "Verify delivery"
      run.updated = this.store.clock.now()
      this.inbox.save(run)
    })
    await this.publish(run)
    if (
      privateDelivery &&
      run.intent === "turn" &&
      this.inbox.get(run.id)?.state === "done" &&
      (!voice || this.ports.callAvailable?.(run) !== false)
    )
      await this.notice(run, "I sent the details privately.", "ack")
  }
  async publish(run: Run): Promise<void> {
    const group = String(run.payload?.group)
    const state = await this.outbox.flush(group, (m) => this.eligible(m))
    const r = this.inbox.get(run.id)
    if (!r || r.state !== "delivering" || r.revision !== run.revision) return
    if (state === "failed" && isVoice(r.origin.surface) && !r.payload?.speechFallback) {
      const unverified = this.outbox.letters(group).find((l) => l.reason === "Speech unverified")
      if (unverified) {
        this.store.tx(() => {
          const replacement = this.outbox.stage({
            ref: r.id,
            revision: r.revision,
            origin: this.privateOrigin(r),
            text: unverified.message.text,
            edition: "voice-fallback",
            media: unverified.message.media,
          })
          r.payload = { ...r.payload, group: replacement, speechFallback: true }
          this.store.metric(r.id, "voice-fallback")
          this.inbox.save(r)
        })
        return this.publish(r)
      }
    }
    if (state === "stale" && this.ports.refreshUnsent) {
      const letters = this.outbox.letters(group)
      if (letters.length && letters.every((l) => l.state === "stale" || l.state === "ready")) {
        // Refresh only a read with no delivered or ambiguous parts. Preserve
        // the authenticated destination, including an existing private handoff.
        const attempt = Number(r.payload?.refreshAttempt ?? 0) + 1
        const fresh = this.ports.refreshUnsent(r, attempt)
        if (fresh) {
          const origin = letters[0].message.origin
          requireThat(attempt <= 3 && (!fresh.private || origin.audience === "owner"), "auth")
          this.store.tx(() => {
            const group = this.outbox.stage({
              ref: r.id,
              revision: r.revision,
              origin,
              text: fresh.text,
              edition: "refresh-" + attempt,
            })
            r.payload = { ...r.payload, group, refreshAttempt: attempt }
            r.outcome = fresh
            this.inbox.save(r)
          })
          return this.publish(r)
        }
      }
    }
    // An alert can wake hours after the request. Only a definitively unsent
    // result can be replaced after a change to its listing or calendar.
    if (
      state === "stale" &&
      r.payload?.listing &&
      r.payload.outingAlert &&
      this.outbox.letters(group).every((l) => l.state === "stale" || l.state === "ready") &&
      (r.payload.outingWatch || Number(r.payload.listingRetry ?? 0) < 2)
    ) {
      const attempt = Number(r.payload.listingRetry ?? 0) + 1
      r.payload = { ...r.payload, listingRetry: attempt, listing: undefined, group: undefined }
      r.outcome = undefined
      r.state = "waiting"
      r.due = this.store.clock.now() + (attempt > 2 ? minute : 0)
      r.lastFailure = undefined
      r.remaining = "Check listings and calendars again"
      this.inbox.save(r)
      return
    }
    const retry = state === "stale" ? readRetry(r) : undefined
    if (retry && this.outbox.letters(group).every((l) => l.state === "stale" || l.state === "ready")) {
      r.payload = {
        ...r.payload,
        ...retry,
        group: undefined,
        forecastReceipt: undefined,
        forecastPattern: undefined,
      }
      r.outcome = undefined
      r.state = "waiting"
      r.due = this.store.clock.now()
      r.lastFailure = undefined
      r.remaining = "Recheck the source before delivery"
      this.inbox.save(r)
      return
    }
    const expired = state === "stale" ? expiredAnswer(r) : undefined
    if (expired) {
      const { payload, outcome } = expired
      this.store.tx(() => {
        const origin =
          payload.privateDelivery ||
          r.origin.audience === "shared" ||
          (outcome.failed && isVoice(r.origin.surface))
            ? this.privateOrigin(r)
            : r.origin
        const group = this.outbox.stage({
          ref: r.id,
          revision: r.revision,
          origin,
          text: outcome.text,
          edition: "expired",
        })
        r.payload = { ...payload, group }
        if (r.outcome?.offer)
          this.store.remove(
            r.outcome.offer.startsWith("shared-") ? "shared-read" : "radar-claim",
            r.outcome.offer,
          )
        r.outcome = outcome
        this.inbox.save(r)
      })
      return this.publish(r)
    }
    if (state !== "delivered" && state !== "failed" && state !== "stale") {
      const now = this.store.clock.now()
      r.due = now + (now - r.updated > 10 * minute ? 5 * minute : 15_000)
      r.lastFailure = "Delivery still unconfirmed"
      const notify =
        now - r.updated >= minute && this.outbox.letters(group).some((x) => x.state === "unknown")
      this.store.tx(() => {
        this.inbox.save(r)
        if (notify) this.plane.stage(r)
      })
      if (notify) await this.deliveryProblem(r, group)
      return
    }
    const turn = this.inbox.source(r)!
    this.store.tx(() => {
      r.due = r.lease = undefined
      r.updated = this.store.clock.now()
      r.state = state !== "delivered" || r.outcome?.failed ? "failed" : "done"
      if (r.intent === "reminder" && r.state === "done") this.store.remove("wake", revisionOf(r))
      if (state === "delivered") {
        r.proof = key(
          this.outbox.letters(group).map((x) => x.receipt),
          r.outcome?.evidence,
        )
      }
      r.progress =
        r.state === "done"
          ? "Delivered"
          : state !== "delivered"
            ? "Delivery could not be verified"
            : r.outcome!.text
      r.remaining = ""
      r.lastFailure = undefined
      this.inbox.save(r)
      this.plane.stage(r)
      this.workers.queueSettlement(r)
      this.store.metric(r.id, "terminal", { state: r.state, revision: r.revision })
      if (this.ports.after)
        this.store.add(
          "after-delivery",
          revisionOf(r),
          { id: r.id, revision: r.revision, source: turn.event },
          { status: "pending", due: this.store.clock.now() },
        )
    })
    if (state === "failed") await this.deliveryProblem(r, group)
    this.completeProjection(r)
    if (r.intent !== "turn") await this.plane.flush(r.id)
    if (r.worker) await this.workers.settle(r.worker)
    for (const deliver of this.receivers.get(r.id) ?? []) deliver(r)
    this.retention.finish(r)
  }
  private async deliveryProblem(r: Run, group: string) {
    const letters = this.outbox.letters(group)
    const issue = letters.find((l) => ["unknown", "failed"].includes(l.state))
    if (!issue || issue.reason === "Playback interrupted" || r.origin.surface === "t3") return
    const part =
      letters.length > 1
        ? "part " + (issue.message.part + 1) + " of " + letters.length
        : issue.message.media.length
          ? "the attachment"
          : "my reply"
    const text =
      "I couldn’t verify " +
      part +
      " for request " +
      r.id.slice(0, 8) +
      ". " +
      (issue.state === "unknown"
        ? "I’m checking the receipt before attempting another send."
        : "Check the destination before retrying.")
    const notice = this.store.tx(() => {
      const index = key("delivery-notice", group)
      if (this.store.get("delivery-notice", index)) return
      const notice = this.outbox.stage({
        ref: r.id,
        origin: this.privateOrigin(r),
        revision: r.revision,
        text,
        kind: "notice",
        edition: "delivery",
      })
      this.store.add("delivery-notice", index, notice)
      return notice
    })
    if (notice) await this.outbox.flush(notice, (m) => this.eligible(m))
  }
  completeProjection(r: Run) {
    const ref = revisionOf(r),
      after = this.ports.after
    if (!after || !this.store.get("after-delivery", ref)) return
    const turn = this.inbox.source(r)
    try {
      requireThat(turn, "partial")
      this.store.tx(() => {
        after(r, turn)
        this.store.remove("after-delivery", ref)
      })
    } catch {
      this.store.put(
        "after-delivery",
        ref,
        { id: r.id, revision: r.revision },
        { status: "pending", due: this.store.clock.now() + minute },
      )
      this.store.metric(r.id, "projection-pending")
    }
  }
  wake(id: string) {
    const r = this.inbox.get(id)
    if (r?.state === "waiting") {
      r.due = this.store.clock.now()
      this.inbox.save(r)
    }
    return this.process(id)
  }
  async tick(boot = false, lane: "all" | "interactive" | "workers" | "deadlines" = "all") {
    const now = this.store.clock.now()
    if (lane === "all" || lane === "interactive") this.retention.sweep()
    if (lane === "all" || lane === "interactive")
      for (const row of this.store.rows<{ id: string; revision: number }>("after-delivery", {
        status: "pending",
        due: now,
      })) {
        const current = this.inbox.get(row.data.id)
        if (current && current.revision === row.data.revision) this.completeProjection(current)
        else this.store.remove("after-delivery", row.id)
      }
    const due: Run[] = []
    for (const status of ["backlog", "running", "waiting", "delivering", "needs-owner"]) {
      for (const { data: r } of this.store.rows<Run>("run", { status })) {
        if (
          this.active.has(r.id) ||
          r.intent === "obligation" ||
          (r.intent === "repair" && r.payload?.section)
        )
          continue
        const worker = r.state !== "delivering" && (r.intent === "worker" || r.intent === "repair")
        const activity = worker
          ? "workers"
          : r.intent === "reminder" || r.state === "delivering"
            ? "deadlines"
            : "interactive"
        if (lane !== "all" && lane !== activity) continue
        if (r.state === "needs-owner") {
          if ((r.due ?? Infinity) <= now) {
            r.due = undefined
            r.remaining = "Decision lapsed"
            this.inbox.save(r)
            if (r.decision) this.store.remove("decision", r.decision)
          }
          continue
        }
        if (boot) {
          if (r.state === "running") r.lease = undefined
          if (r.intent === "worker" || r.state === "delivering") r.due = now
          this.inbox.save(r)
        }
        if ((r.lease ?? r.due ?? 0) <= now && !blockedBy(this.inbox, r)) due.push(r)
      }
    }
    const process = (r: Run) => this.process(r.id)
    await Promise.all([
      parallel(
        due.filter((r) => r.intent === "turn"),
        8,
        process,
      ),
      parallel(
        due.filter((r) => r.intent !== "turn"),
        this.settings.routing.maxParallelWorkers,
        process,
      ),
    ])
    if (lane === "workers" || lane === "all")
      await parallel(
        this.store.rows("plane-sync", { status: "pending", due: boot ? Number.MAX_SAFE_INTEGER : now }),
        4,
        (r) => this.plane.flush(r.id, !boot),
      )
    if (lane === "workers" || lane === "all")
      await parallel(this.store.rows("worker-control", { status: "pending" }), 4, (r) =>
        this.workers.settle(r.id),
      )
    if (lane === "all" || lane === "deadlines")
      for (const status of ["ready", "unknown", "sending"]) {
        for (const row of this.store.rows<Letter>("outbox", { status })) {
          if (
            this.inbox.get(row.data.message.ref)?.intent !== "obligation" &&
            ["notice", "decision", "ack"].includes(row.data.message.kind)
          )
            await this.outbox.flush(row.group, (m) => this.eligible(m))
        }
      }
  }
  async drain(ms = 10_000) {
    this.open = false
    try {
      await bounded(ms, () => Promise.allSettled([...this.active.values()].map((x) => x.pending)))
    } catch {
      const remaining = [...this.active.values()]
      for (const entry of remaining) entry.controller.abort()
      await bounded(1500, () => Promise.allSettled(remaining.map((e) => e.pending))).catch(() => {})
    }
    await this.ports.onDrain?.()
  }
}
