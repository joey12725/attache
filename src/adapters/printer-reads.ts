import { isIP } from "node:net"
import { z } from "zod"
import { Fault, requireThat } from "../core/util.ts"

// Read-only status of configured printers. A Bambu A1 and its AMS come from
// Home Assistant's Bambu Lab integration. A Creality K2 Plus comes from
// Moonraker's object query and its CFS from the printer's own WebSocket
// (get boxsInfo), both on the local network. Nothing here moves,
// heats, uploads or starts anything; a print is a physical effect.
export type HaState = {
  entity_id: string
  state: string
  attributes: Record<string, unknown>
  last_changed?: string
}
export type PrinterOptions = {
  states?: (signal: AbortSignal) => Promise<HaState[]>
  // Entity id fragments that identify each printer's Home Assistant entities.
  a1?: string
  k2?: string
  // The K2's LAN address, a private IPv4 literal.
  k2Host?: string
  fetcher?: typeof fetch
  socket?: typeof WebSocket
}
const lan = (h: string) => isIP(h) === 4 && /^(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\./.test(h)
const num = (v: unknown) => {
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}
function pick(states: HaState[], fragment: string) {
  const out: Record<string, string> = {}
  for (const s of states) {
    const [domain, id] = s.entity_id.split(".")
    if (!["sensor", "binary_sensor"].includes(domain) || !id.includes(fragment)) continue
    // Integration ids may carry the device serial after the model, as in a1_<serial>_print_status.
    const key = id
      .slice(id.indexOf(fragment) + fragment.length)
      .replace(/^_/, "")
      .replace(/^[0-9a-f]{8,}_/, "")
    out[key || id] = s.state
  }
  return out
}
// The fields a person asks about, from the integration's sensors.
export function a1Summary(states: HaState[], fragment = "a1_") {
  const v = pick(states, fragment)
  if (!Object.keys(v).length) return undefined
  const trays = Object.entries(v)
    .filter(([k]) => /^ams_\d+_tray_\d+$/.test(k))
    .map(([k, material]) => ({ slot: k.replace(/^ams_(\d+)_tray_(\d+)$/, "AMS$1-$2"), material }))
  return {
    printer: "a1",
    online: v.online === "on",
    stage: v.current_stage,
    status: v.print_status,
    progress: num(v.print_progress),
    task: v.task_name && v.task_name !== "unknown" ? v.task_name : undefined,
    layer: num(v.current_layer) !== undefined ? `${v.current_layer}/${v.total_layer_count}` : undefined,
    remaining_minutes: num(v.remaining_time),
    end_time: v.end_time !== "unknown" ? v.end_time : undefined,
    nozzle: {
      temp: num(v.nozzle_temperature),
      target: num(v.nozzle_target_temperature),
      size: v.nozzle_size,
    },
    bed: { temp: num(v.bed_temperature), target: num(v.bed_target_temperature) },
    errors: { print: v.print_error === "on", hms: v.hms_errors === "on" },
    active_tray: v.active_tray,
    ams: { status: v.ams_1_status, humidity_index: num(v.ams_1_humidity_index), trays },
    external_spool: v.externalspool_external_spool,
  }
}
export function k2HaSummary(states: HaState[], fragment = "creality_k2") {
  const v = pick(states, fragment)
  if (!Object.keys(v).length) return undefined
  const f = (suffix: string) => Object.entries(v).find(([k]) => k.endsWith(suffix))?.[1]
  return {
    online: f("online") === "on",
    state: f("print_state"),
    klipper: f("klipper_state"),
    progress: num(f("progress")),
    nozzle: num(f("nozzle_temperature")),
    bed: num(f("bed_temperature")),
  }
}
const moonraker = z.object({
  result: z.object({
    status: z.object({
      print_stats: z
        .object({
          filename: z.string().nullish(),
          state: z.string(),
          message: z.string().nullish(),
          print_duration: z.number().nullish(),
          total_duration: z.number().nullish(),
          filament_used: z.number().nullish(),
          info: z
            .object({ current_layer: z.number().nullish(), total_layer: z.number().nullish() })
            .partial()
            .nullish(),
        })
        .passthrough(),
      display_status: z.object({ progress: z.number().nullish() }).passthrough().optional(),
      extruder: z.object({ temperature: z.number(), target: z.number() }).passthrough().optional(),
      heater_bed: z.object({ temperature: z.number(), target: z.number() }).passthrough().optional(),
      virtual_sdcard: z
        .object({
          is_active: z.boolean().nullish(),
          cur_print_data: z
            .object({
              metadata: z
                .object({ estimated_time: z.number().nullish(), layer_count: z.number().nullish() })
                .partial()
                .nullish(),
            })
            .partial()
            .passthrough()
            .nullish(),
        })
        .passthrough()
        .optional(),
      webhooks: z.object({ state: z.string(), state_message: z.string().nullish() }).passthrough().optional(),
    }),
  }),
})
export type CfsSlot = {
  slot: string
  presence: "present" | "empty" | "unknown"
  material?: string
  color?: string
  name?: string
  vendor?: string
  active?: boolean
}
// The CFS inventory: four boxes of four slots plus the external spool.
export function parseCfs(payload: unknown): CfsSlot[] {
  const boxes = (payload as { boxsInfo?: { materialBoxs?: unknown } })?.boxsInfo?.materialBoxs
  requireThat(Array.isArray(boxes), "partial", "No CFS inventory in the reply")
  const out: CfsSlot[] = []
  for (const box of [...(boxes as Record<string, unknown>[])].sort((a, b) => Number(a.id) - Number(b.id))) {
    const external = box.id === 0 && box.type === 1
    const mats = Array.isArray(box.materials) ? (box.materials as Record<string, unknown>[]) : []
    for (const slot of external ? [0] : [0, 1, 2, 3]) {
      const m = mats.find((x) => x.id === slot) ?? {}
      const text = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : undefined)
      let presence: CfsSlot["presence"] = "unknown"
      if (box.state === 1 && m.state === 0) presence = "empty"
      else if (typeof m.state === "number" && m.state > 0 && text(m.type) && box.state === 1)
        presence = "present"
      out.push({
        slot: external ? "EXT" : String(box.id) + "ABCD"[slot],
        presence,
        material: text(m.type),
        color: typeof m.color === "string" ? m.color.replace(/^#?0?/, "#").slice(0, 7) : undefined,
        name: text(m.name),
        vendor: text(m.vendor),
        active: m.selected === 1 ? true : m.selected === 0 ? false : undefined,
      })
    }
  }
  return out
}
export class PrinterReads {
  o: PrinterOptions
  constructor(options: PrinterOptions) {
    if (options.k2Host)
      requireThat(lan(options.k2Host), "bad-input", "The K2 address must be a private IPv4 literal")
    this.o = options
  }
  async a1(signal: AbortSignal) {
    requireThat(this.o.states, "missing-capability", "Home Assistant is not connected")
    const s = a1Summary(await this.o.states(signal), this.o.a1 ?? "a1_")
    requireThat(s, "missing-capability", "No A1 entities in Home Assistant")
    return s
  }
  async k2(signal: AbortSignal) {
    const ha = this.o.states
      ? await this.o
          .states(signal)
          .then((s) => k2HaSummary(s, this.o.k2 ?? "creality_k2"))
          .catch(() => undefined)
      : undefined
    let live: Record<string, unknown> | undefined
    let error: string | undefined
    if (this.o.k2Host) {
      try {
        const f = this.o.fetcher ?? fetch
        const r = await f(
          `http://${this.o.k2Host}:7125/printer/objects/query?print_stats&display_status&extruder&heater_bed&virtual_sdcard&webhooks`,
          { signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]), redirect: "error" },
        )
        requireThat(r.ok, "unavailable")
        const st = moonraker.parse(await r.json()).result.status
        const ps = st.print_stats
        const meta = st.virtual_sdcard?.cur_print_data?.metadata
        live = {
          state: ps.state,
          file: ps.filename || undefined,
          message: ps.message || undefined,
          progress_pct:
            st.display_status?.progress != null
              ? Math.round(st.display_status.progress * 1000) / 10
              : undefined,
          printing_minutes: ps.print_duration != null ? Math.round(ps.print_duration / 60) : undefined,
          estimated_minutes: meta?.estimated_time != null ? Math.round(meta.estimated_time / 60) : undefined,
          layer:
            ps.info?.current_layer != null
              ? `${ps.info.current_layer}/${ps.info.total_layer ?? meta?.layer_count ?? "?"}`
              : undefined,
          filament_m: ps.filament_used != null ? Math.round(ps.filament_used / 100) / 10 : undefined,
          nozzle: st.extruder ? { temp: st.extruder.temperature, target: st.extruder.target } : undefined,
          bed: st.heater_bed ? { temp: st.heater_bed.temperature, target: st.heater_bed.target } : undefined,
          klipper: st.webhooks?.state,
          active: st.virtual_sdcard?.is_active ?? undefined,
        }
      } catch (err) {
        if (signal.aborted) throw err
        error = err instanceof Fault ? err.code : "unreachable"
      }
    }
    requireThat(ha || live, "unavailable", "Neither Home Assistant nor Moonraker answered for the K2")
    return {
      printer: "k2",
      ...(live ? { live } : {}),
      ...(ha ? { home_assistant: ha } : {}),
      ...(error ? { moonraker: error } : {}),
    }
  }
  // The K2's CFS inventory: one get boxsInfo on its WebSocket.
  async cfs(signal: AbortSignal) {
    requireThat(this.o.k2Host, "missing-capability", "Set the K2's LAN address")
    const WS = this.o.socket ?? WebSocket
    const payload = await new Promise<unknown>((resolve, reject) => {
      const ws = new WS(`ws://${this.o.k2Host}:9999/`)
      const done = (fn: () => void) => {
        clearTimeout(timer)
        signal.removeEventListener("abort", abort)
        try {
          ws.close()
        } catch {
          /* closed */
        }
        fn()
      }
      const timer = setTimeout(
        () => done(() => reject(new Fault("unavailable", "The CFS did not answer"))),
        12_000,
      )
      const abort = () => done(() => reject(new Fault("cancelled")))
      signal.addEventListener("abort", abort, { once: true })
      ws.onopen = () => ws.send(JSON.stringify({ method: "get", params: { boxsInfo: 1 } }))
      ws.onerror = () => done(() => reject(new Fault("unavailable", "The CFS socket failed")))
      ws.onmessage = (e: MessageEvent) => {
        const data = String(e.data)
        if (data === "heart_beat") return ws.send("ok")
        if (data === "ok") return
        try {
          const v = JSON.parse(data)
          if (v?.boxsInfo?.materialBoxs) done(() => resolve(v))
        } catch {
          /* other frames */
        }
      }
    })
    const slots = parseCfs(payload)
    return { printer: "k2", unit: "cfs", observed_at: new Date().toISOString(), slots }
  }
}
