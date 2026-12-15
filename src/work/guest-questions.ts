import { describeMeasure, measure, spokenNumber } from "../core/measurements.ts"
import type { guestList } from "../tools/daily.ts"
import { scaleUnits } from "../tools/quantities.ts"

type Row = Awaited<ReturnType<typeof guestList>>[number]
type Choice = "food" | "drink" | "exchange"
type Kind = Choice | "all" | "count" | "open" | "unanswered" | "maybe" | "no" | "extras" | "choices" | "scale"
type Question = { kind: Kind; event?: string; missing?: boolean; portion?: (n: number) => string }
const fields: Record<Choice, string> = { food: "Food", drink: "Drinks", exchange: "Gift exchange" }
const keys = Object.keys(fields) as Choice[]
const clean = (s: string) => s.trim().toLowerCase().replaceAll("’", "'").replace(/\s+/g, " ")

// Admit one explicit portion for each confirmed attendee. Don't infer a
// serving, extrapolate a guest's choices to their party, or create an order.
function portions(q: string) {
  const m =
    /^(?:how many ([a-z-]+)(?: do (?:i|we) need)? if (?:i|we) (?:plan(?: on)?|allow|serve|buy) |(?:how about |what about |plan (?:on )?|at )?)(.{1,42}) (?:per (?:guest|person)|for each (?:guest|person))$/.exec(
      q,
    )
  if (!m) return
  const portion = spokenNumber(m[2])
  const part = m[1] && /^\d+$/.test(portion) ? portion + " " + m[1] : portion
  const pieces =
    /^([1-9]\d{0,3}) (tacos?|tortillas?|plates?|forks?|spoons?|napkins?|chairs?|slices?|sandwich(?:es)?|burgers?|hot dogs?|buns?|cookies?|brownies?|muffins?|cupcakes?|pizzas?|wings?|tamales?|bottles?|cans?|drinks?|sodas?|waters?|snacks?|rolls?|bags?|portions?|servings?)$/.exec(
      part,
    )
  const plural = (s: string) => (s.endsWith("s") ? s : s === "sandwich" ? "sandwiches" : s + "s")
  if (pieces) {
    if (m[1] && plural(m[1]) !== plural(pieces[2])) return
    const perGroup = Number(pieces[1])
    return (groups: number) => {
      const { total } = scaleUnits({ groups, perGroup })
      return (
        total +
        " " +
        (total === 1
          ? plural(pieces[2])
              .replace(/sandwiches$/, "sandwich")
              .replace(/s$/, "")
          : plural(pieces[2])) +
        " (" +
        groups +
        " × " +
        perGroup +
        ")"
      )
    }
  }
  if (m[1] || !/^[a-z\d .\/½⅓⅔¼¾⅛⅜⅝⅞-]+$/.test(part)) return
  const single = measure(part + " per guest for 1")
  if (
    !single?.portions ||
    single.base <= 0 ||
    !["l", "ml", "qt", "gal", "pt", "cup", "fl oz", "tbsp", "tsp", "kg", "lb", "oz", "g"].includes(
      single.unit,
    )
  )
    return
  return (n: number) =>
    describeMeasure({ ...single, base: single.base * n, portions: n }) +
    " (" +
    n +
    " × " +
    describeMeasure(single).replace(/ \(\d+ US tbsp\)$/, "") +
    ")"
}

function topic(text: string): Question | undefined {
  const q = clean(text)
  if (
    /^(?:(?:show|check|update|review|summarize|pull)(?: me)? (?:the |my )?)?(?:guest list|rsvps?|guest replies)$|^who(?:'s| is) coming$/.test(
      q,
    )
  )
    return { kind: "all" }
  if (
    /^(?:(?:what(?:'s| is) (?:our |the |my )?)?(?:confirmed |current )?head ?count|how many(?:(?: people| guests)? (?:are coming|are confirmed|have said yes|said yes|do we have|should (?:i|we) (?:plan|cook) for))?)$/.test(
      q,
    )
  )
    return { kind: "count" }
  if (
    /^(?:who (?:still )?(?:hasn't|has not) (?:answered|replied|responded|rsvp'd|rsvped)(?: yet)?|who (?:are we|am i) (?:still )?waiting (?:on|for)|which rsvps? (?:are|is) (?:still )?open|who(?:'s| is) (?:still )?(?:outstanding|unconfirmed))$/.test(
      q,
    )
  )
    return { kind: /hasn't|has not/.test(q) ? "unanswered" : "open" }
  if (/^who(?:(?:'s| is) (?:still )?(?:a )?maybe| (?:said|answered) maybe)$/.test(q)) return { kind: "maybe" }
  if (/^who (?:declined|said no|isn't coming)$/.test(q)) return { kind: "no" }
  if (
    /^(?:(?:and |(?:what|how) about )?(?:the )?(?:plus[ -]?ones?|\+1s?)|who(?:'s bringing| is bringing| has| is taking) (?:a |their )?(?:plus[ -]?ones?|\+1s?|guests?))$/.test(
      q,
    )
  )
    return { kind: "extras" }
  if (/^(?:who(?:'s| is) bringing what|what (?:is everyone|are people) bringing)$/.test(q))
    return { kind: "choices" }
  if (/^who(?:'s| is) (?:doing|in|joining|participating in) (?:the )?(?:gift )?exchange$/.test(q))
    return { kind: "exchange" }
  const choice =
    /^(?:(?:and |(?:what|how) about |who(?:'s| is) bringing |who picked |show (?:me )?)?(?:the )?|(?:who(?:'s| is) (?:still )?missing |who (?:still )?hasn't (?:picked|chosen) )(?:a )?)(food|drinks?|(?:gift )?exchange)(?: choices?)?$/.exec(
      q,
    )
  if (choice)
    return {
      kind: choice[1] === "food" ? "food" : choice[1].startsWith("drink") ? "drink" : "exchange",
      missing: /\b(?:missing|hasn't)\b/.test(q),
    }
  const portion = portions(q)
  if (portion) return { kind: "scale", portion }
}

export function guestQuestion(input: string): Question | undefined {
  if (input.length > 240 || /[\n\r]/.test(input)) return
  const text = input
    .trim()
    .replace(/[?.!]+$/, "")
    .replace(/^(?:(?:can|could|would) you )?(?:please )?/i, "")
    .replace(/,? please$/i, "")
  const just = topic(text)
  if (just) return just
  // The preposition in "plan for" belongs to the question, not a name.
  for (const cut of text.matchAll(/ (?:for|at|to) /gi)) {
    const ask = topic(text.slice(0, cut.index))
    const event = text.slice(cut.index + cut[0].length).trim()
    if (ask && event && event.length <= 100 && clean(text.slice(0, cut.index)) !== "how many")
      return { ...ask, event }
  }
}

export function renderGuests(title: string, list: Row[], missing: Set<string>, ask: Question) {
  const yes = list.filter((g) => g.rsvp === "yes" && !missing.has(g.id))
  const extra = yes.reduce((sum, g) => sum + (g.plusOnes ?? 0), 0)
  const total = yes.length + extra
  const pending = list.filter((g) => !g.rsvp || g.rsvp === "maybe" || missing.has(g.id))
  const unknown = yes.filter((g) => g.plusOnes === undefined)
  const floor = pending.length > 0 || unknown.length > 0
  const summary =
    title +
    " · " +
    (floor ? "At least " : "") +
    total +
    " confirmed" +
    (pending.length ? " · " + pending.length + " RSVP" + (pending.length === 1 ? "" : "s") + " open" : "") +
    (missing.size ? " · " + missing.size + " unverified" : "")
  const status = (g: Row) =>
    missing.has(g.id) ? "couldn’t verify the reply" : g.rsvp === "no" ? "declined" : (g.rsvp ?? "RSVP open")
  const label = (g: Row) =>
    list.some((x) => x !== g && clean(g.label) === clean(x.label))
      ? g.label + " (row " + (list.indexOf(g) + 1) + ")"
      : g.label
  const count =
    yes.length +
    " yes " +
    (yes.length === 1 ? "reply" : "replies") +
    " and " +
    extra +
    " plus-one" +
    (extra === 1 ? "" : "s") +
    "." +
    (unknown.length
      ? " Still missing " + unknown.length + " plus-one " + (unknown.length === 1 ? "count." : "counts.")
      : "")
  const lines = (rows: Row[], details: (g: Row) => string, empty: string) =>
    [summary, ...(rows.length ? rows.map((g) => label(g) + " — " + details(g)) : [empty])].join("\n")
  switch (ask.kind) {
    case "all":
      return lines(
        list,
        (g) =>
          missing.has(g.id) || g.rsvp === "no"
            ? status(g)
            : [
                status(g),
                g.plusOnes === undefined ? "guests ?" : "+" + g.plusOnes,
                ...keys.map((k) => k + " " + (g[k] ?? "?")),
              ].join(" · "),
        "",
      )
    case "count":
      return [summary, count].join("\n")
    case "scale":
      return [
        summary,
        total
          ? "For the confirmed guests, " + ask.portion!(total) + "."
          : "No verified servings to count yet.",
        count,
      ].join("\n")
    case "unanswered":
      return lines(
        pending.filter((g) => g.rsvp !== "maybe"),
        (g) => (missing.has(g.id) ? status(g) : "no RSVP recorded"),
        "Everyone has replied.",
      )
    case "open":
      return lines(pending, status, "Every RSVP is in.")
    case "maybe":
      return lines(
        pending.filter((g) => g.rsvp === "maybe" && !missing.has(g.id)),
        status,
        "No verified maybes.",
      )
    case "no":
      return lines(
        list.filter((g) => g.rsvp === "no" && !missing.has(g.id)),
        status,
        "No verified declines.",
      )
    case "extras":
      return lines(
        yes.filter((g) => g.plusOnes !== 0),
        (g) => (g.plusOnes === undefined ? "count missing" : "+" + g.plusOnes),
        "No confirmed plus-ones.",
      )
    default: {
      const selected = ask.kind === "choices" ? (["food", "drink"] as const) : [ask.kind]
      const rows = yes.filter((g) => !ask.missing || selected.some((k) => g[k] === undefined))
      const label = selected.map((k) => fields[k].toLowerCase()).join(" and ")
      return lines(
        rows,
        (g) => selected.map((k) => fields[k] + " · " + (g[k] ?? "no choice recorded")).join(" · "),
        yes.length ? "Every yes reply includes a " + label + " choice." : "No confirmed replies yet.",
      )
    }
  }
}
