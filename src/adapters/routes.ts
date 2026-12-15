import { z } from "zod"
import { hour, key, minute, requireThat, sensitive, token, type Clock } from "../core/util.ts"
import type { PersonalRecords } from "./personal.ts"
import type { Http } from "./http.ts"

const name = z
  .string()
  .trim()
  .min(2)
  .max(180)
  .refine((s) => !sensitive(s) && !/[\p{Cc}\p{Cf}]|https?:/iu.test(s))
const point = z.object({ lat: z.number().min(-90).max(90), lon: z.number().min(-180).max(180) })
type Point = z.output<typeof point>
const canonical = (label: string) => label.trim().toLowerCase().normalize("NFKC").replace(/\s+/g, " ")
const places = z
  .array(point.extend({ label: name, aliases: z.array(name).max(20).default([]) }).strict())
  .min(1)
  .max(200)
export const travelBinding = z
  .object({
    privateRouter: z.literal(true),
    places,
    mode: z.enum(["auto", "pedestrian", "bicycle"]).default("auto"),
    preparationMinutes: z.int().min(0).max(180).default(10),
    accuracyMeters: z.int().min(1).max(250).default(100),
  })
  .strict()
  .refine((v) => {
    const names = v.places.flatMap((p) => [p.label, ...p.aliases]).map(canonical)
    return new Set(names).size === names.length
  })
export type TravelConfig = z.output<typeof travelBinding>
export type Journey = {
  mode: TravelConfig["mode"]
  observed: number
  checked: number
  minutes: number
  distance: number
  reference: string
}
export type TripPort = {
  preparationMinutes: number
  estimate: (destination: string, signal: AbortSignal) => Promise<Journey>
  between?: (from: string, to: string, signal: AbortSignal) => Promise<Journey>
}
const summary = z.object({
  time: z
    .number()
    .positive()
    .max((24 * hour) / 1000),
  length: z.number().positive().max(2000),
})
const route = z.object({
  id: z.string(),
  trip: z.object({
    locations: z.array(point.extend({ original_index: z.int() })).length(2),
    status: z.literal(0),
    units: z.literal("miles"),
    legs: z.array(z.object({ summary })).length(1),
    summary,
  }),
})
const near = (a: Point, b: Point) => Math.abs(a.lat - b.lat) < 0.00001 && Math.abs(a.lon - b.lon) < 0.00001

// Valhalla receives two points only. The calendar, place names, address
// aliases, device identity and tracking reference never reach the router.
export class Directions implements TripPort {
  config: TravelConfig
  api: Http
  fixes: Pick<PersonalRecords, "location">
  clock: Clock
  constructor(config: TravelConfig, api: Http, fixes: Pick<PersonalRecords, "location">, clock: Clock) {
    this.config = travelBinding.parse(config)
    this.api = api
    this.clock = clock
    this.fixes = fixes
  }
  get preparationMinutes() {
    return this.config.preparationMinutes
  }
  async estimate(destination: string, signal: AbortSignal): Promise<Journey> {
    const place = this.resolve(destination)
    const fix = await this.fixes.location(signal)
    const now = this.clock.now()
    requireThat(
      fix.state === "fresh" &&
        !!fix.ref &&
        fix.observed <= now &&
        now - fix.observed < 5 * minute &&
        fix.accuracy !== undefined &&
        fix.accuracy >= 0 &&
        fix.accuracy <= this.config.accuracyMeters,
      "unavailable",
    )
    return this.trip(
      point.parse({ lat: fix.latitude, lon: fix.longitude }),
      place,
      fix.observed,
      fix.ref,
      signal,
    )
  }
  private resolve(destination: string) {
    const place = this.config.places.find((p) =>
      [p.label, ...p.aliases].some((a) => canonical(a) === canonical(destination)),
    )
    requireThat(place, "missing-capability")
    return point.parse(place)
  }
  async between(from: string, to: string, signal: AbortSignal): Promise<Journey> {
    return this.trip(this.resolve(from), this.resolve(to), this.clock.now(), "known-places", signal)
  }
  private async trip(
    origin: Point,
    target: Point,
    observed: number,
    ref: string,
    signal: AbortSignal,
  ): Promise<Journey> {
    const now = this.clock.now()
    requireThat(!near(origin, target), "conflict")
    const id = token(),
      locations = [origin, target],
      mode = this.config.mode
    const response = await this.api.json(
      "route",
      { body: { id, locations, costing: mode, units: "miles", directions_type: "none" }, signal },
      route,
    )
    const trip = response.trip,
      checked = this.clock.now()
    requireThat(
      response.id === id &&
        !signal.aborted &&
        checked >= now &&
        checked - observed < 5 * minute &&
        trip.locations.every((p, i) => p.original_index === i && near(p, locations[i])) &&
        Math.abs(trip.legs[0].summary.time - trip.summary.time) < 1 &&
        Math.abs(trip.legs[0].summary.length - trip.summary.length) < 0.01,
      "partial",
    )
    return {
      mode,
      observed,
      checked,
      minutes: Math.ceil(trip.summary.time / 60),
      distance: trip.summary.length,
      reference: key("estimate", id, ref, trip.summary, mode),
    }
  }
}
