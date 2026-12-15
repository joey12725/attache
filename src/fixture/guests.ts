import { day, key } from "../core/util.ts"
import type { GuestPort } from "../work/guests.ts"
import type { GuestReply } from "../tools/daily.ts"
import type { Store } from "../core/store.ts"

const guests = ["Quinn", "Quinn", "Jun", "Avery", "Cameron", "Robin"].map((label, i) => ({
  label,
  person: "sample-" + i,
  replies: [],
}))
const replies: Partial<GuestReply>[] = [
  { rsvp: "yes", plusOnes: 2, food: "chips", drink: "sparkling water", exchange: "in" },
  { rsvp: "maybe" },
  { rsvp: "yes", plusOnes: 0, drink: "iced tea", exchange: "out" },
  { rsvp: "no" },
  {},
  { rsvp: "yes", plusOnes: 0, food: "salsa", exchange: "in" },
]

// The fictional event retains its identity across a restart. No personal
// address book is needed, and the simulation never sends an invitation.
export function fixtureGuests(db: Store): GuestPort {
  return {
    async events(_signal, now) {
      let since = db.get<number>("sample", "open-studio")
      if (since === undefined || since > now || now - since > 30 * day) {
        since = now - day
        db.put("sample", "open-studio", since)
      }
      return [
        {
          id: "studio",
          title: "Open Studio",
          since,
          known: since,
          checked: now,
          expires: now + day,
          complete: true,
          guests,
        },
      ]
    },
    async replies(event, member) {
      const i = guests.findIndex((g) => g.person === member.person)
      if (!replies[i]?.rsvp) return []
      return [
        {
          id: member.person,
          event: event.id,
          at: event.since,
          confirmed: true,
          ref: key("sample", i, replies[i]),
          ...replies[i],
        },
      ]
    },
  }
}
