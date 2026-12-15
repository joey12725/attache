import { lstatSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { z } from "zod"
import { key, requireThat, sha, sensitive } from "../core/util.ts"
import type { Store } from "../core/store.ts"
import { routes, requiredEvidence } from "./bindings.ts"
import { approval } from "./gate.ts"
import { Fences, inspectBundle, unsettled, requireCurrentSnapshot } from "./release.ts"
import { readPrivate, type Site } from "./site.ts"

const digest = z.string().regex(/^[a-f0-9]{64}$/)
const receipt = z
  .string()
  .min(1)
  .max(200)
  .refine((v) => !sensitive(v) && !/[\r\n\0]/.test(v))
const binding = z
  .object({
    drained: z.literal(true),
    destinationVerified: z.literal(true),
    receiptsVerified: z.literal(true),
    checkpoint: receipt,
    wakeCursor: receipt,
  })
  .strict()
export const transfer = approval
  .extend({
    version: z.literal(1),
    action: z.enum(["activate", "rollback"]),
    authorizedAt: z.int().positive(),
    ownerProof: receipt,
    snapshot: digest,
    bindings: z.record(z.enum(routes), binding),
  })
  .strict()
type Document = z.infer<typeof transfer>
const reviewed = z
  .object({
    name: z.enum(requiredEvidence),
    site: z.string(),
    reviewedAt: z.int().positive(),
    result: z.literal("passed"),
    receipt,
  })
  .strict()
const projection = (doc: Document) =>
  approval.parse({ site: doc.site, epochs: doc.epochs, until: doc.until, evidence: doc.evidence })
const id = (doc: Document) => key("operator-transfer", doc)
function identity(store: Store, site: Site) {
  requireThat(
    store.get("installation", "principal") ===
      key(site.settings.installation, site.settings.profile.principalRef, site.settings.mode),
    "auth",
  )
}
function verify(site: Site, doc: Document, now: number) {
  requireThat(doc.site === key(site) && doc.authorizedAt <= now && doc.until > now, "auth")
  requireThat(!sensitive(JSON.stringify(doc)), "auth")
}
export function parseTransfer(site: Site, file: string, now: number) {
  const doc = transfer.parse(readPrivate(file))
  verify(site, doc, now)
  for (const name of requiredEvidence) {
    const path = join(dirname(file), "evidence", name + ".json")
    const stat = lstatSync(path)
    requireThat(stat.isFile() && stat.size <= 8192 && !(stat.mode & 0o077), "auth")
    const bytes = readFileSync(path)
    requireThat(sha(bytes) === doc.evidence[name], "conflict", "Review receipt changed")
    const review = reviewed.parse(JSON.parse(bytes.toString("utf8")))
    requireThat(
      review.site === doc.site && review.name === name && review.reviewedAt <= doc.authorizedAt,
      "conflict",
    )
  }
  return doc
}
function drained(store: Store) {
  const pending = unsettled(store)
  requireThat(
    !pending.effects.length && !pending.deliveries.length && !store.get("recovery", "hold"),
    "unknown",
  )
  const now = store.clock.now()
  requireThat(!store.rows<{ until: number }>("writer-claim").some((x) => x.data.until > now), "conflict")
}
export function verifyPlan(store: Store, site: Site, file: string, snapshot: string) {
  identity(store, site)
  const doc = parseTransfer(site, file, store.clock.now())
  const manifest = inspectBundle(snapshot)
  requireThat(
    sha(readFileSync(join(snapshot, "manifest.json"))) === doc.snapshot && manifest.at <= doc.authorizedAt,
    "conflict",
  )
  const fences = new Fences(store)
  drained(store)
  requireCurrentSnapshot(store, snapshot, manifest)
  for (const route of routes) {
    const previous = fences.get(route)
    requireThat(
      previous.writer === (doc.action === "activate" ? "hermes" : "attache") &&
        previous.epoch === doc.epochs[route] - 1,
      "conflict",
    )
  }
  return doc
}
// The operator has already drained the old writer and attested the external
// checks. A transaction here changes only this installation's local fences.
export function applyPlan(
  store: Store,
  site: Site,
  file: string,
  snapshot: string,
  action: Document["action"],
) {
  return store.tx(() => {
    const doc = verifyPlan(store, site, file, snapshot)
    requireThat(doc.action === action, "auth")
    verify(site, doc, store.clock.now())
    drained(store)
    const fences = new Fences(store)
    const to = action === "activate" ? "attache" : "hermes",
      from = to === "attache" ? "hermes" : "attache"
    for (const route of routes) {
      const epoch = doc.epochs[route] - 1
      fences.freeze(route, from, epoch)
      fences.transfer({
        route,
        from,
        to,
        epoch,
        approved: true,
        snapshot: doc.snapshot,
        ownerProof: doc.ownerProof,
        validUntil: doc.until,
        ...doc.bindings[route],
      })
    }
    store.put("operator", "transfer", {
      id: id(doc),
      action,
      at: store.clock.now(),
      permit: key(projection(doc)),
    })
    return projection(doc)
  })
}
export function activeApproval(store: Store, site: Site, file: string) {
  identity(store, site)
  const doc = parseTransfer(site, file, store.clock.now())
  requireThat(
    doc.action === "activate" && store.get<{ id: string }>("operator", "transfer")?.id === id(doc),
    "auth",
  )
  return projection(doc)
}
const recovery = z
  .object({
    version: z.literal(1),
    site: receipt,
    ownerProof: receipt,
    snapshot: digest,
    receipts: z.array(receipt).nonempty(),
  })
  .strict()
export function verifyRecovery(store: Store, site: Site, file: string, snapshot: string) {
  identity(store, site)
  const q = recovery.parse(readPrivate(file))
  const bundle = inspectBundle(snapshot)
  const manifest = sha(readFileSync(join(snapshot, "manifest.json")))
  const hold = store.get<{ from: number; manifest?: string }>("recovery", "hold")
  requireThat(
    q.site === key(site) && hold?.from === bundle.at && q.snapshot === manifest && hold.manifest === manifest,
    "auth",
  )
  store.tx(() => new Fences(store).reconcile(q.receipts, manifest, q.ownerProof))
}
