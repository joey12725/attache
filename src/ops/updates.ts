import { createPublicKey, verify } from "node:crypto"
import { z } from "zod"
import { readPrivate } from "../core/files.ts"
import { bounded, canonical, key, requireThat, sha } from "../core/util.ts"
import type { Store } from "../core/store.ts"
import { guide, Manuals, topics } from "../tools/knowledge.ts"
import {
  hoursFormat,
  verifyHours,
  type HoursFormat,
  type HoursPort,
  type Venues,
} from "../surfaces/venues.ts"
import type { Site } from "./site.ts"

// A pinned operator key signs a complete overlay against the reviewed image.
// No script, credential, URL, service, account, effect or lens name is loadable.
const overlay = z
  .object({
    sequence: z.int().positive(),
    guides: z.partialRecord(topics, guide),
    hours: hoursFormat.optional(),
  })
  .strict()
const payload = overlay
  .extend({
    type: z.literal("attache.update.v1"),
    site: z.string().regex(/^[0-9a-f]{32}$/),
    base: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict()
const signed = z.object({ payload, signature: z.string().regex(/^[a-f0-9]{128}$/) }).strict()
type Signed = z.output<typeof signed>
type Accepted = { signed: Signed; adapter: string }
type Config = NonNullable<Site["updates"]>
export function prepareUpdate(site: Site, data: unknown) {
  const draft = overlay.parse(data)
  requireThat(site.updates && !!site.hoursLens === !!draft.hours, "missing-capability")
  return payload.parse({ ...draft, type: "attache.update.v1", site: key(site), base: new Manuals().revision })
}
export const updateBytes = (value: unknown) => Buffer.from(canonical(payload.parse(value)) + "\n")
export function verifyUpdate(input: unknown, config: Config, site: string, hasHours: boolean) {
  const doc = signed.parse(input),
    data = doc.payload
  requireThat(data.site === site && !!data.hours === hasHours, "auth")
  const publicKey = createPublicKey({
    format: "jwk",
    key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(config.publicKey, "hex").toString("base64url") },
  })
  const bytes = updateBytes(data)
  requireThat(verify(null, bytes, publicKey, Buffer.from(doc.signature, "hex")), "auth")
  const base = new Manuals()
  requireThat(base.revision === data.base, "conflict")
  const manuals = Object.keys(data.guides).length ? new Manuals({ ...base.entries, ...data.guides }) : base
  return { signed: doc, manuals, digest: sha(bytes) }
}

type Ports = {
  store: Store
  site: string
  config: Config
  manuals: Manuals
  admit: () => void
  venues?: Venues
  hours?: (format: HoursFormat) => HoursPort
}
export class LiveUpdates {
  ports: Ports
  sequence = 0
  format: HoursFormat = "milliseconds"
  constructor(ports: Ports) {
    requireThat(!!ports.venues === !!ports.hours, "missing-capability")
    this.ports = ports
    const accepted = ports.store.get<Accepted>("approved-update", ports.site)
    if (accepted) {
      const restored = verifyUpdate(accepted.signed, ports.config, ports.site, !!ports.venues)
      const read = restored.signed.payload.hours ? ports.hours!(restored.signed.payload.hours) : undefined
      ports.admit()
      this.publish(restored, read, accepted.adapter)
    }
  }
  private publish(next: ReturnType<typeof verifyUpdate>, read: HoursPort | undefined, adapter: string) {
    const { venues, manuals } = this.ports
    manuals.publish(next.manuals)
    if (venues && read) {
      venues.read = read
      venues.revision = adapter
      this.format = next.signed.payload.hours!
    }
    this.sequence = next.signed.payload.sequence
  }
  async reload(signal: AbortSignal) {
    const { store, site, config, venues, admit, hours } = this.ports
    signal.throwIfAborted()
    admit()
    const next = verifyUpdate(readPrivate(config.file), config, site, !!venues)
    const before = this.sequence,
      { sequence, hours: format } = next.signed.payload
    const current = store.get<Accepted>("approved-update", site)
    if (sequence === before && current && canonical(current.signed) === canonical(next.signed))
      return "unchanged"
    requireThat(sequence > before, "conflict")
    const changed = format && format !== this.format
    const read = changed ? hours!(format) : undefined
    if (read) {
      const rows = await bounded(2500, read, signal)
      verifyHours(rows, store.clock.now())
    }
    // Nothing from a failed probe can affect the running service. Recheck
    // authority, the selected file, the process and the durable revision
    // immediately before the synchronous transaction and pointer swap.
    signal.throwIfAborted()
    requireThat(canonical(readPrivate(config.file)) === canonical(next.signed), "conflict")
    const adapter = changed ? next.digest : (venues?.revision ?? "initial")
    store.tx(() => {
      admit()
      const active = store.get<Accepted>("approved-update", site)
      requireThat(this.sequence === before && (active?.signed.payload.sequence ?? 0) === before, "conflict")
      store.put("approved-update", site, { signed: next.signed, adapter })
      store.metric("operator", "update", { sequence, digest: next.digest })
    })
    this.publish(next, read, adapter)
    return "activated"
  }
}
