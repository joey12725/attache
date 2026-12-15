// Proposed internal boundaries. They do not imply a particular service wire format.
export type ID = string
export type Instant = string // UTC ISO 8601. Keep local zone separately.
export type Surface =
  | "discord"
  | "discord-voice"
  | "speaker"
  | "clock"
  | "glasses"
  | "tv"
  | "t3"
  | "peer"
  | "wave"
  | "scheduled"
  | "event"
export type Origin = {
  principal: ID
  installation: ID
  surface: Surface
  venue: ID
  thread?: ID
  message: ID
  audience: "owner" | "shared" | "external" | "internal"
}
export type Evidence = {
  ref: ID
  revision: ID
  observedAt: Instant
  knownAt: Instant
  validUntil?: Instant
  actor?: ID
  source: string
  visibility: "private" | "owner-renderable" | "shareable-in-scope"
}
export type Envelope = {
  origin: Origin
  authenticatedActor: ID | null
  sender: "owner" | "worker" | "peer" | "service" | "unknown"
  eventId: ID
  occurredAt: Instant
  receivedAt: Instant
  zone: string
  revision: number
  replyTo?: ID
  textRef?: ID
  media: { ref: ID; digest: string; type: string; bytes: number; expiresAt?: Instant }[]
  focus?: Evidence
}
export type Capability =
  | "read"
  | "prepare"
  | "internal-write"
  | "device"
  | "communicate"
  | "spend"
  | "publish"
  | "disclose"
  | "host"
  | "delete"
export type Grant = {
  id: ID
  basis: "standing" | "explicit"
  source: Evidence
  principal: ID
  operation: Capability
  resource: ID
  argumentsDigest: string
  expiresAt?: Instant
  revokedAt?: Instant
}
export type Effect = {
  key: ID
  intentId: ID
  revision: number
  capability: Capability
  grantRef: ID
  argsRef: ID
  target: ID
  status: "reserved" | "submitted" | "ambiguous" | "verified" | "cancelled" | "failed"
  proofs: Evidence[]
}
export type Receipt = {
  effect: ID
  target: ID
  revision: number
  observed: Evidence
  result: "queued" | "applied" | "delivered" | "accepted" | "complete" | "partial" | "absent"
  mediaDigests?: string[]
  link?: string
}
export type Wake = {
  id: ID
  source: string
  filterRef: ID
  debounceMs: number
  destination: Origin
  actionRef: ID
  dueAt?: Instant
  expiresAt?: Instant
  catchUp: "none" | "once" | "all"
}
type Assignment = {
  id: ID
  request: Evidence
  owner: ID
  origin: Origin
  revision: number
  acceptance: string[]
  runId: ID
  parentId?: ID
  checkpoint?: Evidence
}
export type Work = Assignment &
  (
    | { state: "backlog" }
    | { state: "running"; leaseUntil: Instant; generation: number }
    | { state: "waiting"; wake: Wake }
    | { state: "needs-owner"; questionRef: ID; expiresAt: Instant }
    | { state: "done"; receipts: [Receipt, ...Receipt[]] }
    | { state: "failed" | "cancelled"; reason: string }
  )
export type BriefItem = {
  n: number
  key: ID
  section:
    | "headline"
    | "today"
    | "loose-ends"
    | "news"
    | "events"
    | "reach-out"
    | "made"
    | "odds"
    | "skipped"
    | "jobs"
  factHash: string
  evidence: Evidence[]
  spoken: string
  card: string
  links: string[]
  actionRef?: ID
  sensitivity: "owner" | "shared-safe"
}
export type Brief = {
  id: ID
  date: string
  zone: string
  fromCutoff: Instant
  through: Instant
  revision: number
  items: BriefItem[]
  sections: Partial<Record<BriefItem["section"], "present" | "empty" | "degraded">>
}
export interface Adapter<T, R> {
  read(
    query: T,
    signal: AbortSignal,
  ): Promise<{ state: "fresh" | "stale" | "empty" | "unavailable"; value?: R; proof: Evidence[] }>
  commit(effect: Effect, grant: Grant, signal: AbortSignal): Promise<Receipt>
  reconcile(effect: Effect, signal: AbortSignal): Promise<Receipt | "unknown">
}
export type WorkerBrief = {
  ownerGoal: string
  project: ID
  device: ID
  revision: number
  inputRefs: Evidence[]
  constraints: string[]
  nonGoals: string[]
  grantRefs: ID[]
  acceptance: string[]
  model: string
  effort: string
  maxWorkers: number
  stopWhen: string
  returnTo: Origin
}
export type PeerProposal = {
  id: ID
  authenticatedPeer: ID
  purpose: string
  grantRef: ID
  expiresAt: Instant
  round: number
  zone: string
  slots: { start: Instant; end: Instant }[]
  state: "proposed" | "countered" | "withdrawn" | "expired" | "awaiting-owner" | "confirmed"
}
