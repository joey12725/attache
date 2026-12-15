import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { fixture } from "../../src/fixture/app.ts"
import { SubscriptionProvider } from "../../src/fixture/model.ts"
import type { Input, Delivery } from "../../src/core/types.ts"
import type { LibraryResult } from "../../src/work/library.ts"
import { ManualClock, requireThat, token, key } from "../../src/core/util.ts"
import type { CalendarItem } from "../../src/surfaces/lookups.ts"
import { checkDestinations, type Check } from "./checks.ts"
import { inspect, deliveryWindow, type Bounds, type Source } from "./observe.ts"
import { supervision, type Row } from "./timeline.ts"

type Anchor = { input: Input; id: string; revision: number; worker?: string }
export async function runWeek(rows: Row[], strip: boolean, codex = false, checks: Check[] = []) {
  const clock = new ManualClock(rows[0].at),
    root = mkdtempSync(join(tmpdir(), "attache-replay-"))
  const events = new Map<string, Anchor>(),
    sessions = new Map<string, string>()
  const appointments = new Map<string, { event: CalendarItem; version: number }>()
  const windows = new Map<string, Bounds>(),
    sends = new Set<string>()
  let duplicates = 0
  const sources: Source[] = [],
    additional: CalendarItem[] = []
  const create = () => fixture(root, { clock, auto: false })
  let f = create(),
    model: SubscriptionProvider | undefined,
    removed = 0,
    restarts = 0,
    stale = 0,
    ticks = 0
  const listen = () => {
    if (model) f.install.agent.options.provider = model
    f.cal.push(...additional)
    f.world.transport.onSend = (m) => {
      if (sends.has(m.id)) duplicates++
      sends.add(m.id)
      const current = f.app.inbox.get(m.ref)
      const bounds = current && deliveryWindow(current)
      if (bounds && !windows.has(m.id)) windows.set(m.id, bounds)
      if (!current || current.revision !== m.revision || current.state === "cancelled") stale++
    }
  }
  const restart = async () => {
    // The simulated remote services and their outages survive a process loss.
    const { world, memory } = f
    f.close()
    f = create()
    Object.assign(f.world.board, { offline: world.board.offline, loseAck: world.board.loseAck })
    Object.assign(f.world.transport, {
      unavailable: world.transport.unavailable,
      disconnect: world.transport.disconnect,
    })
    Object.assign(f.memory, { offline: memory.offline, loseAck: memory.loseAck })
    listen()
    await f.install.poll(true)
    restarts++
  }
  const advance = async (at: number) => {
    // Process real alarms and retries while the owner is silent. Never advance
    // beyond the current observation to peek at a later calendar or message.
    while (clock.now() < at) {
      const due = ["run", "plane-sync"]
        .flatMap((kind) => f.store.rows(kind, { due: at - 1 }))
        .filter(
          (r) =>
            r.due !== null &&
            ["waiting", "backlog", "running", "delivering", "pending", "needs-owner"].includes(r.status),
        )
        .map((r) => r.due!)
      const memoryDue = f.install.memory.nextWrite()
      if (memoryDue && memoryDue < at) due.push(memoryDue)
      if (!due.length) break
      const next = Math.max(clock.now() + 1000, Math.min(...due))
      if (next >= at) break
      requireThat(++ticks < 25000, "partial")
      clock.advance(next - clock.now())
      await f.install.poll()
    }
    clock.advance(at - clock.now())
  }
  try {
    if (codex) model = await SubscriptionProvider.open()
    listen()
    for (const [ordinal, row] of rows.entries()) {
      await advance(row.at)
      if (row.kind === "restart") {
        await restart()
        continue
      }
      if (row.kind === "fault") {
        const { world, memory } = f
        if (row.service === "board") {
          if (row.state === "lose-ack") world.board.loseAck++
          else world.board.offline = row.state === "offline"
        } else if (row.service === "memory") {
          if (row.state === "lose-ack") memory.loseAck = true
          else memory.offline = row.state === "offline"
          if (row.state === "online") await f.install.memory.flush()
        } else {
          if (row.state === "lose-ack") world.transport.disconnect++
          else world.transport.unavailable = row.state === "offline"
        }
      }
      if (row.kind === "library") {
        const target = ("author" in row.item ? "books." : "seerr.") + key(row.item)
        const item = f.world.db.get<LibraryResult>("library", target)
        if (item?.target === target) f.world.db.put("library", target, { ...item, state: row.state })
      }
      if (row.kind === "appointment") {
        const details = {
          title: row.title,
          start: row.start,
          end: row.end,
          place: row.place,
          confirmed: row.confirmed,
        }
        let current = appointments.get(row.track)
        if (current) Object.assign(current.event, details)
        else {
          const event = { ...details, id: token(), account: "owner", zone: f.app.settings.profile.timeZone }
          current = { event, version: 0 }
          additional.push(event)
          f.cal.push(event)
          appointments.set(row.track, current)
        }
        f.install.departures.changed(f.app, current.event.account, {
          event: current.event.id,
          at: clock.now(),
          version: ++current.version,
        })
      }
      if (row.kind === "busy") {
        const event = {
          id: token(),
          title: row.title,
          account: "owner",
          start: row.start,
          end: row.end,
          confirmed: row.confirmed,
          zone: f.app.settings.profile.timeZone,
        }
        additional.push(event)
        f.cal.push(event)
      }
      if (row.kind === "worker-ready") {
        const work = events.get(row.source)
        requireThat(work?.worker, "conflict")
        f.world.runner.complete(work.worker)
      }
      await f.install.poll()
      if (row.kind === "retry") {
        const old = events.get(row.source)!
        const retry = await f.app.receive(old.input)
        requireThat(retry.id === old.id, "conflict")
      }
      if (row.kind !== "owner") continue
      const management = supervision(row)
      if (strip && management) {
        removed++
        continue
      }
      if (!sessions.has(row.conversation)) sessions.set(row.conversation, token())
      const surface = row.surface === "dm" || row.surface === "shared" ? "discord" : row.surface
      const thread = sessions.get(row.conversation)!,
        venue =
          row.surface === "dm"
            ? "owner-dm"
            : row.surface === "shared"
              ? "shared-channel"
              : (row.room ?? "personal")
      const input = f.world.turn(row.text, {
        source: surface,
        venue,
        thread,
        room: row.room,
        audience: row.surface === "dm" || surface === "glasses" ? "owner" : "shared",
      })
      if (row.edit) {
        const first = events.get(row.edit)!
        input.message = first.input.message
        input.revision = (first.input.revision ?? 1) + 1
      }
      if (row.reply) {
        const old = events.get(row.reply)!
        const delivered = f.world.transport
          .messages(old.id)
          .filter((m) => m.revision === old.revision && m.kind === "answer")
          .at(-1)
        const receipt =
          delivered && f.world.db.get<{ delivery: Delivery }>("delivered", delivered.id)?.delivery
        requireThat(
          delivered && receipt && delivered.origin.venue === venue && delivered.origin.thread === thread,
          "partial",
        )
        input.reply = { venue, thread, message: receipt.remote, revision: old.revision }
      }
      const result = await f.app.receive(input)
      events.set(row.name, { input, id: result.id, revision: result.revision, worker: result.worker })
      sources.push({ ordinal, request: result.id, revision: result.revision, management })
    }
    return {
      ...inspect(f, sources, stale, windows, duplicates),
      removed,
      restarts,
      ticks,
      failedChecks: checkDestinations(f, rows, sources, checks),
    }
  } finally {
    try {
      await model?.close()
    } finally {
      f.close()
      rmSync(root, { recursive: true, force: true })
    }
  }
}

export async function compareWeeks(rows: Row[], codex = false, checks: Check[] = []) {
  const control = await runWeek(rows, false, codex, checks)
  const reduced = await runWeek(rows, true, codex, checks)
  const changes = Object.keys(control.observed).filter((k) => control.observed[k] !== reduced.observed[k])
  const different = [...new Set([...control.replies.keys(), ...reduced.replies.keys()])].filter(
    (i) => control.replies.get(i) !== reduced.replies.get(i),
  )
  const publicPart = ({ observed: _observed, replies: _replies, ...part }: typeof control) => part
  return {
    mode: codex ? "Codex subscription" : "fixture",
    external: false,
    elapsed: rows.at(-1)!.at - rows[0].at,
    checks: checks.length,
    original: publicPart(control),
    reduced: publicPart(reduced),
    changes,
    changedReplies: different.map((i) => i + 1),
    clear:
      !changes.length &&
      !different.length &&
      [control, reduced].every(
        (x) => !x.failedChecks.length && Object.values(x.findings).every((n) => n === 0),
      ),
  }
}
