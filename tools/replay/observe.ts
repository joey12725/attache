import { revisionOf } from "../../src/core/inbox.ts"
import { watchOf } from "../../src/discovery/outing-watch.ts"
import { matchesReceipt } from "../../src/delivery/outbox.ts"
import type { Run, Message, Delivery } from "../../src/core/types.ts"
import type { DeviceState } from "../../src/surfaces/home.ts"
import type { Operation } from "../../src/work/authority.ts"
import type { CalendarItem } from "../../src/surfaces/lookups.ts"
import type { MemoryRecord } from "../../src/memory/service.ts"
import type { AlarmRequest } from "../../src/ops/wakes.ts"
import type { fixture } from "../../src/fixture/app.ts"
import { key, minute } from "../../src/core/util.ts"

export type System = ReturnType<typeof fixture>
export type Source = { ordinal: number; request: string; revision: number; management: boolean }
type Received = { message: Message; delivery: Delivery }
const canonical = (text: string) =>
  text
    .replaceAll(/https:\/\/fixture\.invalid\/result\/[a-z0-9_-]+/gi, "<verified-artifact>")
    .replaceAll(/(?:https:\/\/fixture\.invalid\/lab\/browse\/)?LAB-\d+/g, "<work-item>")

// The observer checks the receiving side in the separate world database.
// Keep reply and content fingerprints in process. Only counts and differences
// leave the reviewer, even for a private input stream.
export function quietClose(r: Run, now: number) {
  const w = watchOf(r)
  return (
    !!w &&
    r.state === "done" &&
    !r.outcome &&
    w.window.end <= now &&
    !w.misses &&
    !w.missed &&
    !!w.lastReceipt &&
    !!w.lastGood &&
    w.lastGood <= w.window.end &&
    w.window.end - w.lastGood <= 2 * minute &&
    r.proof === key("closed", revisionOf(r), w.scope, w.checks, w.lastGood, w.lastReceipt)
  )
}
// Capture only delivery constraints while the request is current. A private
// list read is erased five minutes later, before a week-long replay ends.
export function deliveryWindow(r: Run) {
  if (r.intent !== "reminder" || !r.deadline) return
  const variable =
    r.payload?.departure || r.payload?.outingWatch || r.payload?.libraryWatch || r.payload?.eventRule
  return { from: variable ? r.created : r.deadline, until: r.deadline + minute }
}
export type Bounds = NonNullable<ReturnType<typeof deliveryWindow>>
export function inspect(
  f: System,
  sources: Source[],
  stale: number,
  windows: Map<string, Bounds>,
  duplicates: number,
) {
  const { world, store, app } = f,
    db = world.db
  const deliveries = db.rows<Received>("delivered").map((x) => x.data)
  const work = world.board.items()
  const retained = new Map<string, Source>()
  for (const s of sources) if (!s.management) retained.set(s.request, s)
  const findings = {
    invalidReceipts: 0,
    duplicateDeliveries: duplicates,
    missingAnswers: 0,
    stale,
    brokenArtifacts: 0,
    mismatchedWork: 0,
    misdirected: 0,
    overdue: 0,
    incomplete: 0,
    failed: 0,
    unverifiedEffects: 0,
    missingExternalWrites: 0,
  }
  const seen = new Set<string>()
  const replies = new Map<number, string>()
  for (const { message: m, delivery: d } of deliveries) {
    if (!matchesReceipt(m, d)) findings.invalidReceipts++
    const index = key(m.ref, m.revision, m.kind, m.part, m.edition)
    if (seen.has(index)) findings.duplicateDeliveries++
    seen.add(index)
    const origin = app.inbox.get(m.ref)?.origin
    const privateRoute =
      m.origin.audience === "owner" &&
      m.origin.surface === "discord" &&
      m.origin.venue === app.settings.privateVenue &&
      !m.origin.thread
    if (
      !origin ||
      m.origin.principal !== app.settings.profile.principalRef ||
      !(
        privateRoute ||
        (m.origin.surface === origin.surface &&
          m.origin.venue === origin.venue &&
          m.origin.thread === origin.thread &&
          m.origin.audience === origin.audience)
      )
    )
      findings.misdirected++
  }
  const artifacts: string[] = []
  for (const [id, source] of retained) {
    const r = app.inbox.get(id)
    if (!r) {
      findings.incomplete++
      continue
    }
    const group = deliveries.filter(
      (x) => x.message.ref === id && x.message.revision === r.revision && x.message.kind === "answer",
    )
    if (r.state === "failed") findings.failed++
    if (!["done", "cancelled", "failed"].includes(r.state)) findings.incomplete++
    const quiet = quietClose(r, store.clock.now())
    if (r.state === "done" && (!r.proof || (!group.length && !quiet))) findings.missingAnswers++
    if ((quiet || r.state === "cancelled") && group.length) findings.stale++
    if (
      r.intent === "reminder" &&
      r.deadline &&
      group.some(({ message, delivery }) => {
        const window = windows.get(message.id)
        return !window || delivery.at < window.from || delivery.at > window.until
      })
    )
      findings.overdue++
    const body = group.map((x) => x.message.text).join("")
    const ticket = work.find((x) => x.issue.request === id)
    if (r.intent === "worker" && r.state === "done") {
      const result = ticket?.projection.result
      const html = result && db.get<string>("artifacts", result)
      if (
        !ticket ||
        !result ||
        !html ||
        !body.includes(result) ||
        !body.includes(ticket.issue.url) ||
        (html.startsWith("<!") && !html.includes(ticket.issue.url))
      )
        findings.brokenArtifacts++
      else artifacts.push(key(canonical(html)))
    }
    if (
      r.intent !== "turn" &&
      r.state === "done" &&
      (!ticket ||
        ticket.projection.state !== "done" ||
        ticket.projection.receipt !== r.proof ||
        ticket.issue.revision !== r.revision)
    )
      findings.mismatchedWork++
    replies.set(
      source.ordinal,
      key(
        r.state,
        canonical(body),
        group.map((x) => [
          x.message.origin.audience,
          x.message.origin.surface,
          x.delivery.media.map((v) => v.digest),
        ]),
      ),
    )
  }
  for (const row of store.rows<Run>("run")) {
    if (
      row.data.state === "done" &&
      row.data.intent === "turn" &&
      row.data.outcome?.url?.includes("fixture.invalid/result/") &&
      !db.get("artifacts", row.data.outcome.url)
    )
      findings.brokenArtifacts++
  }
  findings.unverifiedEffects = store
    .rows("effect")
    .filter((e) => ["submitted", "ambiguous"].includes(e.status)).length
  findings.missingExternalWrites =
    store.rows("memory-pending", { status: "pending" }).length +
    store.rows("plane-sync", { status: "pending" }).length
  const activity = {
    calendar: db
      .rows<CalendarItem>("private-calendar")
      .map(({ data: v }) => [v.account, v.title, v.start, v.end, v.confirmed]),
    groceries: (db.get<{ label: string; done: boolean }[]>("fixture", "grocery") ?? []).map((r) => [
      r.label,
      r.done,
    ]),
    library: db.rows<{ state: string }>("library").map((x) => [x.id, x.data.state]),
    calendarRemovals: db.rows("calendar-removal").map(() => true),
    messages: db
      .rows<{ op: Operation }>("private-text")
      .map(({ data: v }) => [v.op.action, v.op.target, v.op.args.text]),
    alarms: db.rows<AlarmRequest>("alarm").map(({ data: v }) => [v.at, v.device, v.zone, v.gentle]),
    durableMemory: db
      .rows<MemoryRecord>("memory")
      .map((r) => r.data)
      .filter((r) => ["note", "decision"].includes(r.kind))
      .map((r) => [r.channel, r.content, r.version, r.deleted]),
    devices: db
      .rows<DeviceState>("devices")
      .map(({ id, data: v }) => [id, v.on, v.volume, v.playing, v.playlist, v.scene]),
    deviceWrites: db.rows("device-write").map(({ data }) => data),
    work: work.map(({ projection: p }) => [p.state, p.revision, p.excerpt, p.assignee, p.deadline]),
    artifacts,
    reminders: deliveries
      .filter((x) => x.message.kind === "answer" && app.inbox.get(x.message.ref)?.intent === "reminder")
      .map((x) => [x.delivery.at, canonical(x.message.text)]),
    saved: db.rows("saved").map((x) => x.data),
    displays: db.rows("display").map((x) => x.data),
  }
  const counts = Object.fromEntries(Object.entries(activity).map(([k, v]) => [k, v.length]))
  const observed = Object.fromEntries(Object.entries(activity).map(([k, v]) => [k, key(v)]))
  return { observed, counts, findings, replies, retained: retained.size, delivered: deliveries.length }
}
