import { cashAccounts } from "./funds.ts"
import { z } from "zod"
import { day, hour, iso, key, minute, requireThat, sensitive, type Clock } from "../core/util.ts"
import { Http } from "./http.ts"

// Select individual plugin fields. Account identifiers, geocoding inputs,
// address books, device payloads and raw bank statements stay at the source.
const txt = z
  .string()
  .trim()
  .min(1)
  .max(260)
  .refine((x) => !sensitive(x) && !/\p{Cc}/u.test(x))
const when = z.string().refine((x) => Number.isFinite(Date.parse(x)) && /(?:Z|[+-]\d\d:\d\d)$/.test(x))
const money = z.object({ currency: z.string().regex(/^[A-Z]{3}$/), account_name: txt })
const score = z.int().min(0).max(100)
const position = z.object({
  place_name: txt.nullish(),
  address: txt.nullish(),
  latitude: z.number().min(-90).max(90).nullish(),
  longitude: z.number().min(-180).max(180).nullish(),
})
const daily = z.object({ date: z.iso.date(), high_c: z.number(), low_c: z.number(), summary: txt.optional() })
const kinds = {
  balances: {
    channel: "simplefin.accounts",
    age: day,
    fields: money.extend({
      balance: z.number(),
      available_balance: z.number().nullish(),
      balance_date: when,
    }),
  },
  transactions: {
    channel: "simplefin.transactions",
    age: day,
    fields: money.extend({
      amount: z.number(),
      state: z.enum(["posted", "pending", "dropped"]),
      payee: txt.nullish(),
      description: txt.nullish(),
      posted_at: when.nullish(),
      transacted_at: when.nullish(),
    }),
  },
  readiness: {
    channel: "health.oura.daily",
    age: 36 * hour,
    fields: z.object({
      day: z.iso.date().nullish(),
      readiness_score: score.nullish(),
      sleep_score: score.nullish(),
      steps: z.int().nonnegative().nullish(),
    }),
  },
  sleep: {
    channel: "health.oura.sleep",
    age: 36 * hour,
    fields: z.object({
      day: z.iso.date().nullish(),
      main_sleep: z.boolean().nullish(),
      sleep_type: txt.nullish(),
      total_sleep_s: z.int().nonnegative(),
      readiness_score: score.nullish(),
    }),
  },
  weight: {
    channel: "health.weight",
    age: 7 * day,
    fields: z.object({ weight: z.number().positive(), weight_unit: z.enum(["lb", "kg"]) }),
  },
  visits: {
    channel: "location.history",
    age: 5 * minute,
    fields: position.extend({
      record_type: z.enum(["capture", "stay", "position"]),
      accuracy_meters: z.number().nonnegative().nullish(),
      duration_s: z.number().nonnegative().nullish(),
    }),
  },
  places: { channel: "location.places", age: 90 * day, fields: position },
  listening: {
    channel: "music.spotify",
    age: day,
    fields: z.object({
      track_name: txt,
      album_name: txt.nullish(),
      artist_names: z.array(txt).max(40),
      skipped: z.boolean().nullish(),
      ms_played: z.int().nonnegative().nullish(),
      duration_ms: z.int().nonnegative().nullish(),
    }),
  },
  weather: {
    channel: "morning.weather",
    age: 3 * hour,
    fields: z.object({
      collected_at: when,
      status: z.enum(["ok", "success", "healthy"]),
      report_date: z.iso.date(),
      normalized: z.object({
        current: z.object({ temperature_c: z.number(), summary: txt }),
        daily: z.array(daily).max(16),
      }),
    }),
  },
}
export const series = z.enum(Object.keys(kinds) as [keyof typeof kinds, ...(keyof typeof kinds)[]])
export type Series = z.infer<typeof series>
export const personalBinding = z
  .object({
    cash: cashAccounts.optional(),
    sources: z
      .array(series)
      .max(series.options.length)
      .refine((a) => new Set(a).size === a.length),
    tracker: z
      .string()
      .regex(/^(?:person|device_tracker)\.[a-z0-9_]{1,100}$/)
      .optional(),
  })
  .strict()
  .refine((config) => !config.cash || config.sources.includes("balances"))
type Config = z.output<typeof personalBinding>
export const lifeRow = z.object({
  ref: z.string(),
  observed: z.int(),
  known: z.int(),
  version: z.int(),
  ageMs: z.int(),
  values: z.record(z.string(), z.unknown()),
})
export const lifeRead = z.object({
  state: z.enum(["fresh", "empty", "partial", "stale"]),
  source: z.string(),
  through: z.int(),
  rows: z.array(lifeRow),
  scope: z.literal("owner"),
})
type Reading = z.output<typeof lifeRead>
const sourceRow = z.object({
  external_id: z.string().min(1),
  version: z.int().positive(),
  channel: z.string(),
  happened_at: when,
  ingested_at: when,
  fields: z.unknown(),
})
export const fix = z.object({
  ref: z.string(),
  observed: z.int(),
  ageMs: z.int().nonnegative(),
  label: txt,
  accuracy: z.number().nonnegative().optional(),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
  state: z.enum(["fresh", "stale"]),
})
export type Fix = z.output<typeof fix>
// The default channel for each series. A site whose memory store names its
// channels differently passes overrides to PersonalRecords.
export const channelFor = (source: Series) => kinds[source].channel
const channelName = /^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)*$/
export class PersonalRecords {
  config: Config
  reader: Http
  home: Http
  clock: Clock
  channels: Partial<Record<Series, string>>
  constructor(
    config: Config,
    reader: Http,
    home: Http,
    clock: Clock,
    options: { channels?: Partial<Record<Series, string>> } = {},
  ) {
    this.config = personalBinding.parse(config)
    this.reader = reader
    this.home = home
    this.clock = clock
    this.channels = { ...options.channels }
    requireThat(
      Object.values(this.channels).every((c) => typeof c === "string" && channelName.test(c)),
      "bad-input",
    )
  }
  channel(source: Series) {
    return this.channels[source] ?? channelFor(source)
  }
  async location(signal: AbortSignal): Promise<Fix> {
    const id = this.config.tracker
    requireThat(id, "missing-capability")
    const item = await this.home.json(
      "api/states/" + id,
      { signal },
      z.object({
        entity_id: z.literal(id),
        state: txt,
        last_updated: when,
        attributes: z.object({
          latitude: z.number().min(-90).max(90).optional(),
          longitude: z.number().min(-180).max(180).optional(),
          gps_accuracy: z.number().nonnegative().optional(),
        }),
      }),
    )
    requireThat(!/^(?:unknown|unavailable|none|null)$/i.test(item.state), "unavailable")
    const observed = Date.parse(item.last_updated),
      ageMs = this.clock.now() - observed
    const { latitude, longitude, gps_accuracy: accuracy } = item.attributes
    requireThat(ageMs >= 0 && (latitude === undefined) === (longitude === undefined), "partial")
    return {
      state: ageMs <= 5 * minute && (accuracy ?? 0) <= 250 ? "fresh" : "stale",
      label: item.state,
      latitude,
      longitude,
      accuracy,
      ageMs,
      observed,
      ref: key(id, item.last_updated, item.state),
    }
  }
  async read(
    input: { source: Series; from?: number; until?: number; limit?: number; knownBy?: number },
    signal: AbortSignal,
  ): Promise<Reading> {
    const source = series.parse(input.source),
      rule = { ...kinds[source], channel: this.channel(source) },
      now = this.clock.now()
    requireThat(this.config.sources.includes(source), "missing-capability")
    const through = input.knownBy ?? now,
      to = input.until ?? through,
      from = input.from ?? to - 30 * day,
      limit = input.limit ?? 15
    requireThat(
      [from, to, through, limit].every(Number.isSafeInteger) &&
        through <= now &&
        to <= through &&
        from < to &&
        to - from <= 366 * day &&
        limit > 0 &&
        limit <= 50,
      "bad-input",
    )
    const projection = Object.keys(rule.fields.shape)
      .map((field) => "'" + field + "',fields->'" + field + "'")
      .join(",")
    const asOf = iso(through)
    const statement = `SELECT channel,external_id,version,happened_at,ingested_at,jsonb_build_object(${projection}) AS fields
      FROM api.message_versions AS v WHERE channel='${rule.channel}' AND happened_at>='${iso(from)}' AND happened_at<='${iso(to)}'
      AND ingested_at<='${asOf}' AND NOT EXISTS (SELECT 1 FROM api.message_versions AS m WHERE m.channel=v.channel
        AND m.external_id=v.external_id AND m.version>v.version AND m.ingested_at<='${asOf}')
      ORDER BY happened_at DESC,ingested_at DESC,id DESC LIMIT ${limit + 1}`
    const result = await this.reader.json(
      "v1/sql",
      { signal, body: { statement, row_cap: limit + 1 } },
      z.object({ rows: z.array(sourceRow).max(limit + 1), truncated: z.boolean().optional() }),
    )
    const info: Reading = { state: "empty", source: rule.channel, through, scope: "owner", rows: [] }
    let partial = !!result.truncated || result.rows.length > limit
    const seen = new Set<string>()
    for (const record of result.rows.slice(0, limit)) {
      const known = Date.parse(record.ingested_at),
        at = Date.parse(record.happened_at)
      requireThat(
        known <= through &&
          at >= from &&
          at <= to &&
          record.channel === rule.channel &&
          !seen.has(record.external_id),
        "partial",
      )
      seen.add(record.external_id)
      const parsed = rule.fields.safeParse(record.fields)
      if (!parsed.success) {
        partial = true
        continue
      }
      const values: Record<string, unknown> = { ...parsed.data }
      if (typeof values.account_name === "string")
        values.account_name = values.account_name.replace(/\d{3,}/g, "…")
      if (!Object.values(values).some((x) => x != null)) {
        partial = true
        continue
      }
      const observed =
        source === "balances"
          ? Date.parse(String(values.balance_date))
          : source === "weather"
            ? Date.parse(String(values.collected_at))
            : at
      if (!Number.isFinite(observed) || observed > through) {
        partial = true
        continue
      }
      info.rows.push({
        ref: key(rule.channel, record.external_id, record.version),
        version: record.version,
        observed,
        known,
        ageMs: through - observed,
        values,
      })
    }
    info.state = partial
      ? "partial"
      : !info.rows.length
        ? "empty"
        : info.rows.every((r) => r.ageMs > rule.age)
          ? "stale"
          : "fresh"
    return info
  }
}
