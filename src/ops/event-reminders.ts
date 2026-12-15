import { z } from "zod"
import type { Runtime, Context } from "../core/runtime.ts"
import type { Outcome, Run } from "../core/types.ts"
import { isVoice, revisionOf } from "../core/inbox.ts"
import { day, key, minute, requireThat, sensitive } from "../core/util.ts"
import { Wakes, rule, type Handler, type Trigger } from "./wakes.ts"

const label = z
  .string()
  .trim()
  .min(1)
  .max(180)
  .refine((s) => !sensitive(s))
const phrase = (s: string) =>
  s
    .toLowerCase()
    .trim()
    .replace(/[.!?]+$/, "")
    .replace(/\s+/g, " ")
// A conversational rule may subscribe to an installed source and deliver to
// its principal. It can never choose executable code, a URL or another recipient.
export const eventBinding = z
  .object({
    phrases: z.array(label).nonempty(),
    notice: label,
    source: z.string().regex(/^[a-z][\w.-]{0,79}$/),
    subject: label.refine((x) => x !== "*"),
    kind: label,
    filter: rule.shape.filter,
    actor: label.optional(),
    minConfidence: z.number().min(0).max(1).optional(),
    debounceMs: z
      .int()
      .min(0)
      .max(5 * minute)
      .default(1000),
    window: z
      .int()
      .min(minute)
      .max(30 * day)
      .default(7 * day),
    maxAge: z
      .int()
      .min(1000)
      .max(day)
      .default(5 * minute),
  })
  .strict()
  .refine((v) => !sensitive(JSON.stringify(v)) && Object.keys(v.filter).length > 0)
export type EventBinding = z.input<typeof eventBinding>
type Bound = z.output<typeof eventBinding>
type Watch = {
  run: string
  revision: number
  since: number
  expires: number
  body: string
  binding: string
  signal?: { id: string; revision: number; at: number; ref: string }
}

export function matchWatch(text: string) {
  const s = text
    .trim()
    .replace(/[.!?]+$/, "")
    .replace(/^please\s+/i, "")
  const simple = s.match(
    /^(?:let me know|tell me|notify me|ping me|remind me) (?:when|once|as soon as) (.+)$/i,
  )
  if (simple) return { phrase: phrase(simple[1]) }
  const suffix = s.match(/^remind me to (.+?) (?:when|once|as soon as) (.+)$/i)
  if (suffix) return { phrase: phrase(suffix[2]), body: suffix[1] }
  const prefix = s.match(/^(?:when|once|as soon as) (.+?),?\s+(?:please )?remind me to (.+)$/i)
  if (prefix) return { phrase: phrase(prefix[1]), body: prefix[2] }
}

export class EventReminders {
  map = new Map<string, Bound>()
  all = new Map<string, Bound>()
  app: Runtime
  wakes: Wakes
  constructor(app: Runtime, wakes: Wakes, definitions: EventBinding[]) {
    this.app = app
    this.wakes = wakes
    for (const item of definitions) {
      const binding = eventBinding.parse(item)
      this.all.set(key(binding), binding)
      for (const alias of binding.phrases) {
        const name = phrase(alias)
        requireThat(name && !this.map.has(name), "conflict")
        this.map.set(name, binding)
      }
    }
    this.wakes.handlers.set("owner.reminder", this.notify)
  }
  stop(r: Run) {
    if (!r.payload?.eventRule) return
    this.wakes.disable(revisionOf(r))
    this.app.store.remove("event-watch", revisionOf(r))
  }
  private eligible(b: Bound, e: Trigger, w: Watch) {
    const now = this.app.store.clock.now()
    return (
      e.source === b.source &&
      e.subject === b.subject &&
      e.kind === b.kind &&
      e.at >= w.since &&
      e.at <= now &&
      now - e.at <= b.maxAge &&
      (!b.actor || e.actor === b.actor) &&
      (b.minConfidence === undefined ||
        (typeof e.fields.confidence === "number" &&
          e.fields.confidence >= b.minConfidence &&
          e.fields.confidence <= 1)) &&
      Object.entries(b.filter).every(([k, v]) => e.fields[k] === v)
    )
  }
  notify: Handler = async (e, r, occurrence, enabled) => {
    const { app } = this,
      store = app.store
    const w = store.get<Watch>("event-watch", r.id)
    if (!w || !enabled()) return
    const run = app.inbox.get(w.run),
      binding = this.all.get(w.binding)
    if (
      !binding ||
      !run ||
      run.revision !== w.revision ||
      run.payload?.eventRule !== r.id ||
      r.destination !== run.focus
    )
      return
    if (run.state === "done" && run.proof) return run.proof
    if (run.state !== "waiting" || w.expires <= store.clock.now()) return
    if (!this.eligible(binding, e, w)) return
    w.signal = { id: e.id, revision: e.revision, at: e.at, ref: key(occurrence, e.id, e.revision) }
    store.put("event-watch", r.id, w, { due: w.expires + day })
    await app.wake(w.run)
    const after = app.inbox.get(w.run)
    return after?.state === "done" && after.revision === w.revision ? after.proof : undefined
  }
  async handle(ctx: Context): Promise<Outcome | undefined> {
    const { run, turn, runtime: app } = ctx,
      store = app.store,
      now = store.clock.now()
    const id = revisionOf(run)
    const prior = store.get<Watch>("event-watch", id)
    if (prior) {
      const b = this.all.get(prior.binding),
        e = prior.signal
      if (!b || prior.expires <= now) {
        this.wakes.disable(id)
        return {
          text: b
            ? "The reminder window closed before I could verify the event."
            : "The source for this reminder is no longer configured.",
          private: true,
          failed: true,
        }
      }
      if (e && now - e.at <= b.maxAge && store.get("event-version", key(b.source, e.id)) === e.revision)
        return { text: prior.body, evidence: [e.ref], private: true }
      const live = app.inbox.current(ctx.fence)
      if (live) {
        live.state = "waiting"
        live.due = prior.expires
        live.lease = undefined
        app.inbox.save(live)
      }
      return
    }
    if (run.payload?.eventRule)
      return { text: "The event window expired without a verified signal.", failed: true, private: true }
    const parsed = matchWatch(run.text)
    if (!parsed) return
    const binding = this.map.get(parsed.phrase)
    if (!binding)
      return {
        text: "I don’t have a verified source for that event. What time should I remind you instead?",
        failed: true,
      }
    const live = app.inbox.current(ctx.fence)
    requireThat(live && turn.actor === app.settings.profile.principalRef, "auth")
    const since = Math.max(turn.at, run.created),
      expires = since + binding.window
    const watch: Watch = {
      run: run.id,
      revision: run.revision,
      binding: key(binding),
      since,
      expires,
      body: parsed.body ?? binding.notice,
    }
    requireThat(watch.body.length <= 600 && !sensitive(watch.body))
    const zone = app.settings.profile.timeZone
    store.tx(() => {
      this.wakes.install({
        id,
        version: run.revision,
        source: binding.source,
        kind: binding.kind,
        subject: binding.subject,
        since,
        maxAge: binding.maxAge,
        actor: binding.actor,
        minConfidence: binding.minConfidence,
        filter: binding.filter,
        debounceMs: binding.debounceMs,
        expires,
        once: true,
        catchUp: "once",
        attempts: 3,
        action: "owner.reminder",
        destination: run.focus,
        zone,
      })
      store.add("event-watch", id, watch, { due: expires + day })
      live.payload = { eventRule: id, privateDelivery: isVoice(turn.source) || turn.audience === "shared" }
      live.intent = "reminder"
      live.state = "waiting"
      live.deadline = live.due = expires
      live.lease = undefined
      live.progress = "Watching for the requested event"
      live.remaining = "Confirm the event and notify once"
      app.inbox.save(live)
      app.plane.stage(live)
      app.inbox.activate(live)
    })
    const end = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).format(expires)
    await app.notice(live, "I’ll watch until " + end + " and let you know once.", "ack")
    return
  }
}
