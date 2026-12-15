import { contract, type Job } from "./monitor.ts"
import { day, hour, minute } from "../core/util.ts"

// Cadences are acceptance defaults. A live installation must reconcile them
// with its observed scheduler and explicitly retire unsupported sources.
type Feed = [id: string, interval: number, credential: string, dependencies?: string[]]
// A small example inventory. A real installation lists its own sources here.
const inputs: Feed[] = [
  ["mail.primary", hour, "composio"],
  ["mail.secondary", hour, "composio"],
  ["calendar.primary", 15 * minute, "composio"],
  ["calendar.secondary", 15 * minute, "composio"],
  ["calendar.assistant", 15 * minute, "composio"],
  ["discord.direct", hour, "discord"],
  ["attache.turns", 15 * minute, "memory"],
  ["attache.notes", hour, "memory"],
  ["t3.activity", 15 * minute, "t3"],
  ["weather.local", 3 * hour, "weather"],
  ["plane.work", 5 * minute, "plane"],
]
function base(id: string, cadence: number, zone: string) {
  return {
    id,
    owner: "attache",
    host: "server",
    continuous: true,
    zone,
    schedule: "interval." + cadence,
    cadence,
    grace: Math.max(minute, Math.min(cadence / 4, 30 * minute)),
    deadline: Math.max(minute, Math.min(cadence, 15 * minute)),
    catchUp: 7 * day,
    overlap: "skip",
    severity: "core",
    dependencies: [],
    freshness: cadence,
    schema: "record.v1",
    minimum: 1,
    canary: id + ".check",
    proof: "record",
    repair: "retry",
    limit: 3,
    backfill: "window",
    alertOwner: "operator",
  }
}
export function catalog(zone = "UTC"): Job[] {
  const sources = inputs.map(([id, cadence, credential, dependencies]) => {
    const desktop = /^t3\./.test(id)
    // Low-stakes history feeds alert at background severity.
    const background = /^(media|history)\./.test(id)
    return contract.parse({
      ...base(id, cadence, zone),
      credential,
      owner: "memory",
      severity: background ? "background" : "core",
      host: desktop ? "desktop" : "server",
      continuous: !desktop,
      dependencies: dependencies ?? [],
      proof: "cursor",
      repair: "backfill",
      allowEmpty: /^(alarm|morning|weather)/.test(id) ? undefined : "unchanged",
    })
  })
  const tasks = [
    ["work.reconcile", 5 * minute, "receipt"],
    ["authority.expiry", 5 * minute, "cursor"],
    ["memory.drain", minute, "cursor"],
    ["work.intake", 15 * minute, "cursor"],
    ["discovery.sweep", hour, "cursor"],
    ["wake.rules", minute, "cursor"],
    ["morning.assemble", day, "manifest"],
    ["morning.dm", day, "receipt"],
    ["morning.archive", day, "manifest"],
    ["morning.show", day, "manifest"],
    ["alarm.playback", day, "effect"],
    ["alarm.preflight", day, "receipt"],
    ["attention.goodnight", day, "cursor"],
    ["skill.review", 7 * day, "cursor"],
    ["registry.drift", day, "cursor"],
    ["collector.drill", 7 * day, "receipt"],
    ["cookies.check", day, "receipt"],
    ["alert.canary", hour, "receipt"],
    ["alert.drill", day, "receipt"],
    ["backup.attache", day, "manifest"],
    ["backup.memory", day, "manifest"],
    ["backup.workflows", day, "manifest"],
    ["desktop.pull", day, "manifest"],
  ] as const
  const jobs = tasks.map(([id, cadence, proof]) =>
    contract.parse({
      ...base(id, cadence, zone),
      proof,
      schema: proof + ".v1",
      severity: id.startsWith("backup.") ? "backup" : id.startsWith("alarm.") ? "alarm" : "core",
      continuous: id !== "desktop.pull",
      host: id === "desktop.pull" ? "desktop" : "server",
      allowEmpty: proof === "cursor" ? "unchanged" : undefined,
      backfill: proof === "cursor" ? "window" : "resume",
    }),
  )
  return [...sources, ...jobs]
}
