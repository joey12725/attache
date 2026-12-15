import { constants } from "node:fs"
import { lstat, open, realpath, unlink } from "node:fs/promises"
import { join, resolve } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { z } from "zod"
import { day, minute, requireThat, sha } from "../core/util.ts"
import type { Store } from "../core/store.ts"
import type { PrinterPort, PrintPlan, Photo } from "../work/printing.ts"
import { Http, readBytes } from "./http.ts"

const absolute = z
  .string()
  .startsWith("/")
  .max(1024)
  .refine((p) => p !== "/" && resolve(p) === p && !/[\r\n\0]/.test(p))
export const printerBinding = z
  .object({
    target: z.literal("K2"),
    camera: z.string().regex(/^camera\.[a-z0-9_]+$/),
    staging: absolute,
    status: absolute,
    filament: absolute,
    cfs: absolute,
  })
  .strict()
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const id = z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/)
const time = z.union([z.int().positive(), z.iso.datetime({ offset: true }).transform((x) => Date.parse(x))])
const stamp = z.object({ printer: z.literal("k2"), observed_at: time })
// These are the minimum receipts from a pinned server or a site-local
// normalizer. Never treat free text, a successful RPC or upload as progress.
const status = stamp.extend({
  state: z.enum(["idle", "printing", "paused", "complete", "error", "offline"]),
  job_id: id.nullish(),
  file_sha256: digest.nullish(),
  percent: z.number().min(0).max(100).nullish(),
  plan_id: id.nullish(),
  started_at: time.nullish(),
})
const inventory = stamp.extend({
  slots: z
    .array(z.object({ physical_slot: id, material: id, color: z.string(), loaded: z.boolean() }))
    .max(100),
})
const plan = stamp.extend({
  plan_id: id,
  file_sha256: digest,
  physical_slot: id,
  material: z.literal("PLA"),
  ready: z.literal(true),
  total_filament_grams: z.number().positive(),
  duration_seconds: z.number().positive(),
  expires_at: time,
})
type Binding = z.infer<typeof printerBinding>
type Server = "status" | "filament" | "cfs"
const functions = {
  status: ["get_printer_status"],
  filament: ["get_filament_inventory"],
  cfs: ["preflight_cfs_print", "dispatch_cfs_print"],
} as const
export async function probePrinter(binding: Binding, signal: AbortSignal) {
  const paths = await Promise.all([realpath(binding.staging), lstat(binding.staging)])
  requireThat(
    paths[0] === binding.staging &&
      paths[1].isDirectory() &&
      !(paths[1].mode & 0o077) &&
      paths[1].uid === process.getuid?.(),
    "auth",
  )
  await Promise.all(
    (Object.keys(functions) as Server[]).map(async (name) => {
      const client = new Client(
        { name: "attache", version: "1.0" },
        { capabilities: name === "cfs" ? { elicitation: { form: {} } } : {} },
      )
      const transport = new StdioClientTransport({
        command: binding[name],
        stderr: "ignore",
        maxBufferSize: 1_000_000,
      })
      try {
        await client.connect(transport, { signal, timeout: 3000 })
        const catalog = await client.listTools({}, { signal, timeout: 2000 })
        for (const method of functions[name]) {
          const [entry] = catalog.tools.filter((t) => t.name === method)
          requireThat(entry && entry.inputSchema.type === "object", "missing-capability")
        }
      } finally {
        await client.close().catch(() => {})
      }
    }),
  )
}
type Form = Parameters<PrinterPort["dispatch"]>[1]
export class Printer implements PrinterPort {
  binding: Binding
  target: string
  home: Http
  store: Store
  admit: () => void
  constructor(binding: Binding, home: Http, store: Store, admit: () => void) {
    this.binding = printerBinding.parse(binding)
    this.target = binding.target
    this.home = home
    this.store = store
    this.admit = admit
  }
  private async request(
    server: Server,
    method: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    form?: Form,
  ) {
    this.admit()
    signal.throwIfAborted()
    requireThat(
      (functions[server] as readonly string[]).includes(method) &&
        !!form === (method === "dispatch_cfs_print"),
      "auth",
    )
    const client = new Client(
      { name: "attache", version: "1.0" },
      { capabilities: form ? { elicitation: { form: {} } } : {} },
    )
    const transport = new StdioClientTransport({
      command: this.binding[server],
      stderr: "ignore",
      maxBufferSize: 1_000_000,
    })
    let open = false,
      asked = false
    if (form)
      client.setRequestHandler(ElicitRequestSchema, async (request, extra) => {
        if (!open || asked || signal.aborted || extra.signal.aborted || request.params.mode === "url")
          return { action: "cancel" }
        asked = true
        const { message, mode, requestedSchema } = request.params
        const content = await form({ message, mode, requestedSchema }, extra.signal)
        this.admit()
        if (signal.aborted || extra.signal.aborted || !open) return { action: "cancel" }
        return content ? { action: "accept", content } : { action: "decline" }
      })
    try {
      await client.connect(transport, { signal, timeout: 2000 })
      const catalog = await client.listTools({}, { signal, timeout: 1500 })
      requireThat(catalog.tools.filter((t) => t.name === method).length === 1, "missing-capability")
      this.admit()
      signal.throwIfAborted()
      open = true
      const response = await client.callTool({ name: method, arguments: args }, undefined, {
        signal,
        timeout: form ? 21 * minute : 4500,
      })
      requireThat(!response.isError, "unknown")
      if (form) {
        requireThat(asked, "unknown")
        return
      }
      if (response.structuredContent) return response.structuredContent
      const [part] = z
        .tuple([z.object({ type: z.literal("text"), text: z.string().max(500_000) })])
        .parse(response.content)
      return JSON.parse(part.text) as unknown
    } finally {
      open = false
      await client.close().catch(() => {})
    }
  }
  private fresh(stamp: number, age = 15_000) {
    const now = this.store.clock.now()
    requireThat(stamp > now - age && stamp <= now, "expired")
    return stamp
  }
  async status(signal: AbortSignal) {
    const r = status.parse(await this.request("status", "get_printer_status", {}, signal))
    return {
      target: this.target,
      state: r.state,
      checked: this.fresh(r.observed_at),
      fileSHA: r.file_sha256 ?? undefined,
      job: r.job_id ?? undefined,
      progress: r.percent ?? undefined,
      started: r.started_at ?? undefined,
      plan: r.plan_id ?? undefined,
    }
  }
  async camera(signal: AbortSignal): Promise<Photo> {
    this.admit()
    const r = await this.home.request("api/camera_proxy/" + this.binding.camera, {
      signal,
      headers: { accept: "image/jpeg, image/png", "cache-control": "no-cache" },
    })
    const type = r.headers.get("content-type")?.split(";")[0]
    const at = Date.parse(r.headers.get("last-modified") ?? r.headers.get("date") ?? "")
    try {
      requireThat(
        (type === "image/jpeg" || type === "image/png") && Number(r.headers.get("age")) === 0,
        "partial",
      )
      this.fresh(at)
    } catch (e) {
      await r.body?.cancel()
      throw e
    }
    return { at, type, bytes: await readBytes(r, 8_000_000) }
  }
  private async path(hash: string) {
    const dir = this.binding.staging
    requireThat((await realpath(dir)) === dir && digest.safeParse(hash).success, "auth")
    const meta = await lstat(dir)
    requireThat(meta.isDirectory() && !(meta.mode & 0o077) && meta.uid === process.getuid?.(), "auth")
    return join(dir, hash + ".gcode")
  }
  private async staged(hash: string, file?: Buffer) {
    const path = await this.path(hash)
    if (file) {
      try {
        const fd = await open(path, "wx", 0o600)
        try {
          await fd.writeFile(file)
          await fd.sync()
        } finally {
          await fd.close()
        }
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e
      }
    }
    const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const meta = await fd.stat()
      requireThat(
        meta.isFile() &&
          meta.uid === process.getuid?.() &&
          meta.nlink === 1 &&
          !(meta.mode & 0o077) &&
          meta.size < 16_000_000,
        "auth",
      )
      requireThat(sha(await fd.readFile()) === hash, "conflict")
    } finally {
      await fd.close()
    }
    if (file)
      this.store.put(
        "print-staged",
        hash,
        { root: this.binding.staging },
        { due: this.store.clock.now() + day },
      )
    return path
  }
  async cleanup() {
    for (const { id, data } of this.store.rows<{ root: string }>("print-staged", {
      due: this.store.clock.now(),
      limit: 10,
    })) {
      if (data.root !== this.binding.staging) continue
      try {
        this.admit()
        await unlink(await this.staged(id))
        this.store.remove("print-staged", id)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") this.store.remove("print-staged", id)
        else this.store.metric("printer", "staging-review")
      }
    }
  }
  private async inspect(slot: string, color: string, signal: AbortSignal) {
    const [state, stock] = await Promise.all([
      this.status(signal),
      this.request("filament", "get_filament_inventory", { printer: "k2" }, signal),
    ])
    const r = inventory.parse(stock)
    const options = r.slots.filter((x) => x.physical_slot === slot)
    const loaded =
      options.length === 1 &&
      options[0].loaded &&
      options[0].material === "PLA" &&
      options[0].color.toLowerCase() === color
    return {
      at: this.fresh(Math.min(state.checked, this.fresh(r.observed_at))),
      idle: state.state === "idle",
      loaded,
    }
  }
  async prepare(file: Buffer, slot: string, color: string, signal: AbortSignal): Promise<PrintPlan> {
    this.admit()
    requireThat(file.length > 0 && file.length < 16_000_000 && !file.includes(0), "bad-input")
    const checked = await this.inspect(slot, color, signal)
    requireThat(checked.loaded && checked.idle, "conflict")
    const hash = sha(file),
      path = await this.staged(hash, file)
    const p = plan.parse(
      await this.request(
        "cfs",
        "preflight_cfs_print",
        {
          artifact_path: path,
          physical_slot: slot,
          approval_context: { mode: "default" },
        },
        signal,
      ),
    )
    requireThat(
      p.physical_slot === slot && p.file_sha256 === hash && p.expires_at > this.store.clock.now(),
      "conflict",
    )
    return {
      id: p.plan_id,
      at: this.fresh(p.observed_at),
      target: this.target,
      material: p.material,
      color,
      slot,
      fileSHA: hash,
      grams: p.total_filament_grams,
      seconds: p.duration_seconds,
      expires: p.expires_at,
    }
  }
  async recheck(p: PrintPlan, signal: AbortSignal) {
    this.admit()
    const result = await this.inspect(p.slot, p.color, signal)
    await this.staged(p.fileSHA)
    this.admit()
    return { ...result, sha: p.fileSHA }
  }
  async dispatch(p: PrintPlan, form: Form, signal: AbortSignal) {
    requireThat(p.target === this.target && p.expires > this.store.clock.now(), "expired")
    await this.request("cfs", "dispatch_cfs_print", { plan_id: p.id }, signal, form)
  }
}
