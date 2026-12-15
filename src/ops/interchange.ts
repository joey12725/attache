import { listingsChanged } from "../discovery/outing-signals.ts"
import { SourceVersions } from "../discovery/versions.ts"
import { z } from "zod"
import type { Endpoint } from "../core/server.ts"
import type { Installation } from "../core/installation.ts"
import type { Store } from "../core/store.ts"
import type { ConfirmationChecks } from "../adapters/resolutions.ts"
import { bounded, Fault, key, minute, requireThat, sensitive } from "../core/util.ts"
import { purpose, slot, Peers, type CalendarCheck, type Slot } from "../work/peer.ts"
import { diagnose, Monitor, type Observation } from "./monitor.ts"
import type { Composio } from "../adapters/communication.ts"
import { catalog } from "./catalog.ts"
import type { ResolutionPort } from "../work/intake.ts"
import type { Client } from "../surfaces/jobs.ts"
import { speakerIdentity } from "../surfaces/voice-call.ts"

const id = z
  .string()
  .trim()
  .min(1)
  .max(180)
  .refine((x) => !sensitive(x))
const time = z.int().nonnegative()
const keyId = z.string().regex(/^[a-f0-9]{32}$/)
const t = time.optional(),
  flag = z.boolean().optional()
const evidence = z
  .object({
    checked: time,
    online: flag,
    lastTimer: t,
    start: t,
    finish: t,
    exit: z.int().optional(),
    running: flag,
    due: t,
    dependency: id.optional(),
    authenticated: flag,
    http: z.int().optional(),
    valid: flag,
    rows: t,
    emptyReason: id.optional(),
    claimedHealthy: flag,
    lastSuccess: t,
    partial: flag,
    canary: flag,
    receipt: id.optional(),
    destination: t,
    progress: t,
    size: t,
    manifest: flag,
    bytesComplete: flag,
    schema: id.optional(),
    alarmAt: t,
    weakSource: flag,
  })
  .strict()
const observation = z.object({ job: id, evidence }).strict()
const observationBatch = z.object({ samples: z.array(observation).min(1).max(200) }).strict()
const commitment = z
  .object({
    ref: id,
    version: z.int().positive(),
    source: z.enum(["wave", "sms", "mail", "chat", "voice"]),
    observed: time,
    known: time,
    actor: id,
    counterparty: id,
    action: id,
    acceptance: id,
    topic: id,
    occasion: id,
    waitingOn: id,
    due: t,
    remind: flag,
    confidence: z.number().min(0).max(1),
    quoted: flag,
    accepted: z.boolean(),
  })
  .strict()
const resolutions = z
  .object({
    counterparty: id,
    topic: id,
    occasion: id,
    through: time,
    complete: z.boolean(),
    rows: z
      .array(
        z
          .object({
            ref: id,
            actor: id,
            topic: id,
            occasion: id,
            observed: time,
            known: time,
            kind: z.enum(["fulfilled", "answered", "cancelled"]),
            verified: z.boolean(),
          })
          .strict(),
      )
      .max(200),
  })
  .strict()
const peerAvailability = z
  .object({ correlation: keyId, at: time, windows: z.array(slot).max(60), priceCents: z.literal(0) })
  .strict()
type Samples = z.infer<typeof peerAvailability>
const resolveId = (v: { counterparty: string; topic: string; occasion: string }) =>
  key(v.counterparty, v.topic, v.occasion)

export function freeSlots(from: number, through: number, busy: Slot[]): Slot[] {
  const out: Slot[] = []
  let position = from
  for (const e of busy.toSorted((a, b) => a.start - b.start)) {
    if (e.end <= position || e.start >= through) continue
    if (e.start > position) out.push({ start: position, end: e.start })
    position = Math.max(position, e.end)
  }
  if (position < through) out.push({ start: position, end: through })
  return out
}
export class Interchange {
  versions: SourceVersions
  store: Store
  monitor: Monitor
  peers: Peers
  accounts: Composio
  constructor(
    store: Store,
    accounts: Composio,
    peerKeys: Record<string, string>,
    zone: string,
    limits?: Peers["limits"],
    binding?: string,
  ) {
    this.store = store
    this.accounts = accounts
    this.versions = new SourceVersions(
      store,
      accounts.accounts?.calendars.map((a) => a.name) ?? [],
      binding ?? key(accounts.accounts),
    )
    this.monitor = new Monitor(
      store,
      catalog(zone),
      async (job) => store.get<Observation>("sample", job.id) ?? { checked: 0 },
    )
    this.peers = new Peers(store, peerKeys, this.available, limits)
  }
  available: CalendarCheck = async (scope, signal, correlation) => {
    const current = () => {
      const sample = this.store.get<Samples>("peer-availability", correlation)
      const now = this.store.clock.now()
      requireThat(
        sample && sample.correlation === correlation && sample.at <= now && now - sample.at < minute,
        "expired",
      )
      return sample
    }
    current()
    const cal = await this.accounts.calendar(scope.from, scope.through, signal)
    requireThat(cal.complete, "unavailable")
    const status = current()
    return {
      at: Math.min(status.at, cal.checked),
      priceCents: status.priceCents,
      peer: status.windows,
      owner: freeSlots(
        scope.from,
        scope.through,
        cal.events.filter((e) => !e.transparent),
      ),
    }
  }
  confirmations?: ConfirmationChecks
  resolve: ResolutionPort = async (item, signal) => {
    if (this.confirmations?.covers(item.counterparty)) return this.confirmations.read(item, signal)
    const evidence = this.store.get<z.infer<typeof resolutions>>("resolution-sample", resolveId(item))
    return evidence ?? { through: 0, complete: false, rows: [] }
  }
  bind(app: Installation) {
    const { store, monitor, peers } = this
    const handlers = app.wakes.handlers
    handlers.set("plane.refresh", async () => app.tasks.refresh(true))
    handlers.set("work.reconcile", async (e) => {
      const r = app.runtime.inbox.get(e.subject)
      if (!r || !["worker", "repair"].includes(r.intent)) return
      await app.runtime.wake(e.subject)
      const latest = app.runtime.inbox.get(e.subject)
      return latest ? key(latest.id, latest.revision, latest.state, latest.updated) : undefined
    })
    handlers.set("source.inspect", async (e) => {
      await monitor.inspect(e.subject)
      return monitor.verified(e.subject, e.at)
    })
    handlers.set("source.invalidate", async (e) => {
      app.preparation.invalidate(e.subject)
      app.preferences.retract(e.subject)
      app.signals.retract(e.subject)
      app.radar.invalidate(e.subject)
      return key(e.source, e.revision, e.subject)
    })
    handlers.set("work.intake", async (e) => {
      if (!store.get("intake", e.subject)) return
      await app.intake.reconcile(e.subject)
      return key(e.subject, store.get("intake", e.subject))
    })
    handlers.set("alarm.playback", async (e, _r, _id, enabled) => {
      requireThat(
        enabled() &&
          store.clock.now() >= e.at &&
          store.clock.now() - e.at <= 90_000 &&
          app.morning &&
          app.morning.current().date === e.subject,
        "expired",
      )
      const status = await app.morning.alarm()
      return status.playing ?? status.fallback
    })
    const post: NonNullable<Endpoint["service"]> = async (path, body, c: Client) => {
      const now = store.clock.now()
      if (path === "/v1/profile/status") {
        requireThat(c.role === "owner", "auth")
        const { domain } = z
          .object({ domain: z.string().min(1).max(50) })
          .strict()
          .parse(body)
        const result = await app.goals.view(domain, AbortSignal.timeout(4000))
        return { domain: result.domain, version: result.version, state: result.state }
      }
      if (path === "/v1/profile/goal") {
        requireThat(c.role === "owner", "auth")
        return app.goals.change(body, AbortSignal.timeout(10000))
      }
      if (path === "/v1/worker/input") {
        const inputs = app.runtime.workers.inputs
        requireThat(inputs && app.runtime.open, "auth")
        return inputs.receive(c, body)
      }
      if (path.startsWith("/v1/device/")) return app.screens.api(path, body, c)
      if (path === "/v1/voice/attribution") {
        requireThat(c.role === "source" && c.project.startsWith("speaker."), "auth")
        return speakerIdentity(app, c.project.slice(8), body)
      }
      if (path === "/v1/attention/offer" || path === "/v1/attention/withdraw") {
        requireThat(c.role === "source" && /^attention\.[a-z][a-z0-9_-]{0,39}$/.test(c.project), "auth")
        const source = key(c.environment, c.project, c.id)
        return path.endsWith("/offer")
          ? app.decisions.offer(source, body)
          : app.decisions.withdraw(source, body)
      }
      if (path === "/v1/discovery/delta") {
        requireThat(c.role === "source" && c.project.startsWith("radar."), "auth")
        const source = c.project.slice(6)
        requireThat(!app.runtime.store.get("radar-link", source), "auth")
        return app.radar.update(source, body)
      }
      if (path === "/v1/learning/observation") {
        requireThat(c.role === "source" && /^adjust\.[a-z][a-z0-9_-]{0,39}$/.test(c.project), "auth")
        return app.signals.observe(c.project.slice(7), body)
      }
      if (path === "/v1/outings/changed") {
        requireThat(c.role === "source" && c.project === "fresh.events" && app.outings, "auth")
        return listingsChanged(store, body)
      }
      if (path === "/v1/followups/version") {
        requireThat(
          c.role === "source" &&
            (c.project === "fresh.calendar" ||
              c.project === "fresh.list" ||
              (c.project === "fresh.events" && app.outings)),
          "auth",
        )
        return this.versions.update(
          c.project === "fresh.calendar" ? "calendar" : c.project === "fresh.events" ? "events" : "list",
          body,
        )
      }
      if (path === "/v1/itinerary/changed") {
        const calendar = this.accounts.accounts.calendars.find((a) => c.project === "itinerary." + a.name)
        requireThat(c.role === "source" && calendar, "auth")
        return app.departures.changed(app.runtime, calendar.name, body)
      }
      if (path === "/v1/observations") {
        requireThat(c.role === "observer", "auth")
        const q = z.union([observation, observationBatch]).parse(body)
        const list = "samples" in q ? q.samples : [q]
        requireThat(new Set(list.map((s) => s.job)).size === list.length, "bad-input")
        return store.tx(() => {
          let latest = store.get<number>("watcher", "sampled") ?? 0
          const samples = list.map(({ job: id, evidence }) => {
            const job = monitor.registry.get(id)
            requireThat(job && c.environment === job.host, "auth")
            const { checked, receipt } = evidence
            requireThat(checked > 0 && checked <= now && now - checked <= 5 * minute, "expired")
            const next = receipt ? { ...evidence, receipt: key(receipt) } : evidence
            const prior = store.get<Observation>("sample", id)
            requireThat(!prior || prior.checked < checked || key(prior) === key(next), "conflict")
            if (!prior || prior.checked !== checked) {
              store.put("sample", id, next, { due: now + Math.max(job.freshness, 5 * minute) + 1 })
            }
            const read = monitor.record(diagnose(job, next, now))
            latest = Math.max(latest, checked)
            return { job: id, state: read.state }
          })
          store.put("watcher", "sampled", latest)
          return "samples" in q ? { samples } : samples[0]
        })
      }
      if (path === "/v1/wave/evidence") {
        requireThat(c.role === "source" && c.project === "wave.backup" && app.wiring.wave, "auth")
        return app.wiring.wave.fallback(body)
      }
      if (path === "/v1/commitments") {
        requireThat(c.role === "source", "auth")
        const record = commitment.parse(body)
        requireThat(c.project === record.source && !(app.wiring.wave && record.source === "wave"), "auth")
        const accepted = app.intake.add({ ...record, principal: app.runtime.settings.profile.principalRef })
        return { accepted: !!accepted, reference: accepted }
      }
      if (path === "/v1/resolutions/pending" || path === "/v1/resolutions/checked") {
        const checks = this.confirmations
        requireThat(
          c.role === "source" && c.project === "resolution.check" && checks && c.id === checks.client,
          "auth",
        )
        return path.endsWith("/pending")
          ? checks.pending(body, app.intake)
          : bounded(5000, (s) => checks.submit(body, app.intake, s))
      }
      if (path === "/v1/resolutions") {
        requireThat(c.role === "source" && c.project === "resolution", "auth")
        const sample = resolutions.parse(body),
          ref = resolveId(sample)
        requireThat(!this.confirmations?.covers(sample.counterparty), "auth")
        requireThat(
          sample.through <= now &&
            sample.rows.every((r) => r.known <= sample.through && r.observed <= r.known) &&
            (store.get<z.infer<typeof resolutions>>("resolution-sample", ref)?.through ?? 0) <=
              sample.through,
          "conflict",
        )
        const previous = store.get<z.infer<typeof resolutions>>("resolution-sample", ref)
        if (previous?.through === sample.through) {
          requireThat(key(previous) === key(sample), "conflict")
          return { accepted: true }
        }
        store.tx(() => {
          store.put("resolution-sample", ref, sample, { due: now + 5 * minute })
          for (const r of store.rows<{ item: Parameters<typeof resolveId>[0] }>("intake"))
            if (r.status !== "closed" && resolveId(r.data.item) === ref) app.intake.invalidate(r.id)
        })
        return { accepted: true }
      }
      if (path === "/v1/peer/invitations") {
        requireThat(c.role === "peer", "auth")
        z.object({ version: z.literal(1) })
          .strict()
          .parse(body)
        return peers.pending(c.id)
      }
      if (path === "/v1/peer/availability") {
        requireThat(c.role === "peer", "auth")
        const input = peerAvailability.parse(body),
          a = peers.get(input.correlation)
        requireThat(
          a.scope.peer === c.id &&
            !["expired", "withdrawn", "confirmed", "conflict"].includes(a.state) &&
            input.at <= now &&
            now - input.at < minute &&
            input.windows.every((w) => w.start >= a.scope.from && w.end <= a.scope.through),
          "auth",
        )
        const ref = a.id
        requireThat((store.get<Samples>("peer-availability", ref)?.at ?? 0) < input.at, "expired")
        store.put("peer-availability", ref, input, { due: now + minute })
        return { accepted: true }
      }
      requireThat(c.role === "owner", "auth")
      if (path === "/v1/guidance") {
        requireThat(app.wiring.guidance, "missing-capability")
        return app.wiring.guidance.lookup(body)
      }
      if (path === "/v1/discovery/goal") return app.radar.goal(body)
      if (path === "/v1/learning/decision") return app.radar.decision(body)
      if (path === "/v1/learning/default") {
        const input = z.object({ context: id, initial: id }).strict().parse(body)
        return app.signals.recommend(input.context, input.initial)
      }
      if (path === "/v1/peer/authorize") {
        const input = z.object({ event: id, scope: purpose }).strict().parse(body)
        return { correlation: peers.authorize(input.scope, key(c.id, input.event)) }
      }
      if (path === "/v1/peer/decision") {
        const q = z
          .object({ event: id, correlation: keyId, choice: slot.optional(), withdraw: z.boolean() })
          .strict()
          .parse(body)
        if (q.withdraw) {
          peers.withdraw(q.correlation)
          return { withdrawn: true }
        }
        requireThat(q.choice)
        return peers.confirm(q.correlation, q.choice, key(c.id, q.event))
      }
      if (path === "/v1/peer/status") {
        const { correlation } = z.object({ correlation: keyId }).strict().parse(body)
        return peers.view(peers.get(correlation))
      }
      if (path === "/v1/report/revoke") {
        const q = z.object({ report: keyId, n: z.int().positive().optional() }).strict().parse(body)
        requireThat(app.morning, "missing-capability")
        app.morning.links.revoke(q.report, q.n)
        return { revoked: true }
      }
      throw new Fault("missing-capability")
    }
    return post
  }
}
