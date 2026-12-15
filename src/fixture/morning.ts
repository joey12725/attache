import { localSource } from "./sources.ts"
import type { Brief } from "../../spec/contracts.ts"
import { dateAt, day, hour, instant, key, minute, offsetDate, sha } from "../core/util.ts"
import { type Assembly, type Feed, type Section, type Story } from "../reports/compiler.ts"
import type { Contact } from "../reports/contacts.ts"
import type { ReportPorts, TV } from "../reports/output.ts"
import type { Store } from "../core/store.ts"

export function people(at: number, count = 32): Contact[] {
  return Array.from({ length: count }, (_, i) => {
    const label = ["Quinn", "Rae", "Avery", "Kai", "Zoe", "Mel", "Ben", "Alex"][i % 8],
      circle = ["friends", "studio", "walks", "family", "music"][i % 5]
    return {
      id: "contact-" + i,
      label,
      circle,
      checked: at,
      ref: "relationship-" + i,
      resolved: true,
      tier: i % 4 === 0 ? "family" : "close",
      exchanges: Array.from({ length: 14 }, (_, k) => ({
        at: at - (90 + 28 * k + i) * day,
        direction: "together",
        groupSize: 3,
        ref: "activity-" + i + "-" + k,
      })),
      reason:
        "The print studio has another block printing night coming up. You both kept the linocuts from the last one.",
      draft:
        "hey, did you ever use that little press again? there’s another print night next week if you’re down",
    }
  })
}
export function exampleInputs(at: number, zone = "America/Menominee"): Assembly {
  const date = dateAt(at, zone),
    entries: Story[] = [],
    feeds: Feed[] = []
  function story(source: string, section: Section, card: string, short: string, extra: Partial<Story> = {}) {
    const ref = key(source, date, entries.length)
    if (!feeds.some((f) => f.id === source))
      feeds.push({
        id: source,
        section,
        label: source,
        checked: at,
        asOf: at,
        maxAge: day,
        state: "fresh",
        cursor: date,
      })
    const shared = ["news", "events"].includes(section)
    entries.push({
      source,
      ref,
      section,
      card,
      short,
      shared,
      observed: at - minute,
      known: at,
      priority: 100 - entries.length,
      rev: 1,
      subject: ref,
      facts: { ref },
      identityVerified: true,
      ...extra,
    })
  }
  const url = (n: string) => ["http://127.0.0.1:7437/sample/" + date + "/" + n]
  story(
    "changes",
    "headline",
    "The print shop moved pickup to noon. You can still make dinner without the extra drive.",
    "Print pickup moved to noon. One trip still works.",
  )
  story(
    "weather",
    "today",
    "Clear and cool this morning, with a high of 71. The wind picks up after three. If you’re setting the table outside, put the heavy linen over the paper runner and leave the candles inside until dinner.",
    "Clear, 71° high. Wind after 3.",
    { kind: "weather" },
  )
  story(
    "calendar",
    "today",
    "The project call now ends at 11:20. Leave by 11:35 for the print shop, then use the south entrance at the market. The new pickup time gives you about twenty minutes to spare before lunch.",
    "Call ends at 11:20. Leave by 11:35 for pickup.",
    { kind: "calendar" },
  )
  story(
    "chat",
    "loose-ends",
    "Quinn needs a head count before the bakery closes at four. Six people confirmed in the group. One more is waiting on a shift change, so the small loaf is enough only if that last seat stays empty.",
    "Quinn needs the count by 4. Six confirmed, one tentative.",
    { kind: "ask", groupSize: 5, deadline: at + 10 * hour },
  )
  story(
    "wave",
    "loose-ends",
    "You told the studio you’d bring back the cutting mat on the next pickup. It fits under the flat pack, and the shop can take it at the same counter as the prints.",
    "Take the cutting mat back at noon.",
    { kind: "promise" },
  )
  story(
    "mail",
    "loose-ends",
    "The makerspace needs the final drawing by Thursday evening to fit it into the weekend cutting session. The last version in the shared folder still has the old hinge spacing.",
    "Updated hinge drawing due Thursday evening.",
    { kind: "ask" },
  )
  story(
    "news",
    "news",
    "A new passenger rail agreement keeps the overnight connection in the winter timetable. The first morning service will leave forty minutes later.",
    "Overnight rail connection retained.",
    { kind: "ground", news: { desk: "national", verified: at, contributors: 112 }, links: url("rail") },
  )
  story(
    "technology",
    "news",
    "The new calendar export keeps original time zones on recurring events. That removes a manual step from the travel report, once the importer supports it.",
    "Calendar exports retain original time zones.",
    {
      news: { desk: "stack", verified: at, impact: "Fewer manual travel corrections" },
      links: url("calendar"),
    },
  )
  story(
    "local",
    "news",
    "The riverside footbridge reopened this morning. The market is a ten-minute walk from the studio again, along the shaded path.",
    "The riverside footbridge is open.",
    { news: { desk: "local", verified: at }, links: url("footbridge") },
  )
  const events = [
    [
      "Courtyard Press",
      "$12",
      "Make a two-color print to take home. Bring a simple sketch or use the studio’s carved blocks. All of the ink and paper are included.",
      "print",
    ],
    [
      "Eastside Listening Room",
      "Free",
      "The trio is doing an early acoustic set. The room only seats forty, and the café next door stays open for another hour after the last song.",
      "jazz",
    ],
    [
      "Garden Pavilion",
      "$8",
      "The evening walk ends at the observatory in time for the first telescope session. It is a short loop, with parking at the trailhead and no special gear required.",
      "garden",
    ],
  ]
  events.forEach(([venue, price, fit, slug], i) => {
    const when = instant(offsetDate(date, 2 + i), "18:00", zone)
    const label = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      weekday: "short",
      month: "short",
      day: "numeric",
    }).format(when)
    story(
      "listings",
      "events",
      label + " at 6 pm · " + venue + " · " + price + ". " + fit,
      label + " · 6 pm · " + venue + " · " + price,
      {
        kind: "event",
        links: url(slug),
        event: {
          title: ["Two-color print workshop", "Acoustic trio", "Night garden walk"][i],
          end: when + 90 * minute,
          doors: i === 1 ? when - 30 * minute : undefined,
          venue,
          price,
          fit,
          at: when,
          checked: at,
          radar: at,
          city: "Riverton",
        },
      },
    )
  })
  story(
    "plane",
    "made",
    "The printable place cards are ready, with a spare row for changes.",
    "Printable place cards with spare blanks.",
    { links: url("cards") },
  )
  story(
    "videos",
    "odds",
    "The studio has a short guide to adding a second color without losing registration. You can try it on screen. Line up the two marks to see how a stop keeps the sheet in place between passes.",
    "Try lining up the two-color print.",
    { kind: "video", links: url("tour") },
  )
  story(
    "kitchen",
    "odds",
    "The market will take back the glass jars from last week’s order. Bring the lids too. The return counter is next to the south entrance, so you can drop them off before buying anything.",
    "Market jar returns are at the south entrance.",
  )
  story(
    "books",
    "odds",
    "Your library hold is available for two more days. The audiobook runs a little over five hours, and the opening chapter fits the drive to the print shop without starting the next one.",
    "Two days left on the audiobook hold.",
  )
  return {
    through: at,
    from: at - day,
    feeds,
    entries,
    contacts: people(at),
    holdsReconciled: true,
    watcher: {
      at: at - 2 * minute,
      fresh: 18,
      total: 19,
      exceptions: [{ name: "Venue radar", since: at - 2 * hour }],
      repairs: 1,
    },
  }
}
export class FixtureTV implements TV {
  store: Store
  stuck = false
  missingAudio = false
  offline = false
  renders = 0
  starts = 0
  alarms = 0
  position = 0
  active = ""
  audience: "owner" | "shared" = "owner"
  constructor(store: Store) {
    this.store = store
  }
  async prepare(brief: Brief, links: string[]) {
    this.renders++
    if (this.offline) throw Error()
    this.store.put("video", brief.id, {
      id: brief.id,
      digest: sha(JSON.stringify(brief)),
      audio: !this.missingAudio,
      video: true,
      cards: links.length,
      target: "bedroom",
      audience: this.audience,
    })
  }
  async inspect(id: string) {
    if (this.offline) throw Error()
    return this.store.get<{
      id: string
      digest: string
      audio: boolean
      video: boolean
      cards: number
      target: string
      audience: "owner" | "shared"
    }>("video", id)
  }
  async play(id: string) {
    this.starts++
    this.active = id
  }
  async observe(target: string) {
    this.position++
    return {
      id: this.active,
      state: this.active ? ("playing" as const) : ("stopped" as const),
      position: this.stuck ? 0 : this.position,
      at: this.store.clock.now() + this.position,
      target,
    }
  }
  async fallback(date: string) {
    this.alarms++
    return { date, alarm: key("clock", date), ringing: true }
  }
}
export function fixtureReport(db: Store): ReportPorts & { tv: FixtureTV } {
  return {
    target: "bedroom",
    tv: new FixtureTV(db),
    gather: async (q) => exampleInputs(q.through),
    writers: [async (b) => b.items.map((i) => ({ key: i.key, spoken: i.spoken }))],
    checkLink: async (url) => !!localSource(url),
  }
}
