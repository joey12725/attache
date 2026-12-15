import type { fixture } from "./app.ts"
import { day, minute, requireThat } from "../core/util.ts"
import { Interchange } from "../ops/interchange.ts"
import type { Composio } from "../adapters/communication.ts"

// Three fictional producers, each of which knows only its own records.
export function companyExample(f: ReturnType<typeof fixture>) {
  const { install, store, cal, app, world } = f
  requireThat(install.wiring.isFixture, "auth")
  const now = f.clock.now()
  const api = new Interchange(store, {} as Composio, {}, app.settings.profile.timeZone).bind(install)
  const post = (name: string, entries: unknown[], cursor = "first", previous?: string) =>
    api(
      "/v1/discovery/delta",
      { cursor, previous, entries },
      { id: "sample." + name, environment: "private", project: "radar." + name, role: "source" },
    )
  const at = { known: now, observed: now, rev: 1, expires: now + day }
  const wish = {
    ...at,
    kind: "interest",
    ref: "comment",
    observed: now - 60 * day,
    person: "a14",
    display: "Robin",
    item: "station",
    origin: "direct",
    identity: "verified",
    intent: "wants",
  }
  const stock = {
    ...at,
    kind: "inventory",
    ref: "cabinet",
    item: "station",
    display: "Moon Station",
    action: "play",
    status: "on-site",
    venue: "v12",
    place: "Cedar Hall",
    centsEach: 200,
    walkInForTwo: true,
    opens: now - minute,
    closes: now + 60 * minute,
    minutes: 15,
  }
  const window = {
    ...at,
    kind: "availability",
    ref: "together",
    person: "a14",
    account: "secondary",
    event: "next",
    state: "confirmed",
    withOwner: true,
    start: now,
    until: now + 45 * minute,
    relationship: "clear",
  }
  const alternate = {
    wish: { ...wish, ref: "exhibit", person: "b32", display: "Erin", item: "maps" },
    stock: {
      ...stock,
      ref: "wall",
      item: "maps",
      display: "Night Maps",
      action: "see",
      venue: "v59",
      place: "Courtyard Press",
      centsEach: 500,
    },
    window: { ...window, ref: "visit", person: "b32" },
  }
  const launch = async (another = false) => {
    // The owner and a friend are already together. The next appointment
    // is in 45 minutes and there are no other holds on the calendar.
    const event = cal.find((x) => x.id === "next")!
    event.title = "Workshop"
    cal.splice(0, cal.length, event)
    world.db.put("environment", "initial-calendar", cal)
    await post("interests", another ? [wish, alternate.wish] : [wish])
    await post("venues", another ? [stock, alternate.stock] : [stock])
    await post("company", another ? [window, alternate.window] : [window])
  }
  const ask = (question = "What could we do before the workshop?") => app.receive(world.turn(question))
  return { now, post, wish, stock, window, alternate, launch, ask }
}
