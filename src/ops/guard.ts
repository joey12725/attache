import { lstatSync, mkdirSync, realpathSync, statfsSync, statSync } from "node:fs"
import { dirname, join, normalize } from "node:path"
import { z } from "zod"
import { atomic, readPrivate } from "../core/files.ts"
import { day, key, minute, requireThat } from "../core/util.ts"
import type { Safeguard } from "./sentinel.ts"

const path = z
  .string()
  .min(2)
  .max(1024)
  .startsWith("/")
  .refine((v) => normalize(v) === v && !/[\x00-\x1f]/.test(v) && !v.endsWith("/"))
const time = z.int().positive()
const alarm = z
  .object({ checked: time, at: time.nullable(), workday: z.boolean() })
  .strict()
  .refine((a) => !a.workday || a.at !== null)
const armed = z.object({ checked: time, at: time, verified: z.boolean() }).strict()
export const completed = z
  .object({
    finished: time,
    verified: z.literal(true),
    manifest: z.string().regex(/^[a-f0-9]{64}$/),
    bytes: z.int().positive(),
  })
  .strict()
const reading = z
  .object({ when: time, mount: z.string(), percent: z.number().min(0).max(100), rising: z.boolean() })
  .strict()
export const guardConfig = z
  .object({
    directory: path,
    wake: z.object({ expected: path, proof: path }).strict().optional(),
    criticalBackups: z
      .array(
        z
          .object({
            receipt: path,
            intervalMs: z
              .int()
              .min(minute)
              .max(366 * day),
          })
          .strict(),
      )
      .min(1)
      .max(64)
      .optional(),
    cache: z.object({ mount: path }).strict().optional(),
  })
  .strict()
  .refine((v) => {
    const sources = [
      ...(v.wake ? [v.wake.expected, v.wake.proof] : []),
      ...(v.criticalBackups ?? []).map((b) => b.receipt),
      ...(v.cache ? [v.cache.mount] : []),
    ]
    return (
      sources.length > 0 &&
      sources.length === new Set(sources).size &&
      sources.every((s) => s !== v.directory && !s.startsWith(v.directory + "/"))
    )
  })
export type GuardConfig = z.infer<typeof guardConfig>
type Result = "ok" | "failed" | "unknown"
type Measure = (mount: string) => { percent: number; identity: string }
const fresh = (stamp: number, now: number) => stamp <= now && now - stamp < 3 * minute
function witness<T>(file: string, shape: z.ZodType<T>) {
  try {
    const info = lstatSync(file)
    if (!info.isFile() || info.size > 4096) return
    return shape.parse(readPrivate(file))
  } catch {
    return
  }
}
function checkWake(wake: NonNullable<GuardConfig["wake"]>, now: number): Result {
  const next = witness(wake.expected, alarm)
  if (!next || !fresh(next.checked, now)) return "unknown"
  if (!next.workday) return "ok"
  if (!next.at || next.at <= now) return "unknown"
  if (next.at - now > 30 * minute) return "ok"
  const proof = witness(wake.proof, armed)
  return proof?.verified && proof.at === next.at && fresh(proof.checked, now) ? "ok" : "failed"
}
function checkBackups(backups: NonNullable<GuardConfig["criticalBackups"]>, now: number): Result {
  let unknown = false
  for (const { receipt, intervalMs } of backups) {
    const proof = witness(receipt, completed)
    if (!proof || proof.finished > now) unknown = true
    else if (now - proof.finished <= 2 * intervalMs) return "ok"
  }
  return unknown ? "unknown" : "failed"
}
// If a pool was unmounted, statfs on its empty directory would measure the
// parent disk instead. Verify the volume before comparing samples.
const measureMount: Measure = (mount) => {
  const info = lstatSync(mount)
  requireThat(info.isDirectory() && info.dev !== statSync(dirname(mount)).dev, "unavailable")
  const { blocks, bfree } = statfsSync(mount)
  requireThat(blocks > 0 && bfree >= 0 && bfree <= blocks, "unavailable")
  return { percent: (100 * (blocks - bfree)) / blocks, identity: String(info.dev) }
}
function checkCache(config: GuardConfig, now: number, measure: Measure): Result {
  const file = join(config.directory, "cache.json")
  const { mount } = config.cache!
  const { percent, identity } = measure(mount)
  const id = key(mount, identity)
  const last = witness(file, reading)
  const comparable = last && last.mount === id && last.when < now && now - last.when <= 5 * minute
  const rising = !!(percent >= 95 && comparable && (last.rising || percent > last.percent))
  atomic(file, JSON.stringify(reading.parse({ when: now, mount: id, percent, rising })))
  if (percent >= 95 && !comparable) return "unknown"
  return rising ? "failed" : "ok"
}
// One bounded local sample. The only values consumed by the sender are
// three fixed words. Measurements, alarm times and manifests stay here.
export function sampleGuards(input: unknown, now = Date.now(), measure: Measure = measureMount) {
  const config = guardConfig.parse(input)
  const { directory } = config
  mkdirSync(directory, { mode: 0o700, recursive: true })
  const info = lstatSync(directory)
  requireThat(
    info.isDirectory() &&
      realpathSync(directory) === directory &&
      !(info.mode & 0o077) &&
      (process.getuid === undefined || process.getuid() === info.uid),
    "auth",
  )
  const result: Partial<Record<Safeguard, Result>> = {}
  if (config.wake) result["wake-ready"] = checkWake(config.wake, now)
  if (config.criticalBackups) result["backup-window"] = checkBackups(config.criticalBackups, now)
  if (config.cache) {
    try {
      result["cache-space"] = checkCache(config, now, measure)
    } catch {
      result["cache-space"] = "unknown"
    }
  }
  for (const [name, state] of Object.entries(result)) atomic(join(directory, name), state + "\n")
  return result
}
