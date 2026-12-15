import { progressQuestion } from "../work/progress.ts"
import { blockedBy, enqueue, promote, queuedRequest } from "./queue.ts"
import { advanceRequest, validAdvance } from "./event-time.ts"
import { revisedWindow } from "../work/time-options.ts"
import { pendingAppointment } from "../work/appointment.ts"
import { calendarRemoval, calendarCorrection, type MoveContext } from "../work/plan-time.ts"
import { uploads } from "./uploads.ts"
import { replyRequest, replyTime } from "./reply-time.ts"
import { parseWake } from "./time-request.ts"
import {
  amendmentText,
  correction,
  detailAmendment,
  localSubject,
  replaceDetail,
  standalone,
} from "./steering.ts"
import { modelControl } from "../providers/attribution.ts"
import { day, key, keyCommand, redact, requireThat, token, sensitive, hour, minute } from "./util.ts"
import {
  turnSchema,
  terminal,
  type Turn,
  type Input,
  type Run,
  type Accepted,
  type Focus,
  type Busy,
  type Origin,
} from "./types.ts"
import type { Settings } from "./settings.ts"
import type { Store } from "./store.ts"

export function focusKey(t: Pick<Turn, "source" | "venue" | "thread" | "actor" | "audience">) {
  return key(t.actor, t.source, t.venue, t.thread ?? "", t.audience)
}
export function destination(o: Origin) {
  return key(o.installation, o.principal, o.surface, o.venue, o.thread, o.audience)
}
export function revisionOf(r: Pick<Run, "id" | "revision">) {
  return key(r.id, r.revision)
}
export const isVoice = (source: string) => ["discord-voice", "glasses", "clock", "speaker"].includes(source)
export function isWorker(text: string) {
  return /^(?:\/bg\b|(?:please\s+)?(?:can you |could you |would you )?(?:have |ask )?t3\b|(?:please\s+)?(?:can you |could you |would you )?(?:make|create|build|design|fix|develop|implement|code|write|put together)\b.{0,80}\b(?:page|app|website|site|demo|bug|code|report|video|tool|prototype|script|project)\b)/i.test(
    text,
  )
}
export function corrected(prior: string, text: string) {
  return amendmentText(prior, text, isWorker)
}
export type SourceRecord = { turn: Turn; request: string; revision: number; received: number }
export class Inbox {
  store: Store
  settings: Settings
  constructor(store: Store, settings: Settings) {
    this.store = store
    this.settings = settings
    const identity = key(settings.installation, settings.profile.principalRef, settings.mode)
    store.add("installation", "principal", identity)
    requireThat(
      store.get("installation", "principal") === identity,
      "auth",
      "Use a separate volume per principal and mode",
    )
  }
  get(id: string) {
    return this.store.get<Run>("run", id)
  }
  current(fence: Busy) {
    const run = this.get(fence.request)
    return run &&
      run.revision === fence.revision &&
      run.generation === fence.generation &&
      !terminal.has(run.state)
      ? run
      : undefined
  }
  save(run: Run) {
    const save = () =>
      this.store.put("run", run.id, run, { status: run.state, group: run.focus, due: run.due ?? run.lease })
    if (!terminal.has(run.state) || run.payload?.retired) {
      save()
      return
    }
    this.store.tx(() => {
      save()
      // Persist the cleanup deadline with the terminal transition. A crash
      // during the last notification or task sync must not lose the sweep.
      const immediate = isVoice(run.origin.surface) && this.source(run)?.consent !== true
      this.store.add(
        "retire",
        revisionOf(run),
        { request: run.id, revision: run.revision, immediate },
        {
          due: this.store.clock.now() + (immediate ? 0 : run.payload?.privateReading ? 5 * minute : 14 * day),
        },
      )
    })
  }
  focus(id: string) {
    return this.store.get<Focus>("focus", id)
  }
  activate(run: Run) {
    const f = this.focus(run.focus)
    // An asynchronous handoff can finish after another question or a reset.
    if (f?.session === run.session && (f.last === run.id || f.active === run.id))
      this.store.put("focus", run.focus, { ...f, active: run.id })
  }
  origin(t: Turn): Origin {
    return {
      principal: t.actor,
      installation: this.settings.installation,
      surface: t.source,
      venue: t.venue,
      thread: t.thread,
      message: t.message,
      audience: t.audience,
    }
  }
  record(input: Input): Accepted {
    const parsed = turnSchema.safeParse(input)
    requireThat(parsed.success, "bad-input", "Invalid envelope")
    const t = parsed.data,
      s = this.settings,
      store = this.store,
      now = store.clock.now()
    requireThat(
      t.actor === s.profile.principalRef &&
        t.direct &&
        s.surfaces.includes(t.source) &&
        !["event", "scheduled", "peer", "wave"].includes(t.source),
      "auth",
    )
    requireThat(t.at <= now + 300_000 && (t.text.trim() || t.media.length), "bad-input")
    requireThat(
      ![
        t.event,
        t.message,
        t.actor,
        t.venue,
        t.thread,
        t.room,
        t.device,
        t.steering,
        t.queueAfter,
        t.selection,
        t.reply?.venue,
        t.reply?.thread,
        t.reply?.message,
        ...t.media.flatMap((m) => [m.ref, m.name, m.type, m.message]),
      ].some((item) => item && sensitive(item)),
      "auth",
    )
    requireThat(!keyCommand(t.text), "auth")
    t.text = redact(t.text).trim()
    const queued = queuedRequest(t.text)
    requireThat(!queued || !t.steering, "conflict")
    const event = key(s.installation, t.source, t.event, t.revision),
      fk = focusKey(t)
    const ref = (message: string, venue = t.venue, thread = t.thread) =>
      key(t.actor, t.source, venue, thread, message)
    return store.tx(() => {
      const duplicate = store.get<SourceRecord>("inbox", event)
      if (duplicate)
        return { event, request: duplicate.request, revision: duplicate.revision, duplicate: true }
      const message = ref(t.message),
        last = store.get<{ revision: number; request: string; event: string }>("message", message)
      if (last && last.revision >= t.revision) {
        return {
          event: last.event,
          request: last.request,
          revision: this.get(last.request)!.revision,
          duplicate: true,
          stale: last.revision > t.revision,
        }
      }
      const f = this.focus(fk) ?? { session: token(), latestAt: 0 }
      const replyKey = t.reply && ref(t.reply.message, t.reply.venue, t.reply.thread)
      const reply =
        replyKey && store.get<{ request: string; event: string; revision: number }>("message", replyKey)
      const sent =
        replyKey &&
        store.get<{ run: string; revision: number; kind: string; edition?: string }>("sent-detail", replyKey)
      const replyTo = reply ? reply.request : sent ? sent.run : undefined
      const directed = last?.request ?? t.steering ?? replyTo
      const prior = directed ?? (!t.reply ? f.last : undefined)
      const appointment = prior ? this.get(prior) : undefined
      const context = appointment?.payload?.moveContext as MoveContext | undefined
      const moving =
        !queued &&
        !!(appointment?.payload?.editableAppointment || context) &&
        !!(last || calendarCorrection(t.text, context?.question))
      const response =
        !queued &&
        !last &&
        !moving &&
        appointment?.session === f.session &&
        appointment.focus === fk &&
        (appointment.payload?.appointmentQuestion || appointment.payload?.appointmentWorking) &&
        (!sent || sent.kind === "answer")
          ? pendingAppointment(appointment, this.source(appointment), t, now, s.profile.timeZone)
          : undefined
      const refinement =
        !queued &&
        !last &&
        !moving &&
        !response &&
        !t.steering &&
        !t.queueAfter &&
        appointment?.session === f.session &&
        appointment.focus === fk &&
        (!sent || (sent.kind === "answer" && sent.edition !== "attention"))
          ? revisedWindow(appointment, this.source(appointment), t, now, s.profile.timeZone)
          : undefined
      const isCorrection =
        !queued && !refinement && !calendarRemoval(t.text) && (moving || !!response || correction(t.text))
      const old =
        moving || response
          ? appointment
          : directed
            ? this.get(directed)
            : t.reply
              ? undefined
              : isCorrection
                ? localSubject(
                    t.text,
                    f.active ? this.get(f.active) : undefined,
                    f.last ? this.get(f.last) : undefined,
                    now,
                    () =>
                      store
                        .rows<Run>("run", { group: fk, newest: true, limit: 48 })
                        .map((x) => x.data)
                        .filter((r) => r.session === f.session),
                  )
                : f.last
                  ? this.get(f.last)
                  : undefined
      const detached =
        !refinement && !last && !t.steering && !t.queueAfter && !calendarRemoval(t.text)
          ? standalone(t.text, old)
          : undefined
      const outdated =
        !!t.reply &&
        !last &&
        !t.steering &&
        (!old ||
          old.focus !== fk ||
          old.session !== f.session ||
          old.payload?.retired ||
          (!!reply &&
            ((t.reply.revision !== undefined && t.reply.revision !== reply.revision) ||
              reply.event !== old.current)) ||
          (!!sent &&
            (sent.revision !== old.revision ||
              (t.reply.revision !== undefined && t.reply.revision !== sent.revision))))
      const card = sent && sent.edition === "attention"
      let invalidTime = false
      let eventAnchor: { tripEvent: string; checkTarget?: string } | undefined
      const condition = old?.payload?.replyCheck as { subject: string; observed: number } | undefined
      let reschedule: number | undefined
      const changingWake = old && (condition || old.payload?.clockAlarm || store.get("wake", revisionOf(old)))
      const editedReply = !!(last && condition && replyRequest(t.text))
      if (
        old &&
        ((isCorrection && !last) || editedReply) &&
        !detached &&
        (changingWake || (detailAmendment(t.text) && old.intent === "reminder"))
      ) {
        try {
          const replacement = last
            ? t.text
            : changingWake
              ? corrected(old.text, t.text)
              : replaceDetail(old.text, t.text)
          const check = old.payload?.departure as { event: string; listTarget?: string } | undefined
          if (condition) {
            const next = replyTime(replacement ?? "", t.at, s.profile.timeZone)
            const from = this.source(old)
            invalidTime =
              next.subject !== condition.subject ||
              next.at <= now ||
              next.at >= condition.observed + 14 * day ||
              old.state !== "waiting" ||
              !from ||
              from.device !== t.device ||
              from.room !== t.room ||
              from.actor !== t.actor ||
              !t.direct ||
              from.audience !== t.audience ||
              (isVoice(t.source) && !t.consent) ||
              !!t.attachmentCount ||
              !!t.media.length
            if (!invalidTime) reschedule = next.at
          } else if (check) {
            const prior = advanceRequest(old.text),
              next = replacement && advanceRequest(replacement),
              from = this.source(old)
            invalidTime =
              !prior ||
              !next ||
              !validAdvance(next.minutes) ||
              next.subject !== prior.subject ||
              next.note !== prior.note ||
              next.list !== prior.list ||
              old.state !== "waiting" ||
              !from ||
              from.device !== t.device ||
              from.room !== t.room ||
              from.actor !== t.actor ||
              !t.direct ||
              t.audience !== from.audience ||
              (isVoice(t.source) && !t.consent) ||
              !!t.attachmentCount ||
              !!t.media.length
            if (!invalidTime) eventAnchor = { tripEvent: check.event, checkTarget: check.listTarget }
          } else {
            const next = replacement ? parseWake(replacement, t.at, s.profile.timeZone) : undefined
            invalidTime = !next || next.at <= now
          }
        } catch {
          invalidTime = true
        }
      }
      const clarify =
        !card &&
        (!last || editedReply) &&
        !t.steering &&
        !t.queueAfter &&
        !detached &&
        (isCorrection || editedReply) &&
        (invalidTime ||
          outdated ||
          (!response &&
            !moving &&
            detailAmendment(t.text) &&
            (!old || replaceDetail(old.text, t.text) === undefined || old.state === "cancelled")))
      if (t.steering || t.queueAfter) {
        const target = this.get((t.steering ?? t.queueAfter)!)
        requireThat(
          t.source === "t3" &&
            !(t.steering && t.queueAfter) &&
            target?.focus === fk &&
            target.session === f.session &&
            target.origin.audience === t.audience &&
            (!t.steering || (!terminal.has(target.state) && target.state !== "delivering")),
          "conflict",
        )
      }
      const recovery =
        !!old?.payload?.needsMedia &&
        t.media.length > 0 &&
        !t.text &&
        (!!replyTo || now - old.updated < 10 * minute)
      const addition =
        !!replyTo && old?.intent === "worker" && !terminal.has(old.state) && !!t.media.length && !t.text
      const edit =
        !clarify &&
        !outdated &&
        !detached &&
        old &&
        old.focus === fk &&
        old.origin.audience === t.audience &&
        old.state !== "cancelled" &&
        (last ||
          t.steering ||
          (!t.queueAfter &&
            ((isCorrection && (!sent || sent.kind !== "decision")) || recovery || addition) &&
            (replyTo || now - old.updated < 6 * hour)))
      const stale = !!edit && !!old && t.at < (store.get<SourceRecord>("inbox", old.current)?.turn.at ?? 0)
      const id = edit ? old!.id : key("run", event)
      const revision = edit ? old!.revision + (stale ? 0 : 1) : 1
      const record: SourceRecord = {
        turn: stale ? { ...t, text: "", media: [] } : queued ? { ...t, text: queued } : t,
        request: id,
        revision,
        received: now,
      }
      store.add("inbox", event, record, { group: fk, status: stale ? "superseded" : "received" })
      store.put("message", message, { revision: t.revision, request: id, event })
      if (stale) return { event, request: id, revision, duplicate: false, stale: true }
      const text =
        edit && (moving || response)
          ? t.text
          : edit && !last
            ? t.text
              ? corrected(old!.text, t.text)
              : old!.text.replace(/^\[Attachment unavailable\]\s*/, "")
            : (queued ?? detached ?? t.text)
      const command =
        modelControl(text) ||
        /^\/(?:progress|agents|status|queue|stop|reset|thread|vc)\b/i.test(text) ||
        progressQuestion(text) !== undefined
      const batch = uploads(t, edit && !last ? old : undefined, recovery, now, !!addition)
      const intent =
        !clarify && !card && !batch.upload && (isWorker(text) || (edit && old!.intent === "worker"))
          ? "worker"
          : "turn"
      const run: Run = {
        id,
        revision,
        generation: 0,
        attempt: 0,
        state: "backlog",
        focus: fk,
        session: edit ? old!.session : f.session,
        source: edit ? old!.source : event,
        current: event,
        origin: edit ? old!.origin : this.origin(t),
        text,
        ...batch,
        created: edit ? old!.created : now,
        updated: now,
        progress: edit ? "Correction saved" : "Request saved",
        remaining: "Start work",
        intent,
        plane: edit ? old!.plane : undefined,
        due: now,
      }
      if (refinement && !edit && !outdated) run.payload = { openingRefinement: refinement }
      if (clarify) run.payload = { clarifyAmendment: true, invalidTime }
      if (edit && reschedule) run.payload = { replyChange: { ...condition, due: reschedule } }
      if (edit && moving) run.payload = { calendarEdit: last ? "edit" : "move" }
      if (edit && eventAnchor && !clarify) run.payload = eventAnchor
      if (edit && response) run.payload = { appointmentResponse: response }
      if (edit) {
        store.put("superseded", revisionOf(old!), old!, { group: id, status: "superseded" })
        if (old!.worker)
          store.add(
            "worker-control",
            old!.worker,
            { id: old!.worker, op: "cancel" },
            { status: "pending", group: id },
          )
        if (old!.payload?.outingWatch) store.remove("outing-wait", revisionOf(old!))
        if (old!.payload?.eventRule) store.remove("rule", revisionOf(old!))
        for (const bucket of ["grant", "prepared", "decision", "wake"]) {
          for (const row of store.rows(bucket, { group: revisionOf(old!) })) store.remove(bucket, row.id)
        }
      }
      if (edit && old?.dependency) {
        run.dependency = old.dependency
        run.queueRoot = old.queueRoot
        run.progress = "Queued correction saved"
        run.remaining = old.remaining
      } else if (edit && old?.queueRoot) run.queueRoot = old.queueRoot
      const nested = queued && /^\/(?!bg\b)/i.test(queued)
      const invalid =
        nested ||
        (!edit &&
          (queued || t.queueAfter) &&
          ((t.reply && (outdated || !replyTo)) || !enqueue(this, run, f, t, t.queueAfter ?? replyTo)))
      if (invalid) {
        run.intent = "turn"
        run.payload = { invalidQueue: nested ? "nested" : "reply" }
      }
      this.save(run)
      if (
        run.session === f.session &&
        !command &&
        !clarify &&
        !invalid &&
        !run.dependency &&
        t.at >= f.latestAt
      ) {
        f.latestAt = t.at
        f.last = id
        if (
          intent === "worker" ||
          (edit && (!f.active || f.active === id || terminal.has(this.get(f.active)?.state ?? "")))
        )
          f.active = id
      }
      store.put("focus", fk, f)
      store.metric(id, "received", { surface: t.source, revision })
      return { event, request: id, revision, duplicate: false }
    })
  }
  source(run: Run) {
    return this.store.get<SourceRecord>("inbox", run.current)?.turn
  }
  claim(run: Run, ms: number) {
    return this.store.tx(() => {
      const live = this.get(run.id),
        now = this.store.clock.now()
      if (
        !live ||
        live.revision !== run.revision ||
        terminal.has(live.state) ||
        live.state === "delivering" ||
        live.state === "needs-owner" ||
        (live.lease ?? 0) > now ||
        (live.due ?? 0) > now
      )
        return
      if (blockedBy(this, live)) return
      promote(this, live)
      live.state = "running"
      live.lease = now + ms
      live.due = undefined
      live.generation++
      live.attempt++
      this.save(live)
      return { request: run.id, revision: run.revision, generation: live.generation }
    })
  }
}
