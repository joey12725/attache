import type { OutingPort } from "../discovery/outings.ts"
import { listingDigest } from "../discovery/versions.ts"
import { moveScope, removalScope, matchesAppointment } from "../work/moves.ts"
import { fixtureTasks, fixtureLibraries, fixtureMail, fixtureLists } from "./private.ts"
import { exampleInputs, fixtureReport } from "./morning.ts"
import { join } from "node:path"
import { Installation } from "../core/installation.ts"
import { Store } from "../core/store.ts"
import { loadSettings } from "../core/settings.ts"
import { World } from "./world.ts"
import {
  dateAt,
  day,
  instant,
  offsetDate,
  hour,
  key,
  minute,
  requireThat,
  wallClock,
  type Clock,
} from "../core/util.ts"
import { FixtureMemory, type MemoryPort } from "../memory/service.ts"
import { Deterministic } from "../providers/openai.ts"
import { loadPersona } from "../providers/context.ts"
import type { AlarmRequest } from "../ops/wakes.ts"
import { fixtureGuests } from "./guests.ts"
import { sampleResolutions } from "./promises.ts"
import type { CalendarItem } from "../surfaces/lookups.ts"
import { chatLine, historyLimit } from "../adapters/direct-chat.ts"
import { recipient } from "../adapters/messages.ts"
import { safeText } from "../delivery/text-source.ts"

export function fixture(
  root: string,
  options: {
    clock?: Clock
    auto?: boolean
    persist?: boolean
    // The connected lab substitutes a read-only memory and knowledge reader.
    memory?: (world: World) => MemoryPort
    knowledge?: ConstructorParameters<typeof Installation>[0]["knowledge"]
  } = {},
) {
  const { clock = wallClock, auto = true, persist = true } = options
  const world = new World(clock, persist ? join(root, "world.sqlite") : ":memory:")
  const store = new Store(persist ? join(root, "attache.sqlite") : ":memory:", clock)
  const settings = loadSettings(),
    memory = new FixtureMemory(world.db),
    memoryPort = options.memory?.(world) ?? memory
  world.runner.automatic = auto
  const provider = new Deterministic((request) => {
    const last = request.messages.at(-1)!
    if (last.role === "user" && /\b(?:recall|remember|what did|what was|did i)\b/i.test(last.content)) {
      return [
        {
          type: "call",
          call: {
            id: "find",
            type: "function",
            function: {
              name: "find",
              arguments: JSON.stringify({ query: last.content, channels: ["attache.notes"] }),
            },
          },
        },
        { type: "stop" },
      ]
    }
    let value =
      "This is the local fixture. I can check a calendar, remember a note, control the simulated rooms or make a sample page."
    if (last.role === "tool") {
      const result = JSON.parse(last.content)
      if (result.state === "success") {
        const rows = JSON.parse(result.observation).rows
        value = rows?.[0]?.content ?? "I couldn’t find a matching note."
      } else value = "I couldn’t read that source."
    }
    return [{ type: "text", value }, { type: "stop" }]
  })
  const flight = clock.now() + 390 * minute
  const cal: CalendarItem[] = [
    {
      id: "tentative",
      account: "owner",
      title: "Penciled in",
      confirmed: false,
      start: clock.now() + 5 * minute,
      end: clock.now() + hour,
      zone: settings.profile.timeZone,
    },
    {
      id: "next",
      account: "secondary",
      title: "Design review",
      place: "Riverside Studio",
      confirmed: true,
      start: clock.now() + 45 * minute,
      end: clock.now() + hour,
      zone: settings.profile.timeZone,
    },
    {
      id: "travel",
      account: "owner",
      title: "Flight to Santa Fe",
      kind: "flight",
      confirmed: true,
      start: flight,
      end: flight + 2 * hour,
      zone: settings.profile.timeZone,
    },
  ]
  // The fixture calendar belongs to the external service. Restarting the
  // assistant must not move known appointments relative to the new clock.
  if (!world.db.add("environment", "initial-calendar", cal)) {
    const original = world.db.get<CalendarItem[]>("environment", "initial-calendar")!
    cal.splice(0, cal.length, ...original)
  }
  cal.push(...world.db.rows<CalendarItem>("private-calendar").map((x) => x.data))
  const reports = fixtureReport(world.db)
  const events = (at: number) =>
    exampleInputs(at - (at % minute), settings.profile.timeZone).entries.filter((x) => x.section === "events")
  const listings: OutingPort["listings"] = async (at) => {
    const stories = events(at)
    world.db.expire("sample-listing", at)
    for (const story of stories)
      for (const link of story.links ?? [])
        world.db.put("sample-listing", link, story.card, { due: story.event!.at })
    return { complete: true, stories }
  }
  const outings: OutingPort = {
    local: true,
    link: reports.checkLink,
    listings,
    version: (stories) => {
      if (outings.listings !== listings) return
      const digest = listingDigest(events(clock.now()))
      if (stories && listingDigest(stories) !== digest) return
      return digest
    },
  }
  const lists = fixtureLists(world, store)
  const install = new Installation({
    root,
    settings,
    store,
    lists: lists.port,
    ports: world,
    memory: memoryPort,
    isFixture: true,
    ...(options.knowledge ? { knowledge: options.knowledge } : {}),
    tasks: fixtureTasks(world.board),
    resolutions: sampleResolutions(world),
    guests: fixtureGuests(world.db),
    libraries: fixtureLibraries(world),
    reports: { ports: reports, base: "http://127.0.0.1:7437" },
    hours: async () => {
      const now = clock.now(),
        zone = settings.profile.timeZone,
        today = dateAt(now, zone)
      const sites = [
        { id: "riverside", label: "Riverside Studio", opens: "09:00", closes: "21:00" },
        { id: "paper", label: "Paper Lantern Books", opens: "10:00", closes: "19:30" },
        { id: "cedar", label: "Cedar Hall", opens: "00:00", closes: "00:00" },
        { id: "courtyard", label: "Courtyard Press", opens: "09:15", closes: "18:00" },
      ]
      return sites.flatMap((site) =>
        Array.from({ length: 7 }, (_, i) => {
          const date = offsetDate(today, i)
          return {
            id: site.id,
            label: site.label,
            aliases: [],
            url: "https://" + site.id + ".invalid/",
            zone,
            checked: now,
            known: now,
            date,
            complete: true,
            verified: true,
            expires: now + hour,
            periods: [
              {
                open: instant(date, site.opens, zone),
                close: instant(site.opens === site.closes ? offsetDate(date, 1) : date, site.closes, zone),
              },
            ],
          }
        }),
      )
    },
    messaging: {
      read: async (to, at) => {
        requireThat(to.person === "studio" && !to.held, "auth")
        world.db.add("environment", "studio-chat", at)
        const base = world.db.get<number>("environment", "studio-chat")!
        const rows = world.db
          .rows<{ op: { args: { text: string } }; at: number }>("private-text")
          .map(({ id, data }) => chatLine(id, true, data.at, data.op.args.text))
        return [
          chatLine("setup", true, base - 39 * minute, "Can you bring the folding table?"),
          chatLine("chairs", false, base - 26 * minute, "I can bring the table and six chairs.", "setup"),
          ...rows,
        ].filter((x) => x.at >= at - historyLimit && x.at <= at)
      },
      people: [
        recipient.parse({
          person: "studio",
          account: "local",
          self: "owner",
          peer: "example",
          chat: "synthetic",
          label: "Example Contact",
          aliases: ["Example"],
        }),
      ],
      port: {
        prepare: async (operation) => ({ operation, ready: true, proof: key(operation), at: clock.now() }),
        commit: async (id, op, _grant, signal, eligible, beforeDispatch) => {
          await beforeDispatch?.(signal)
          requireThat(!signal.aborted && eligible?.() !== false, "expired")
          world.db.add("private-text", id, { op, at: clock.now() })
        },
        reconcile: async (id, op) =>
          world.db.get("private-text", id)
            ? { key: id, at: clock.now(), target: op.target, state: "accepted", ref: id }
            : "absent",
      },
    },
    agent: { persona: loadPersona(), provider, allow: () => new Set(["memory", "work", "library"]) },
    events: [
      {
        phrases: ["the print is done", "the printer finishes", "my print finishes"],
        notice: "Your print is ready.",
        source: "printer",
        subject: "studio",
        kind: "completion",
        filter: { verified: true, state: "complete" },
        debounceMs: 500,
      },
      {
        phrases: ["I get home", "I arrive home"],
        notice: "You’re home.",
        source: "presence",
        subject: "home",
        kind: "arrival",
        actor: settings.profile.principalRef,
        filter: { stable: true },
        minConfidence: 0.95,
        debounceMs: 1000,
      },
    ],
    threads: {
      create: async (o, topic, ref) => {
        const id = key(o.venue, ref),
          thread = {
            id,
            venue: o.venue,
            parent: o.message,
            name: topic,
            url: "https://fixture.invalid/threads/" + id,
          }
        world.db.add("threads", id, thread)
        return thread
      },
    },
    travel: {
      preparationMinutes: 10,
      between: async (from, to, signal) => {
        signal.throwIfAborted()
        requireThat(
          to === "Riverside Studio" && (from === "Cedar Hall" || from === "Courtyard Press"),
          "missing-capability",
        )
        const trip = from === "Cedar Hall" ? { minutes: 4, distance: 1.3 } : { minutes: 6, distance: 2.2 }
        return {
          mode: "auto",
          observed: clock.now(),
          checked: clock.now(),
          ...trip,
          reference: key("simulated leg", from, to, clock.now()),
        }
      },
      estimate: async (destination, signal) => {
        signal.throwIfAborted()
        const name = destination.trim().toLowerCase()
        const trip =
          name === "riverside studio" || name === "studio"
            ? { minutes: 17, distance: 6.68 }
            : name === "cedar hall"
              ? { minutes: 8, distance: 3.2 }
              : name === "courtyard press"
                ? { minutes: 13, distance: 5.8 }
                : name === "eastside listening room"
                  ? { minutes: 22, distance: 8.4 }
                  : name === "garden pavilion"
                    ? { minutes: 19, distance: 7.1 }
                    : undefined
        if (!trip) throw new Error("Unmapped fixture destination")
        return {
          mode: "auto",
          observed: clock.now(),
          checked: clock.now(),
          ...trip,
          reference: key("simulated route", name, clock.now()),
        }
      },
    },
    outings,
    sampleMail: fixtureMail(world),
    sampleActivity: async () => {
      const through = clock.now()
      const rows = [1, 31, 61, 91].map((age, i) => ({
        ref: key("simulated", age),
        account: key("sample"),
        payee: "Sample Audio",
        currency: "USD",
        minor: i === 0 ? -1299 : -999,
        state: "posted" as const,
        date: through - age * day,
        posted: through - age * day,
        known: through - minute,
        approximate: false,
      }))
      return { through, from: through - 120 * day, partial: false, rows }
    },
    funds: {
      read: async () => [
        {
          label: "Sample checking",
          currency: "USD",
          minor: 82145,
          observed: clock.now() - 9 * minute,
          ref: key("checking"),
        },
        {
          label: "Sample savings",
          currency: "USD",
          minor: 25055,
          observed: clock.now() - 90 * minute,
          ref: key("savings"),
        },
      ],
    },
    calendar: {
      target: "assistant",
      read: async (start, end) => ({
        checked: clock.now(),
        complete: true,
        events: cal.filter((x) => x.start < end && x.end > start),
      }),
      remove: {
        commit: async (id, op, grant, signal, eligible) => {
          const { event, previous, ref } = removalScope(store, op, "assistant")
          const rows = cal.filter((x) => x.account === "assistant" && x.id === event)
          requireThat(
            !signal.aborted &&
              eligible?.() === true &&
              grant.source.ref === ref &&
              grant.basis === "explicit" &&
              clock.now() < previous.start,
            "expired",
          )
          requireThat(
            rows.length === 1 &&
              matchesAppointment(rows[0], previous) &&
              key(world.db.get("private-calendar", event)) === key(rows[0]),
            "conflict",
          )
          world.db.tx(() => {
            requireThat(world.db.add("calendar-removal", id, { event }), "conflict")
            world.db.remove("private-calendar", event)
          })
          cal.splice(cal.indexOf(rows[0]), 1)
        },
        reconcile: async (id, op) => {
          const { event } = removalScope(store, op, "assistant")
          const receipt = world.db.get<{ event: string }>("calendar-removal", id)
          if (!receipt) return "absent"
          if (
            receipt.event !== event ||
            world.db.get("private-calendar", event) ||
            cal.some((e) => e.id === event && e.account === "assistant")
          )
            return "unknown"
          return { key: id, target: op.target, state: "applied", ref: event, at: clock.now() }
        },
      },
      move: {
        commit: async (id, op, _grant, signal, eligible) => {
          const { previous, event, next } = moveScope(store, op, "assistant")
          const row = cal.find((x) => x.account === "assistant" && x.id === event)
          requireThat(!signal.aborted && eligible?.() !== false, "expired")
          requireThat(
            row &&
              key(world.db.get("private-calendar", event)) === key(row) &&
              row.confirmed &&
              row.start === previous.start &&
              row.end === previous.end &&
              row.title === previous.title &&
              row.place === previous.place &&
              !cal.some((x) => !x.transparent && x !== row && x.start < next.end && x.end > next.start),
            "conflict",
          )
          world.db.tx(() => {
            requireThat(world.db.add("move", id, { event }), "conflict")
            world.db.put("private-calendar", event, { ...row, ...next })
          })
          Object.assign(row, next)
        },
        reconcile: async (id, op) => {
          const { event, next } = moveScope(store, op, "assistant")
          const row = world.db.get<CalendarItem>("private-calendar", event)
          if (!world.db.get("move", id)) return "absent"
          return row?.start === next.start && row.end === next.end
            ? { key: id, target: op.target, state: "applied", at: clock.now(), ref: event }
            : "unknown"
        },
      },
      write: {
        commit: async (id, op, _grant, signal, eligible, beforeDispatch) => {
          if (beforeDispatch) await beforeDispatch(signal)
          requireThat(!signal.aborted && eligible?.() !== false, "expired")
          const row: CalendarItem = {
            account: "assistant",
            id,
            title: String(op.args.title),
            place: typeof op.args.place === "string" ? op.args.place : undefined,
            start: Number(op.args.start),
            end: Number(op.args.end),
            confirmed: true,
            zone: settings.profile.timeZone,
          }
          if (
            !cal.some((x) => !x.transparent && x.start < row.end && x.end > row.start) &&
            world.db.add("private-calendar", id, row)
          )
            cal.push(row)
        },
        reconcile: async (id, op) =>
          world.db.get("private-calendar", id)
            ? { key: id, target: op.target, state: "applied", at: clock.now(), ref: id }
            : "absent",
      },
    },
    lookup: {
      version: (source, id) => (source === "calendar" ? key(cal) : lists.version(id)),
      calendar: async () => ({ checked: clock.now(), events: cal, complete: true }),
      list: lists.port.rows,
      save: async (ref, id) => {
        world.db.add("saved", id, { ref })
        return id
      },
      display: async (ref, device, id) => {
        world.db.add("display", id, { ref, device })
        return id
      },
    },
    alarms: {
      schedule: async (a, s, previous) => {
        s.throwIfAborted()
        world.db.tx(() => {
          if (previous) {
            requireThat(key(previous) === key(world.db.get("alarm", previous.id)), "conflict")
            world.db.remove("alarm", previous.id)
          }
          world.db.add("alarm", a.id, a, { due: a.at })
        })
      },
      inspect: async (id) => world.db.get<AlarmRequest>("alarm", id),
      cancel: async (id) => {
        world.db.remove("alarm", id)
      },
    },
    analyze: async (question, files) => {
      const file = files[0]
      if (file.type !== "text/plain")
        return {
          text:
            "I verified " +
            file.name +
            " (" +
            file.bytes.length +
            " bytes). Visual analysis is off in this fixture.",
          failed: true,
        }
      const body = safeText(file)
      if (!body) return { text: "I couldn’t read the file or it contained protected material.", failed: true }
      if (
        files.length > 1 ||
        body.length > 1750 ||
        /\b(?:summari[sz]e|summary|compare|translate|rewrite|analy[sz]e|explain|how|why)\b/i.test(question) ||
        (file.original && question && !/^(?:read|show|what (?:does|is))\b/i.test(question))
      )
        return {
          text: "I can extract the original text here. For a document question, open npm run chat and attach a short passage or a PDF page.",
          private: true,
          failed: true,
        }
      return { text: body, private: true }
    },
  })
  return {
    install,
    reports,
    app: install.runtime,
    provider,
    memory,
    store,
    world,
    cal,
    clock,
    close: () => {
      store.close()
      world.close()
    },
    view: (device: string, details: Record<string, string>) =>
      install.selections.show(settings.profile.principalRef, {
        ref: key(device, clock.now(), details),
        device,
        kind: "view",
        label: "Current view",
        source: "glasses",
        revision: 1,
        at: clock.now(),
        expires: clock.now() + minute,
        details,
      }),
  }
}
