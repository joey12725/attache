import { activity, recurring, type ActivityPort, type Entry } from "../adapters/activity.ts"
import { currency, display, minor } from "../adapters/funds.ts"
import type { PersonalRecords } from "../adapters/personal.ts"
import { privateReading, transient } from "../core/private-read.ts"
import { isVoice } from "../core/inbox.ts"
import type { Context } from "../core/runtime.ts"
import type { Outcome } from "../core/types.ts"
import { bounded, day, minute, requireThat, sensitive } from "../core/util.ts"

const statements =
  /^(?:can i see|(?:can you )?(?:please )?(?:show(?: me)?|check|list|read(?: me)?)|what(?:'s| is| are)) (?:all )?(?:my |our |the )?(?:current )?(?:bank |bank account |account |simplefin )?balances?(?: right now| today)?$/i
const charges =
  /^(?:(?:can i see|(?:can you )?(?:please )?(?:list|show(?: me)?|check|review)|what(?:'s| are)) (?:my |our |the )?(?:(pending|latest|recent|posted) )?(?:bank |card |simplefin )?(charges|transactions|payments)|what have i paid for recently)$/i
const repeating =
  /^(?:(?:can you )?(?:please )?(?:list|show(?: me)?|check|review|look (?:for|at)|find) (?:my |our |the |any )?(?:recurring (?:payments|charges|transactions)|(?:monthly )?subscriptions)|what (?:subscriptions|recurring charges|recurring payments) (?:do i have|do i pay for|am i (?:still )?paying for)|(?:did|have) any of my subscriptions (?:go|gone) up)$/i
const privateFailure = (text: string): Outcome => ({ text, private: true, failed: true })
const accountLabel = (value: unknown) =>
  typeof value === "string" && !sensitive(value) && /^[\p{L}\p{N} .&’'…-]{1,72}$/u.test(value)
    ? value
    : "Account"
const codeDate = (zone: string, detail: boolean) =>
  new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    month: "short",
    day: "numeric",
    ...(detail ? { hour: "numeric", minute: "2-digit", timeZoneName: "short" } : {}),
  })
async function balances(ctx: Context, records: PersonalRecords): Promise<Outcome> {
  const data = await bounded(3500, (s) => records.read({ source: "balances", limit: 50 }, s), ctx.signal)
  const result = data.rows,
    now = ctx.runtime.store.clock.now(),
    zone = ctx.runtime.settings.profile.timeZone
  if (
    data.state !== "fresh" ||
    !result.length ||
    result.some((r) => r.observed + day <= now || r.observed > now)
  )
    return privateFailure("I couldn’t verify a current balance for every returned account.")
  privateReading(ctx, Math.min(...result.map((r) => r.observed + day)))
  const stamp = codeDate(zone, true)
  const lines = result.map((row) => {
    const fields = row.values,
      code = currency.parse(fields.currency)
    const label = accountLabel(fields.account_name)
    return (
      label + " · " + display(minor(String(fields.balance), code), code) + " · " + stamp.format(row.observed)
    )
  })
  return {
    text: [
      "Reported balances from SimpleFIN",
      ...lines,
      "For cleared funds in selected deposit accounts, ask “How much cash do I have?”",
    ].join("\n"),
    private: true,
    evidence: result.map((r) => r.ref),
  }
}

function show(r: Entry, dt: Intl.DateTimeFormat) {
  return (
    (r.approximate ? "About " : "") +
    dt.format(r.date) +
    " · " +
    (r.payee ?? "Unlabeled") +
    " · " +
    display(r.minor, r.currency) +
    " · " +
    r.state
  )
}
export async function financeTurn(
  ctx: Context,
  records?: PersonalRecords,
  fixture?: ActivityPort,
): Promise<Outcome | undefined> {
  const text = ctx.run.text
    .trim()
    .replaceAll("’", "'")
    .replace(/[.!?]+$/, "")
  const list = charges.exec(text),
    subscriptions = repeating.test(text),
    accounts = statements.test(text)
  if (!list && !subscriptions && !accounts) return
  const { runtime, turn } = ctx
  if (turn.audience !== "owner" || !turn.direct || turn.actor !== runtime.settings.profile.principalRef) {
    transient(ctx)
    return privateFailure("I can check those records in a private conversation.")
  }
  privateReading(ctx)
  if (isVoice(turn.source)) {
    const live = runtime.inbox.current(ctx.fence)!
    live.payload = { ...live.payload, privateDelivery: true }
    runtime.inbox.save(live)
  }
  if (accounts)
    return records?.config.sources.includes("balances")
      ? balances(ctx, records)
      : privateFailure("I don’t have a verified account balance source here.")
  const read = records?.config.sources.includes("transactions")
    ? activity(records.reader, records.clock)
    : fixture
  if (!read) return privateFailure("I don’t have a verified transaction source here.")
  const report = await bounded(4000, read, ctx.signal)
  const now = runtime.store.clock.now(),
    zone = runtime.settings.profile.timeZone,
    stamp = codeDate(zone, false)
  requireThat(
    report.through <= now && now - report.through < 5 * minute && report.from === report.through - 120 * day,
    "partial",
  )
  const first = read === fixture ? "Sample only · " : ""
  if (subscriptions) {
    if (report.partial)
      return privateFailure(
        "The transaction history is incomplete. I can’t verify a recurring pattern from it.",
      )
    const increases = /^(?:did|have) any of my subscriptions/i.test(text)
    const candidates = recurring(report, zone).filter((row) => !increases || row.change > 0),
      top = candidates.slice(0, 15)
    const rows = top.map(({ interval, latest, prior, change, entries }) => {
      const current = display(-latest.minor, latest.currency)
      const note = change ? "was " + display(prior, latest.currency) + ", latest " + current : current
      return (
        latest.payee +
        " · " +
        interval +
        " · " +
        note +
        " · " +
        entries.length +
        " posted, latest " +
        stamp.format(latest.posted)
      )
    })
    const more = candidates.length > top.length ? "Showing 15 of " + candidates.length + ". " : ""
    const through = report.rows.length ? stamp.format(report.rows[0].date) : undefined
    const coverage = through
      ? "Newest transaction " + through + "."
      : "No matching transactions were returned."
    const summary = increases
      ? rows.length
        ? "Possible price increases in recurring charges"
        : "I couldn’t verify an increase in a regular weekly or monthly charge over the last 120 days."
      : rows.length
        ? "Possible recurring charges over the last 120 days"
        : "I couldn’t verify a regular monthly or weekly charge in the last 120 days."
    return {
      text: [
        first + summary,
        ...rows,
        more + coverage + (rows.length ? " These patterns don’t confirm an active subscription." : ""),
      ].join("\n"),
      evidence: top.flatMap((m) => m.entries.map((e) => e.ref)),
      private: true,
    }
  }
  const match = list?.[1]?.toLowerCase(),
    debits = list?.[2]?.toLowerCase() !== "transactions"
  const current = report.rows.filter(
    (r) =>
      (!debits || r.minor < 0) && (!match || !["posted", "pending"].includes(match) || r.state === match),
  )
  const selected = current.slice(0, 10)
  const note = report.partial ? "Coverage is incomplete." : "From the last 120 days of available records."
  return {
    text:
      first +
      [
        ...selected.map((r) => show(r, stamp)),
        selected.length ? note : "I couldn’t find matching entries. " + note,
      ].join("\n"),
    private: true,
    evidence: selected.map((e) => e.ref),
  }
}
