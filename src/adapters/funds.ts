import { z } from "zod"
import { bounded, day, iso, key, minute, requireThat, sensitive, sha, type Clock } from "../core/util.ts"
import { privateReading, transient } from "../core/private-read.ts"
import type { Context } from "../core/runtime.ts"
import type { Outcome } from "../core/types.ts"
import { isVoice } from "../core/inbox.ts"
import type { Http } from "./http.ts"

const currencies = new Set(Intl.supportedValuesOf("currency"))
export const currency = z
  .string()
  .regex(/^[A-Z]{3}$/)
  .refine((code) => currencies.has(code))
const label = z
  .string()
  .trim()
  .min(2)
  .max(54)
  .refine((s) => !sensitive(s) && /^[\p{L}\p{N}][\p{L}\p{N} .&’'-]*$/u.test(s) && !/\d{3}/.test(s))
const source = z.string().regex(/^[a-f0-9]{64}$/)
const assignment = z
  .object({ source, label, currency, kind: z.enum(["checking", "savings", "deposit"]) })
  .strict()
export const cashAccounts = z
  .array(assignment)
  .min(1)
  .max(25)
  .refine(
    (rows) =>
      new Set(rows.map((r) => r.source)).size === rows.length &&
      new Set(rows.map((r) => r.label.toLowerCase())).size === rows.length,
  )
export type CashAccounts = z.infer<typeof cashAccounts>
const stamp = z.iso
  .datetime({ offset: true })
  .transform((v) => Date.parse(v))
  .pipe(z.int().positive())
const id = z.int().positive()
const identity = z.object({
  id,
  external_id: z.string().min(1).max(1024),
  version: id,
  ingested_at: stamp,
  name: z.string().max(500).nullable(),
  institution: z.string().max(500).nullable(),
  currency: z.string().max(1000).nullable(),
})
export const amount = z.string().regex(/^-?\d{1,13}(?:\.\d{1,12})?$/)
const numbers = z.object({
  id,
  version: id,
  ingested_at: stamp,
  observed: stamp,
  balance: amount,
  available: amount,
})
const mask = (s: string | null) =>
  s && !sensitive(s) && !/[<>\p{Cc}\p{Cf}]/u.test(s) ? s.replace(/\d{3,}/g, "…").slice(0, 72) : undefined
const unit = (code: string) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: code, currencyDisplay: "code" })
export function minor(value: string, code: string) {
  const digits = unit(code).resolvedOptions().maximumFractionDigits!
  const [whole, fraction = ""] = value.replace(/^-/, "").split(".")
  requireThat(!/[1-9]/.test(fraction.slice(digits)), "partial")
  const result =
    Number(whole + fraction.slice(0, digits).padEnd(digits, "0")) * (value.startsWith("-") ? -1 : 1)
  requireThat(Number.isSafeInteger(result) && Math.abs(result) < 1e14, "partial")
  return result
}
export const display = (value: number, code: string) => {
  const formatter = unit(code)
  return formatter
    .format(value / 10 ** formatter.resolvedOptions().maximumFractionDigits!)
    .replace(/\u00a0/g, " ")
}
type Deposit = { label: string; currency: string; minor: number; observed: number; ref: string }
export type Funds = { read: (signal: AbortSignal) => Promise<Deposit[]> }

// The selected version IDs never cross the adapter. Names are hints for a
// private operator review only. They cannot classify an account as cash.
export class Deposits implements Funds {
  reader: Http
  accounts: CashAccounts
  clock: Clock
  constructor(reader: Http, accounts: CashAccounts, clock: Clock) {
    this.reader = reader
    this.accounts = cashAccounts.parse(accounts)
    this.clock = clock
  }
  private static async directory(reader: Http, at: number, signal: AbortSignal) {
    const statement = `SELECT DISTINCT ON (external_id) id,external_id,version,ingested_at,
      fields->>'account_name' AS name,fields->>'org_name' AS institution,fields->>'currency' AS currency
      FROM api.message_versions WHERE channel='simplefin.accounts' AND ingested_at<='${iso(at)}'
      ORDER BY external_id,version DESC,ingested_at DESC,id DESC LIMIT 201`
    const data = await reader.json(
      "v1/sql",
      { signal, body: { statement, row_cap: 201 } },
      z.object({ rows: z.array(identity).max(200), truncated: z.literal(false).optional() }),
    )
    requireThat(
      new Set(data.rows.map((r) => r.external_id)).size === data.rows.length &&
        new Set(data.rows.map((r) => r.id)).size === data.rows.length &&
        data.rows.every((r) => r.ingested_at <= at),
      "partial",
    )
    return data.rows.map((r) => ({
      id: r.id,
      version: r.version,
      known: r.ingested_at,
      name: mask(r.name),
      institution: mask(r.institution),
      currency: currency.safeParse(r.currency).data,
      source: sha(JSON.stringify(["simplefin.accounts", r.external_id, r.name, r.institution, r.currency])),
    }))
  }
  static async inspect(reader: Http, at: number, signal: AbortSignal) {
    const records = await Deposits.directory(reader, at, signal)
    return records.map(({ name, institution, currency, source }) => ({ name, institution, currency, source }))
  }
  private async selection(cutoff: number, signal: AbortSignal) {
    const rows = await Deposits.directory(this.reader, cutoff, signal)
    return this.accounts.map((a) => {
      const match = rows.find((r) => r.source === a.source)
      requireThat(match && match.currency === a.currency, "conflict")
      return { ...match, label: a.label, currency: a.currency }
    })
  }
  async verify(signal: AbortSignal) {
    await this.selection(this.clock.now(), signal)
  }
  async read(signal: AbortSignal) {
    const cutoff = this.clock.now(),
      accounts = await this.selection(cutoff, signal)
    const statement = `SELECT id,version,ingested_at,fields->>'balance_date' AS observed,
      fields->>'balance' AS balance,fields->>'available_balance' AS available
      FROM api.message_versions AS v WHERE channel='simplefin.accounts' AND id IN (${accounts.map((r) => r.id).join(",")})
      AND ingested_at<='${iso(cutoff)}' AND NOT EXISTS (SELECT 1 FROM api.message_versions AS m
        WHERE m.channel=v.channel AND m.external_id=v.external_id AND m.version>v.version)`
    const data = await this.reader.json(
      "v1/sql",
      { signal, body: { statement, row_cap: accounts.length + 1 } },
      z.object({ rows: z.array(numbers).max(25), truncated: z.literal(false).optional() }),
    )
    requireThat(
      data.rows.length === accounts.length && new Set(data.rows.map((r) => r.id)).size === accounts.length,
      "partial",
    )
    return accounts.map((a) => {
      const row = data.rows.find((r) => r.id === a.id)
      requireThat(
        row && row.version === a.version && row.ingested_at === a.known && row.observed <= a.known,
        "partial",
      )
      const available = minor(row.available, a.currency)
      // Do not turn an unexplained excess, overdraft facility or line of
      // credit into a cash figure. Ask for a reconciled source instead.
      requireThat(available <= minor(row.balance, a.currency), "conflict")
      return {
        label: a.label,
        currency: a.currency,
        minor: available,
        observed: row.observed,
        ref: key(a.source, a.version, row.observed),
      }
    })
  }
}

const request =
  /^(?:(?:please )?(?:show|check|tell)(?: me)? (?:my |our |the )?(?:available cash|cash on hand|available funds|cash balances?)|what(?:'s| is| are) (?:my |our |the )?(?:available cash|cash on hand|available funds|cash balances?)|how much (?:cash|money) (?:do (?:i|we) (?:actually )?have(?: (?:available|in cash|on hand))?|is (?:actually )?available)|how much (?:available )?cash (?:have (?:i|we) got|is there))(?:(?: right)? now| today)?[.?!]*$/i
export async function cashTurn(
  ctx: Context,
  source?: Funds,
  simulation = false,
): Promise<Outcome | undefined> {
  if (!request.test(ctx.run.text.trim().replaceAll("’", "'"))) return
  const { runtime, turn } = ctx
  const blocked = (text: string): Outcome => ({ text, private: true, failed: true })
  if (!turn.direct || turn.audience !== "owner" || turn.actor !== runtime.settings.profile.principalRef) {
    transient(ctx)
    return blocked("I need a private conversation for balances.")
  }
  privateReading(ctx)
  if (!source)
    return blocked("I don’t have a verified set of cash accounts here. I can’t separate cash from credit.")
  if (isVoice(turn.source)) {
    const live = runtime.inbox.current(ctx.fence)!
    live.payload = { ...live.payload, privateDelivery: true }
    runtime.inbox.save(live)
  }
  const rows = await bounded(3000, (s) => source.read(s), ctx.signal).catch(() => undefined)
  const now = runtime.store.clock.now()
  if (!rows?.length || new Set(rows.map((r) => r.ref)).size !== rows.length)
    return blocked(
      "I couldn’t verify every selected account’s available balance. I’m leaving the total open.",
    )
  const oldest = Math.min(...rows.map((r) => r.observed))
  if (oldest <= now - day || rows.some((r) => r.observed > now))
    return blocked(
      "At least one selected account has an out-of-date balance. I don’t have a current cash total.",
    )
  privateReading(ctx, Math.min(oldest + day, now + 5 * minute))
  const totals = new Map<string, number>()
  for (const row of rows) {
    const sum = (totals.get(row.currency) ?? 0) + row.minor
    requireThat(
      Number.isSafeInteger(row.minor) && Number.isSafeInteger(sum) && Math.abs(sum) < 1e14,
      "partial",
    )
    totals.set(row.currency, sum)
  }
  const stamp = new Intl.DateTimeFormat("en-US", {
    timeZone: runtime.settings.profile.timeZone,
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  })
  const lines = [
    (simulation ? "Sample only · " : "") +
      [...totals].map(([code, n]) => display(n, code)).join(" and ") +
      " available across your selected cash accounts.",
    ...rows.map((r) => r.label + " · " + display(r.minor, r.currency) + " · " + stamp.format(r.observed)),
    "Excludes credit and money owed to you.",
  ]
  return { text: lines.join("\n"), private: true, evidence: rows.map((r) => r.ref) }
}
