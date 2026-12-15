import { z } from "zod"
import type { Store } from "../core/store.ts"
import { key, minute, requireThat, token } from "../core/util.ts"
import { Fences } from "./release.ts"
import { requiredEvidence, routes, type RouteName } from "./bindings.ts"
import type { Fetcher } from "../adapters/http.ts"

export const approval = z
  .object({
    site: z.string().regex(/^[a-f0-9]{32}$/),
    until: z.int().positive(),
    evidence: z.record(z.enum(requiredEvidence), z.string().regex(/^[a-f0-9]{64}$/)),
    epochs: z.record(z.enum(routes), z.int().positive()),
  })
  .strict()

type Claim = { instance: string; epoch: number; until: number }
type Permit = z.infer<typeof approval>
type Transfer = { action: string; permit: string; id: string }
// Local process leases fence accidental double starts. They do not replace the
// old writer's drain, externally verified checkpoints or operator approval.
export class Gate {
  store: Store
  fences: Fences
  instance = token()
  site: string
  permit?: Permit
  transfer?: string
  private digest?: string
  constructor(store: Store, configuration: unknown) {
    this.store = store
    this.fences = new Fences(store)
    this.site = key(configuration)
  }
  acquire(input: unknown) {
    const permit = approval.parse(input),
      now = this.store.clock.now()
    requireThat(permit.site === this.site && permit.until > now, "auth")
    const digest = key(permit)
    const transfer = this.store.tx(() => {
      const current = this.store.get<Transfer>("operator", "transfer")
      const approved = current?.action === "activate" && current.permit === digest && !!current.id
      requireThat(current === undefined || approved, "auth")
      for (const route of routes) {
        const epoch = permit.epochs[route]
        const claim = this.store.get<Claim>("writer-claim", route)
        requireThat(
          !claim || claim.instance === this.instance || claim.until <= now || claim.epoch < epoch,
          "conflict",
        )
        if (approved && !this.fences.eligible(route, "attache", epoch))
          this.fences.resume(route, epoch, permit.until)
        requireThat(this.fences.eligible(route, "attache", epoch), "expired")
        this.store.put("writer-claim", route, { instance: this.instance, epoch, until: now + 15_000 })
      }
      return current?.id
    })
    this.transfer = transfer
    this.digest = digest
    this.permit = permit
  }
  assert(route: RouteName) {
    const now = this.store.clock.now(),
      permit = this.permit
    const claim = this.store.get<Claim>("writer-claim", route)
    const current = this.store.get<Transfer>("operator", "transfer")
    requireThat(
      permit &&
        this.transfer === current?.id &&
        (!current || (current.action === "activate" && current.permit === this.digest)) &&
        permit.until > now &&
        claim?.instance === this.instance &&
        claim.until > now &&
        claim.epoch === permit.epochs[route] &&
        this.fences.eligible(route, "attache", claim.epoch),
      "expired",
      "The active writer lease is missing or expired",
    )
  }
  renew() {
    this.store.tx(() => {
      for (const route of routes) {
        this.assert(route)
        const { proof, epoch, until } = this.fences.get(route)
        requireThat(proof, "auth")
        if (until - this.store.clock.now() < 2 * minute) this.fences.renew(route, "attache", epoch, proof)
        this.store.put("writer-claim", route, {
          instance: this.instance,
          epoch,
          until: this.store.clock.now() + 15000,
        })
      }
    })
  }
  release() {
    this.permit = undefined
    this.transfer = undefined
    this.digest = undefined
    this.store.tx(() => {
      for (const route of routes)
        if (this.store.get<Claim>("writer-claim", route)?.instance === this.instance)
          this.store.remove("writer-claim", route)
    })
  }
  fetch(route: RouteName, delegate: Fetcher = fetch): Fetcher {
    const guarded: Fetcher = async (url, init) => {
      guarded.assertReady!()
      return delegate(url, init)
    }
    guarded.assertReady = () => {
      this.assert(route)
      delegate.assertReady?.()
    }
    return guarded
  }
}
