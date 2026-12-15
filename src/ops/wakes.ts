import { createHmac } from "node:crypto"
import { z } from "zod"
import { day, hour, key, matches, minute, requireThat, sensitive } from "../core/util.ts"
import { timerControl } from "./timer-control.ts"
import { timing } from "../core/spoken-time.ts"
import { parseWake, type Wake } from "../core/time-request.ts"
export { parseWake, alarmInstant, type Wake } from "../core/time-request.ts"
import { zone } from "../core/settings.ts"
import type { Store } from "../core/store.ts"
import { revisionOf } from "../core/inbox.ts"
import type { Context } from "../core/runtime.ts"
import type { Outcome } from "../core/types.ts"

export const trigger = z
  .object({
    id: z.string().min(1).max(180),
    source: z.string().min(1).max(80),
    subject: z.string().min(1).max(180),
    revision: z.int().positive(),
    at: z.int().nonnegative(),
    kind: z.string().min(1).max(100),
    actor: z.string().optional(),
    fields: z.record(z.string(), z.union([z.string().max(800), z.number(), z.boolean()])).default({}),
  })
  .strict()
export type Trigger = z.output<typeof trigger>
export const rule = z
  .object({
    id: z.string(),
    version: z.int().positive(),
    source: z.string(),
    kind: z.string(),
    subject: z.string(),
    filter: z.record(z.string(), z.union([z.string(), z.boolean(), z.number()])),
    action: z.string(),
    destination: z.string(),
    since: z.int().nonnegative().optional(),
    maxAge: z.int().positive().optional(),
    actor: z.string().optional(),
    minConfidence: z.number().min(0).max(1).optional(),
    debounceMs: z.int().min(0),
    expires: z.int().positive(),
    once: z.boolean(),
    catchUp: z.enum(["none", "once", "all"]),
    attempts: z.int().min(1).max(10),
    zone,
    enabled: z.boolean().default(true),
  })
  .strict()
export type Rule = z.output<typeof rule>
type Pending = {
  id: string
  event: Trigger
  rule: Rule
  tries: number
  due: number
  generation: number
  lease?: number
  proof?: string
}
export type Handler = (
  event: Trigger,
  rule: Rule,
  occurrence: string,
  eligible: () => boolean,
) => Promise<string | undefined>
export class Wakes {
  store: Store
  handlers: Map<string, Handler>
  constructor(store: Store, handlers: Record<string, Handler> = {}) {
    this.store = store
    this.handlers = new Map(Object.entries(handlers))
  }
  install(input: z.input<typeof rule>) {
    const r = rule.parse(input)
    requireThat(this.handlers.has(r.action) && r.expires > this.store.clock.now(), "missing-capability")
    const prior = this.store.get<Rule>("rule", r.id)
    if (
      prior &&
      !prior.enabled &&
      prior.version === r.version &&
      key({ ...r, enabled: false }) === key(prior)
    )
      return
    if (prior) requireThat(prior.version < r.version || key(prior) === key(r), "conflict")
    this.store.put("rule", r.id, r, {
      group: r.source,
      status: r.enabled ? "active" : "disabled",
      due: r.expires,
    })
  }
  disable(id: string) {
    const r = this.store.get<Rule>("rule", id)
    if (r) this.store.put("rule", id, { ...r, enabled: false }, { group: r.source, status: "disabled" })
  }
  webhook(source: string, raw: Buffer, signature: string, at: number, secret: string) {
    requireThat(
      Number.isSafeInteger(at) && Math.abs(at - this.store.clock.now()) <= 5 * minute && !!secret,
      "auth",
    )
    const expected = createHmac("sha256", secret)
      .update(String(at) + ".")
      .update(raw)
      .digest("hex")
    requireThat(matches(signature, expected), "auth")
    const e = trigger.parse(JSON.parse(raw.toString()))
    requireThat(e.source === source, "auth")
    return this.ingest(e)
  }
  ingest(input: z.input<typeof trigger>) {
    const e = trigger.parse(input),
      store = this.store,
      now = store.clock.now()
    requireThat(e.at <= now + minute && !sensitive(JSON.stringify(e)))
    return store.tx(() => {
      const event = key(e.source, e.id, e.revision)
      if (
        !store.add(
          "event",
          event,
          { at: e.at, received: now, source: e.source, digest: key(e) },
          { group: e.source },
        )
      )
        return 0
      const version = key(e.source, e.id)
      if ((store.get<number>("event-version", version) ?? 0) >= e.revision) return 0
      store.put("event-version", version, e.revision)
      store.put("cursor", e.source, { id: e.id, revision: e.revision, at: e.at, received: now })
      let n = 0
      for (const { data: r } of store.rows<Rule>("rule", { group: e.source, status: "active" })) {
        if (
          r.expires <= now ||
          r.kind !== e.kind ||
          (r.subject !== "*" && e.subject !== r.subject) ||
          !Object.entries(r.filter).every(([k, v]) => e.fields[k] === v)
        )
          continue
        if (
          (r.since !== undefined && e.at < r.since) ||
          (r.maxAge !== undefined && now - e.at > r.maxAge) ||
          (r.actor && r.actor !== e.actor) ||
          (r.minConfidence !== undefined &&
            (typeof e.fields.confidence !== "number" ||
              e.fields.confidence > 1 ||
              e.fields.confidence < r.minConfidence))
        )
          continue
        if ((r.catchUp === "none" && now - e.at > minute) || (r.catchUp === "once" && now - e.at > 7 * day))
          continue
        const group = key(r.id, r.version, e.subject)
        const recent = store.rows<Pending>("trigger", { group, status: "pending", newest: true, limit: 1 })[0]
        const collapse = r.debounceMs && recent && (recent.due ?? 0) > now && e.kind !== "obligation"
        const id = collapse ? recent.id : key(group, event)
        const p: Pending = { id, event: e, rule: r, tries: 0, due: now + r.debounceMs, generation: 0 }
        store.put("trigger", id, p, { group, status: "pending", due: p.due })
        n++
      }
      return n
    })
  }
  async poll() {
    const store = this.store,
      now = store.clock.now()
    for (const r of store.rows<Rule>("rule", { status: "active", due: now })) this.disable(r.id)
    for (const row of [
      ...store.rows<Pending>("trigger", { status: "pending", due: now }),
      ...store.rows<Pending>("trigger", { status: "running", due: now }),
    ]) {
      const p = row.data,
        r = p.rule
      const prior = store.get<Pending>("trigger", p.id)
      if (!prior || prior.generation !== p.generation || prior.proof || key(prior.event) !== key(p.event))
        continue
      const enabled = () => {
        const latest = store.get<Rule>("rule", r.id),
          current = store.get<Pending>("trigger", p.id)
        return (
          !!latest?.enabled &&
          latest.version === r.version &&
          r.expires > store.clock.now() &&
          current?.generation === p.generation &&
          store.get("event-version", key(p.event.source, p.event.id)) === p.event.revision
        )
      }
      if (!enabled()) {
        store.put("trigger", row.id, p, { status: "superseded" })
        continue
      }
      p.tries++
      p.generation++
      p.lease = now + minute
      store.put("trigger", p.id, p, { group: row.group, status: "running", due: p.lease })
      const proof = await this.handlers
        .get(r.action)?.(p.event, r, p.id, enabled)
        .catch(() => undefined)
      if (!enabled()) continue
      p.lease = undefined
      if (proof) {
        store.tx(() => {
          store.put("trigger", p.id, { ...p, proof }, { status: "verified", group: row.group })
          if (r.once) this.disable(r.id)
        })
      } else {
        p.due = now + Math.min(hour, minute * 2 ** (p.tries - 1))
        store.put("trigger", p.id, p, {
          group: row.group,
          status: p.tries >= r.attempts ? "failed" : "pending",
          due: p.due,
        })
      }
    }
  }
}
export function leaveBy(
  event: { at: number; travel: number; prepare: number; positionAt: number; destination: string },
  now: number,
) {
  requireThat(
    event.positionAt <= now &&
      now - event.positionAt <= 5 * minute &&
      event.destination &&
      event.travel >= 0 &&
      event.prepare >= 0,
    "unavailable",
  )
  return event.at - event.travel - event.prepare
}
export type AlarmRequest = {
  id: string
  at: number
  zone: string
  gentle: boolean
  second: boolean
  device: string
}
export interface AlarmPort {
  schedule: (a: AlarmRequest, s: AbortSignal, replace?: AlarmRequest) => Promise<void>
  inspect: (id: string, s: AbortSignal) => Promise<AlarmRequest | undefined>
  inspectTime?: (id: string, s: AbortSignal) => Promise<AlarmRequest | undefined>
  cancel: (id: string, s: AbortSignal) => Promise<void>
}
export async function scheduleTurn(ctx: Context, alarms?: AlarmPort): Promise<Outcome | undefined> {
  const { run, runtime, signal } = ctx,
    store = runtime.store,
    now = store.clock.now()
  const control = timerControl(ctx)
  if (control) return control
  const id = revisionOf(run)
  const pin = key(run.origin.principal, "primary-clock")
  const last = store.get<{ run: string; revision: number; alarm: AlarmRequest; timeOnly?: boolean }>(
    "clock-armed",
    pin,
  )
  if (
    /^(?:please )?(?:cancel|turn off|clear|remove) (?:my |the |that )?(?:gentle |morning )?alarm[.!]?$/i.test(
      run.text.trim(),
    )
  ) {
    if (!alarms || !last || last.alarm.at <= now)
      return { text: "I don’t have a current alarm I can verify on that clock.", failed: true }
    const existing = () =>
      last.timeOnly && alarms.inspectTime
        ? alarms.inspectTime(last.alarm.id, signal)
        : alarms.inspect(last.alarm.id, signal)
    const confirmed = await existing()
    if (
      !confirmed ||
      key(confirmed) !== key(last.alarm) ||
      !runtime.inbox.current(ctx.fence) ||
      key(store.get("clock-armed", pin)) !== key(last)
    )
      return { text: "That alarm changed on the clock. I left it alone.", failed: true }
    await alarms.cancel(last.alarm.id, signal)
    requireThat(!(await existing()), "unknown")
    if (key(store.get("clock-armed", pin)) === key(last)) store.remove("clock-armed", pin)
    return { text: "Alarm off.", evidence: [key(id, last)] }
  }
  const prior = store.get<Wake>("wake", id)
  if (prior) {
    if (prior.at > now) return
    return { text: prior.text, evidence: [id], private: prior.kind === "reminder" }
  }
  const spec = parseWake(
    run.text,
    run.revision > 1 ? ctx.turn.at : run.created,
    runtime.settings.profile.timeZone,
  )
  if (!spec) return
  requireThat(spec.at > now, "expired")
  const wake: Wake = { ...spec, run: run.id, revision: run.revision }
  if (spec.kind === "alarm") {
    requireThat(alarms, "missing-capability")
    const config = {
      at: wake.at,
      id,
      device: "clock",
      zone: wake.zone,
      gentle: timing(run.text)?.gentle ?? false,
      second: false,
    }
    const previous =
      last?.run === run.id && last.revision < run.revision && last.alarm.at > now ? last.alarm : undefined
    let timeOnly = false
    const was = await alarms.inspect(id, signal)
    if (!was) {
      requireThat(runtime.inbox.current(ctx.fence), "cancelled")
      if (previous) {
        const current =
          last?.timeOnly && alarms.inspectTime
            ? await alarms.inspectTime(previous.id, signal)
            : await alarms.inspect(previous.id, signal)
        if (!current || key(current) !== key(previous) || key(store.get("clock-armed", pin)) !== key(last))
          return { text: "The clock no longer shows the alarm I set. I left it alone.", failed: true }
      }
      requireThat(runtime.inbox.current(ctx.fence), "cancelled")
      try {
        await alarms.schedule(config, signal, previous)
      } catch (error) {
        if (signal.aborted) throw error
        const actual = await alarms.inspect(id, signal).catch(() => undefined)
        if (key(actual) !== key(config)) {
          if (
            !config.gentle ||
            !alarms.inspectTime ||
            key(await alarms.inspectTime(id, signal)) !== key(config)
          )
            throw error
          timeOnly = true
        }
      }
    }
    const confirmed = timeOnly ? await alarms.inspectTime!(id, signal) : await alarms.inspect(id, signal)
    requireThat(confirmed && key(confirmed) === key(config), "unknown")
    const live = runtime.inbox.current(ctx.fence)
    requireThat(live, "cancelled")
    store.tx(() => {
      live.payload = { ...live.payload, clockAlarm: true }
      runtime.inbox.save(live)
      store.put(
        "clock-armed",
        pin,
        { run: run.id, revision: run.revision, alarm: config, timeOnly },
        { due: config.at },
      )
    })
    const when = new Intl.DateTimeFormat("en-US", {
      timeZone: wake.zone,
      dateStyle: "medium",
      timeStyle: "short",
    }).format(wake.at)
    if (timeOnly)
      return {
        text: "The alarm is set for " + when + ", but I couldn’t verify gentle mode.",
        failed: true,
        evidence: [key(config.id, config.at)],
      }
    return {
      text: (config.gentle ? "Gentle alarm" : "Alarm") + " set for " + when + ".",
      evidence: [key(config)],
    }
  }
  const live = runtime.inbox.current(ctx.fence)
  requireThat(live, "cancelled")
  live.intent = "reminder"
  live.state = "waiting"
  live.deadline = spec.at
  live.due = spec.at
  live.lease = undefined
  live.progress = "Scheduled"
  live.remaining = "Deliver the reminder"
  store.tx(() => {
    store.add("wake", id, wake, { status: "pending", group: id, due: wake.at })
    runtime.inbox.save(live)
    runtime.plane.stage(live)
    runtime.inbox.activate(live)
  })
  await runtime.notice(
    live,
    (spec.kind === "timer" ? "Timer set" : "I’ll remind you") +
      " at " +
      new Intl.DateTimeFormat("en-US", {
        timeZone: spec.zone,
        weekday: "short",
        hour: "numeric",
        minute: "2-digit",
        second: spec.at - now < minute ? "2-digit" : undefined,
      }).format(spec.at) +
      ".",
    "ack",
  )
}
