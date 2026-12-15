import {
  copyFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs"
import { dirname, join, resolve, normalize } from "node:path"
import { createHash } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import { z } from "zod"
import { Store, verifySnapshot } from "../core/store.ts"
import { day, key, minute, requireThat, sensitive, sha, token } from "../core/util.ts"
import { atomic, readPrivate } from "../core/files.ts"
import { completed } from "./guard.ts"
import type { Effect } from "../work/authority.ts"
import type { Letter } from "../delivery/outbox.ts"

const entry = z.object({
  path: z
    .string()
    .regex(/^(?:(?:files|reports)\/[\w./-]+|attache\.sqlite)$/)
    .refine((v) => !v.includes("..") && normalize(v) === v && !v.endsWith("/")),
  size: z.int().nonnegative(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
})
const manifest = z.object({ version: z.literal(1), at: z.int(), rows: z.int(), files: z.array(entry).min(1) })
type Entry = z.infer<typeof entry>
function files(root: string, path: string): string[] {
  const full = join(root, path)
  if (!existsSync(full)) return []
  const s = lstatSync(full)
  requireThat(!s.isSymbolicLink(), "auth")
  if (s.isFile()) return [path]
  requireThat(s.isDirectory())
  return readdirSync(full).flatMap((name) => files(root, join(path, name)))
}
function describe(base: string, path: string): Entry {
  const p = join(base, path)
  let parent = base
  for (const part of path.split("/").slice(0, -1)) {
    parent = join(parent, part)
    requireThat(lstatSync(parent).isDirectory(), "auth")
  }
  requireThat(lstatSync(p).isFile(), "auth")
  return entry.parse({ path, size: statSync(p).size, digest: sha(readFileSync(p)) })
}
export function inspectBundle(path: string) {
  requireThat(lstatSync(path).isDirectory() && lstatSync(join(path, "manifest.json")).isFile(), "auth")
  const bundle = manifest.parse(JSON.parse(readFileSync(join(path, "manifest.json"), "utf8")))
  const names = bundle.files.map((x) => x.path)
  requireThat(names.includes("attache.sqlite") && new Set(names).size === names.length, "partial")
  for (const f of bundle.files)
    requireThat(key(f) === key(describe(path, f.path)), "partial", "Incomplete snapshot")
  requireThat(verifySnapshot(join(path, "attache.sqlite")) === bundle.rows, "partial")
  return bundle
}
// Promote a local readback only after every artifact and SQLite check.
// Re-inspecting an old bundle must never refresh its recorded age.
export function snapshotReceipt(source: string, file: string, now = Date.now()) {
  const path = resolve(file),
    base = resolve(source)
  requireThat(path !== base && !path.startsWith(base + "/") && !base.startsWith(path + "/"), "conflict")
  const bundle = inspectBundle(base)
  requireThat(bundle.at <= now, "expired")
  const manifest = sha(readFileSync(join(base, "manifest.json")))
  const receipt = completed.parse({
    finished: bundle.at,
    verified: true,
    manifest,
    bytes: bundle.files.reduce((n, x) => n + x.size, 0),
  })
  if (existsSync(path)) {
    requireThat(lstatSync(path).isFile(), "conflict")
    const previous = completed.parse(readPrivate(path))
    if (previous.manifest === manifest) {
      requireThat(key(previous) === key(receipt), "conflict")
      return previous
    }
    requireThat(previous.finished < receipt.finished, "conflict")
  }
  atomic(path, JSON.stringify(receipt) + "\n")
  return receipt
}
// Compare logical rows rather than SQLite pages. A backup may have a
// different WAL checkpoint or page layout despite identical contents.
function checkpointDigest(db: DatabaseSync) {
  const stream = createHash("sha256")
  for (const row of db
    .prepare("SELECT seq,bucket,id,data,status,scope,due,updated FROM checkpoint ORDER BY seq")
    .iterate())
    stream.update(JSON.stringify(row)).update("\n")
  return stream.digest("hex")
}
export function requireCurrentSnapshot(
  store: Store,
  snapshot: string,
  bundle: ReturnType<typeof inspectBundle>,
) {
  const db = new DatabaseSync(join(snapshot, "attache.sqlite"), { readOnly: true })
  try {
    requireThat(
      checkpointDigest(db) === checkpointDigest(store.db),
      "conflict",
      "Back up the drained installation before transfer",
    )
  } finally {
    db.close()
  }
  const root = dirname(store.path)
  const current = [...files(root, "files"), ...files(root, "reports")].sort()
  const saved = bundle.files
    .filter((f) => f.path !== "attache.sqlite")
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  requireThat(
    saved.length === current.length &&
      saved.every((f, i) => f.path === current[i] && key(f) === key(describe(root, f.path))),
    "conflict",
  )
}
function copy(base: string, destination: string, path: string) {
  const target = join(destination, path)
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  copyFileSync(join(base, path), target)
  chmodSync(target, 0o600)
}
export async function snapshot(store: Store, root: string, destination: string) {
  requireThat(
    !existsSync(destination) && !resolve(destination).startsWith(resolve(root) + "/"),
    "conflict",
    "Use a new backup path outside the active volume",
  )
  const stage = destination + "." + token() + ".pending"
  try {
    mkdirSync(stage, { recursive: true, mode: 0o700 })
    const db = join(stage, "attache.sqlite")
    await store.snapshot(db)
    const inventory = [describe(stage, "attache.sqlite")]
    for (const path of [...files(root, "files"), ...files(root, "reports")]) {
      const f = describe(root, path)
      copy(root, stage, path)
      inventory.push(f)
    }
    const bundle = { version: 1, at: store.clock.now(), rows: verifySnapshot(db), files: inventory }
    atomic(join(stage, "manifest.json"), JSON.stringify(bundle))
    inspectBundle(stage)
    renameSync(stage, destination)
    return bundle
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}
export function restore(source: string, destination: string) {
  requireThat(!existsSync(destination), "conflict", "Restore only into a fresh volume")
  const bundle = inspectBundle(source)
  const stage = destination + "." + token() + ".pending"
  try {
    for (const f of bundle.files) {
      copy(source, stage, f.path)
      requireThat(key(f) === key(describe(stage, f.path)), "partial")
    }
    const path = join(stage, "attache.sqlite")
    verifySnapshot(path)
    const db = new Store(path)
    try {
      db.tx(() => {
        for (const { id, data } of db.rows<Fence>("route-fence"))
          db.put("route-fence", id, { ...data, status: "frozen", epoch: data.epoch + 1, until: 0 })
        db.put("recovery", "hold", {
          from: bundle.at,
          manifest: sha(readFileSync(join(source, "manifest.json"))),
          reason: "Reconcile deltas and ambiguous receipts before resuming",
        })
      })
    } finally {
      db.close()
    }
    renameSync(stage, destination)
    return bundle
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}
export type Writer = "hermes" | "attache"
type Fence = {
  route: string
  writer: Writer
  epoch: number
  status: "active" | "frozen"
  until: number
  checkpoint?: string
  proof?: string
}
export type Handover = {
  from: Writer
  to: Writer
  epoch: number
  route: string
  drained: boolean
  approved: boolean
  receiptsVerified: boolean
  destinationVerified: boolean
  snapshot: string
  checkpoint: string
  wakeCursor: string
  ownerProof: string
  validUntil: number
}
export function unsettled(store: Store) {
  return {
    effects: store
      .rows<Effect>("effect")
      .filter((r) => ["submitted", "ambiguous"].includes(r.status))
      .map((x) => x.id),
    deliveries: store
      .rows<Letter>("outbox")
      .filter((r) => ["sending", "unknown"].includes(r.status))
      .map((x) => x.id),
  }
}
export class Fences {
  store: Store
  constructor(store: Store) {
    this.store = store
  }
  get(route: string) {
    const saved = this.store.get<Fence>("route-fence", route)
    return saved ?? { route, writer: "hermes" as const, epoch: 0, status: "active" as const, until: 0 }
  }
  freeze(route: string, writer: Writer, epoch: number) {
    return this.store.tx(() => {
      const previous = this.get(route)
      requireThat(previous.writer === writer && previous.epoch === epoch, "conflict")
      const hold: Fence = { ...previous, status: "frozen", until: 0 }
      this.store.put("route-fence", route, hold)
      return hold
    })
  }
  transfer(h: Handover) {
    return this.store.tx(() => {
      const f = this.get(h.route),
        now = this.store.clock.now(),
        pending = unsettled(this.store)
      requireThat(
        f.status === "frozen" && f.writer === h.from && h.to !== h.from && h.epoch === f.epoch,
        "conflict",
      )
      requireThat(
        h.approved &&
          h.ownerProof &&
          h.validUntil > now &&
          h.drained &&
          h.receiptsVerified &&
          h.destinationVerified &&
          !!h.snapshot &&
          !!h.checkpoint &&
          !!h.wakeCursor &&
          !sensitive(JSON.stringify(h)),
        "auth",
      )
      requireThat(!pending.effects.length && !pending.deliveries.length, "unknown")
      const next: Fence = {
        writer: h.to,
        route: h.route,
        status: "active",
        epoch: f.epoch + 1,
        proof: key(h),
        checkpoint: key(h.checkpoint, h.wakeCursor),
        until: Math.min(now + 5 * minute, h.validUntil),
      }
      this.store.put("route-fence", h.route, next)
      this.store.put(
        "handover",
        key(h.route, next.epoch),
        { ...h, ownerProof: key(h.ownerProof), at: now },
        { group: h.route },
      )
      return next
    })
  }
  eligible(route: string, writer: Writer, epoch: number) {
    const f = this.get(route)
    return (
      f.writer === writer &&
      f.epoch === epoch &&
      f.status === "active" &&
      f.until > this.store.clock.now() &&
      !this.store.get("recovery", "hold")
    )
  }
  // Only called while acquiring a current, reviewed operator transfer.
  // A process timeout never grants a new epoch or changes the writer.
  resume(route: string, epoch: number, validUntil: number) {
    const f = this.get(route),
      now = this.store.clock.now()
    const h = this.store.get<Handover & { at: number }>("handover", key(route, epoch))
    requireThat(
      f.writer === "attache" &&
        f.route === route &&
        f.epoch === epoch &&
        f.status === "active" &&
        f.proof &&
        !this.store.get("recovery", "hold") &&
        h?.to === "attache" &&
        h.route === route &&
        h.epoch === epoch - 1 &&
        h.approved &&
        h.at <= now &&
        h.validUntil === validUntil &&
        validUntil > now,
      "expired",
    )
    this.store.put("route-fence", route, { ...f, until: Math.min(validUntil, now + 5 * minute) })
  }
  renew(route: string, writer: Writer, epoch: number, proof: string) {
    return this.store.tx(() => {
      const previous = this.get(route)
      requireThat(this.eligible(route, writer, epoch) && previous.proof === proof, "expired")
      const h = this.store.get<Handover>("handover", key(route, epoch))!
      this.store.put("route-fence", route, {
        ...previous,
        until: Math.min(h.validUntil, this.store.clock.now() + 5 * minute),
      })
    })
  }
  reconcile(receipts: string[], snapshot: string, ownerProof: string) {
    const { effects, deliveries } = unsettled(this.store)
    requireThat(
      snapshot &&
        ownerProof &&
        receipts.length &&
        receipts.every(Boolean) &&
        !effects.length &&
        !deliveries.length,
      "unknown",
    )
    this.store.put("recovery", "verified", {
      digest: key(receipts, snapshot, ownerProof),
      at: this.store.clock.now(),
    })
    this.store.remove("recovery", "hold")
  }
  compare(route: string, event: string, current: string, candidate: string) {
    return this.store.add(
      "shadow",
      key(route, event),
      { current: sha(current), candidate: sha(candidate), same: current === candidate },
      { group: route, due: this.store.clock.now() + 30 * day },
    )
  }
}
