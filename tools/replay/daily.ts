import { day, minute, hour } from "../../src/core/util.ts"
import { validate, type InputRow } from "./timeline.ts"

// Everything here is a timestamped public stimulus to the simulated world.
// Neither row names nor the separate destination checks are assistant inputs.
const start = Date.parse("2026-12-14T15:00:00Z")
type Owner = Extract<InputRow, { kind: "owner" }>
const say = (
  delay: number,
  name: string,
  text: string,
  conversation = "morning",
  purpose: Owner["purpose"] = "request",
): Owner => ({ kind: "owner", at: start + delay, name, conversation, purpose, text })
const pickup = (delay: number, title: string, place: string, at: number): InputRow => ({
  kind: "appointment",
  track: "pickup",
  at: start + delay,
  title,
  place,
  start: start + at,
  end: start + at + 30 * minute,
  confirmed: true,
})
const arrival = (delay: number, state: "importing" | "available"): InputRow => ({
  kind: "library",
  at: start + day + delay,
  item: { kind: "audio", title: "Tin Birds", author: "L. Lee" },
  state,
})
export function dailyWeek() {
  const rows: InputRow[] = [
    say(0, "deck", "What’s on deck?"),
    say(3000, "where", "Where is it?"),
    say(6000, "route", "When should I leave for it?"),
    say(9000, "early", "Can I make it if I leave in twenty minutes?"),
    say(12000, "late", "What if I wait another ten?"),
    say(15000, "go", "Remind me when to leave."),
    say(18000, "pantry", "Check my grocery list fifteen minutes before my Design review."),
    say(21000, "home", "Remind me to bring things in when I get home."),
    say(24000, "list", "What reminders do I have?"),
    { kind: "restart", at: start + 26000 },
    say(30000, "stop", "Cancel the third reminder.", "morning", "change"),
    say(minute, "food", "Add coffee and eggs to my grocery list.", "shopping"),
    { kind: "retry", at: start + minute + 1000, source: "food" },
    say(minute + 4000, "bought", "Mark limes done on my grocery list.", "shopping"),
    say(2 * minute, "check-list", "What’s on my grocery list?", "shopping", "check-source"),
    { kind: "fault", service: "delivery", state: "lose-ack", at: start + 18 * minute - 1000 },
    { kind: "restart", at: start + 18 * minute + 15000 },
    pickup(40 * minute, "Photo pickup", "Riverside Studio", 2 * hour),
    say(41 * minute, "pickup-depart", "Remind me when to leave for my Photo pickup."),
    { kind: "restart", at: start + 45 * minute },
    pickup(65 * minute, "Photo handoff", "Cedar Hall", 150 * minute),
    say(67 * minute, "check-agenda", "Show my calendar today.", "morning", "check-source"),
    say(day, "request", "Request the audiobook Tin Birds by L. Lee", "audio"),
    say(day + 4000, "watch", "Let me know when it’s ready.", "audio"),
    { kind: "retry", at: start + day + 5000, source: "watch" },
    arrival(2 * minute, "importing"),
    { kind: "restart", at: start + day + 6 * minute },
    arrival(8 * minute, "available"),
    say(2 * day, "schedule", "Schedule game night tomorrow from 6 to 8 pm.", "friends"),
    say(2 * day + 4000, "move", "Move it half an hour earlier.", "friends", "change"),
    say(2 * day + 9000, "undo", "Take that off my calendar.", "friends", "change"),
    { kind: "retry", at: start + 2 * day + 10000, source: "undo" },
    say(3 * day, "weekend", "Any fun stuff going on this weekend?", "events"),
    say(3 * day + 3000, "cheaper", "Anything under $10?", "events", "information"),
    say(3 * day + 6000, "monday", "What about Monday evening instead?", "events", "change"),
    say(3 * day + 9000, "save", "Put it on my calendar.", "events", "permission"),
    { kind: "retry", at: start + 3 * day + 11000, source: "save" },
    say(5 * day + 11 * hour, "tonight", "Let me know when you see something free to do tonight.", "events"),
    { kind: "restart", at: start + 5 * day + 12 * hour },
    { kind: "clock", at: start + 7 * day },
  ]
  return validate(rows)
}
