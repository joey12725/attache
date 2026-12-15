import { z } from "zod"
import type { Composio } from "./communication.ts"
import type { Store } from "../core/store.ts"
import { iso, key, minute, requireThat } from "../core/util.ts"
import type { Plan } from "../work/plans.ts"

type Calendar = Composio["accounts"]["calendars"][number]
const time = z.object({ dateTime: z.string().regex(/(?:Z|[+-]\d\d:\d\d)$/), date: z.never().optional() })
const etag = z.string().regex(/^"[\w.-]{1,180}"$/)
const entry = z.object({
  id: z.string(),
  etag,
  status: z.literal("confirmed"),
  visibility: z.literal("private"),
  summary: z.string(),
  organizer: z.object({ self: z.literal(true) }),
  creator: z.object({ self: z.literal(true) }),
  attendees: z.array(z.never()).max(0).optional(),
  attendeesOmitted: z.literal(false).optional(),
  start: time,
  end: time,
  location: z.string().optional(),
  eventType: z.literal("default").optional(),
  recurrence: z.never().optional(),
  recurringEventId: z.never().optional(),
  locked: z.literal(false).optional(),
  conferenceData: z.never().optional(),
  hangoutLink: z.never().optional(),
  privateCopy: z.literal(false).optional(),
  description: z.literal("").optional(),
  attachments: z.array(z.never()).max(0).optional(),
  source: z.never().optional(),
  extendedProperties: z.never().optional(),
})
const fields = Object.keys(entry.shape).join(",")
const envelope = z.object({ status: z.int(), data: z.unknown() })
export function checkOwnedEvent(data: unknown, event: string, expected: Plan) {
  const r = entry.parse(data)
  requireThat(
    r.id === event &&
      expected.title === r.summary &&
      expected.place === r.location &&
      Date.parse(r.start.dateTime) === expected.start &&
      Date.parse(r.end.dateTime) === expected.end,
    "conflict",
  )
  return r.etag
}
export const stamp = (c: Composio, t: Calendar, event: string) =>
  key(c.api.base.href, c.accounts.identity, t.account, t.calendar, t.name, event)
export function rememberVersion(
  store: Store,
  client: Composio,
  t: Calendar,
  id: string,
  event: string,
  version: string,
) {
  if (
    !(client.accounts.conditionalMoves || client.accounts.conditionalRemovals) ||
    !etag.safeParse(version).success
  )
    return
  store.add(
    "calendar-owned",
    id,
    { stamp: stamp(client, t, event), version: key(version) },
    { due: store.clock.now() + 11 * minute },
  )
}

// Only this fixed Calendar event endpoint is available to this adapter. No
// user-supplied URL, arbitrary proxy, attendee list or replacement event body.
export function privateEvent(client: Composio) {
  const target = client.accounts.calendars.find((c) => c.role === "assistant")!
  requireThat(
    client.api.base.pathname.endsWith("/api/v3.1/") &&
      !/[/\\\p{Cc}]/u.test(target.calendar) &&
      ![".", ".."].includes(target.calendar),
    "auth",
  )
  const proxy = (
    event: string,
    signal: AbortSignal,
    write?: { tag: string; eligible: () => boolean } & (
      { method: "PATCH"; next: { start: number; end: number } } | { method: "DELETE" }
    ),
  ) => {
    if (write)
      requireThat(
        write.method === "PATCH" ? client.accounts.conditionalMoves : client.accounts.conditionalRemovals,
        "auth",
      )
    requireThat(/^[a-z0-9_-]{5,256}$/i.test(event), "auth")
    const endpoint =
      "https://www.googleapis.com/calendar/v3/calendars/" +
      encodeURIComponent(target.calendar) +
      "/events/" +
      encodeURIComponent(event)
    const parameters = write?.method === "DELETE" ? [] : [{ name: "fields", type: "query", value: fields }]
    if (write)
      parameters.push(
        { name: "If-Match", type: "header", value: etag.parse(write.tag) },
        { name: "sendUpdates", type: "query", value: "none" },
      )
    const datetime = (at: number) => ({ dateTime: iso(at), timeZone: target.zone })
    const body =
      write?.method === "PATCH"
        ? { start: datetime(write.next.start), end: datetime(write.next.end) }
        : undefined
    return client.api.json(
      "tools/execute/proxy",
      {
        signal,
        eligible: write?.eligible,
        body: {
          connected_account_id: target.account,
          user_id: client.accounts.identity,
          endpoint,
          method: write?.method ?? "GET",
          parameters,
          body,
        },
      },
      envelope,
    )
  }

  return { target, proxy }
}
export const calendarSlot = (target: Calendar, p: Pick<Plan, "start" | "end" | "title">) =>
  key(target.account, target.calendar, p.start, p.end, p.title.toLowerCase())
// A confirmed change frees exactly the original reservation. Another
// request for the same time may already hold its own reservation.
export function releaseSlot(store: Store, target: Calendar, previous: Plan, parent: string) {
  const slot = calendarSlot(target, previous)
  if (store.get("calendar-slot", slot) === parent) store.remove("calendar-slot", slot)
}
