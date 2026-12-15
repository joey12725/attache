import { z } from "zod"
import { surface, type Model } from "./settings.ts"
import type { Origin, Evidence, Surface, WorkerBrief, Capability, Grant } from "../../spec/contracts.ts"
export type { Origin, Evidence, Surface, WorkerBrief, Capability, Grant }

const id = z.string().min(1).max(256)
export const mediaSchema = z
  .object({
    name: id,
    ref: id,
    type: id,
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    bytes: z.int().nonnegative(),
    message: id,
    revision: z.int().positive(),
    expiresAt: z.int().positive(),
  })
  .strict()
export type Media = z.infer<typeof mediaSchema>

// Surface drivers authenticate and bind the audience, room and device before
// creating this value. There is deliberately no endpoint accepting raw Turns.
export const turnSchema = z
  .object({
    actor: id,
    source: surface,
    venue: id,
    thread: id.optional(),
    event: id,
    message: id,
    revision: z.int().positive().default(1),
    at: z.int().nonnegative(),
    audience: z.enum(["owner", "shared"]).default("owner"),
    text: z.string().max(100_000),
    attachmentCount: z.int().nonnegative().max(100).optional(),
    attachmentSlots: z.array(z.int().min(0).max(99)).max(20).optional(),
    media: z.array(mediaSchema).max(20).default([]),
    reply: z
      .object({ message: id, venue: id, thread: id.optional(), revision: z.int().positive().optional() })
      .strict()
      .optional(),
    room: id.optional(),
    device: id.optional(),
    consent: z.boolean().optional(),
    direct: z.boolean().default(true),
    selection: id.optional(),
    model: z.enum(["astra", "luna", "sol", "fallback"]).optional(),
    steering: id.optional(),
    queueAfter: id.optional(),
  })
  .strict()
export type Turn = z.infer<typeof turnSchema>
export type Input = z.input<typeof turnSchema>
export type Accepted = {
  event: string
  request: string
  revision: number
  duplicate: boolean
  stale?: boolean
}
export type Focus = {
  session: string
  active?: string
  last?: string
  latestAt: number
  model?: Model
  selection?: string
  parent?: string
}
export const terminal = new Set(["done", "cancelled", "failed"])
export type RunState =
  "backlog" | "running" | "waiting" | "needs-owner" | "delivering" | "done" | "cancelled" | "failed"
export type Run = {
  id: string
  revision: number
  generation: number
  attempt: number
  state: RunState
  origin: Origin
  focus: string
  session: string
  source: string
  current: string
  text: string
  media: Media[]
  upload?: { expected: number; positions: number[]; ambiguous?: boolean }
  created: number
  updated: number
  progress: string
  remaining: string
  intent: "turn" | "worker" | "reminder" | "obligation" | "repair" | "errand"
  deadline?: number
  due?: number
  lease?: number
  dependency?: string
  queueRoot?: string
  parent?: string
  decision?: string
  worker?: string
  plane?: { id: string; key: string; url: string }
  outcome?: Outcome
  proof?: string
  error?: string
  payload?: Record<string, unknown>
  lastFailure?: string
  failures?: number
}
export type Outcome = {
  text: string
  url?: string
  media?: Media[]
  evidence?: string[]
  failed?: boolean
  private?: boolean
  offer?: string
}
export type Message = {
  id: string
  ref: string
  revision: number
  origin: Origin
  text: string
  media: Media[]
  part: number
  edition?: string
  kind: "answer" | "ack" | "notice" | "decision" | "report" | "mirror"
}
export type Delivery = {
  remote: string
  ref: string
  id: string
  textDigest: string
  media: { id: string; digest: string }[]
  at: number
}
export type Observed<T> = T | "absent" | "unknown"
export interface Transport {
  send(message: Message, signal: AbortSignal, eligible?: () => boolean): Promise<void>
  inspect(message: Message, signal: AbortSignal): Promise<Observed<Delivery>>
}
export type Projection = {
  request: string
  revision: number
  version: string
  excerpt: string
  source: string
  when: number
  deadline?: number
  acceptance: string[]
  state: RunState
  progress: string
  remaining: string
  result?: string
  receipt?: string
  wait?: number
  assignee: "assistant" | "principal"
  parent?: string
}
export type Issue = {
  id: string
  key: string
  url: string
  request: string
  revision: number
  version: string
}
export interface Board {
  lookup(request: string, signal: AbortSignal): Promise<Observed<Issue>>
  upsert(
    item: Projection,
    previous: Issue | undefined,
    signal: AbortSignal,
    eligible?: () => boolean,
  ): Promise<void>
}
export type Artifact = {
  url: string
  digest: string
  kind: "page" | "build" | "file"
  revision: number
  summary: string
  tests?: string[]
  proof?: string
}
export type Child = {
  id: string
  key: string
  owner: string
  instance?: string
  state: "running" | "question" | "failed" | "complete" | "settled" | "cancelled"
  at: number
  progress: string
  question?: string
  artifact?: Artifact
}
export interface Runner {
  resolveModel?: (
    family: string,
    effort: WorkerBrief["effort"],
    signal: AbortSignal,
    refresh?: boolean,
  ) => Promise<string>
  start(id: string, brief: WorkerBrief & { request: string }, signal: AbortSignal): Promise<void>
  read(id: string, signal: AbortSignal, purpose?: "cancel"): Promise<Observed<Child>>
  control(
    id: string,
    op: "cancel" | "settle" | "answer" | "revise",
    signal: AbortSignal,
    detail?: string,
    expected?: string,
  ): Promise<void>
  review(
    artifact: Artifact,
    run: Run,
    signal: AbortSignal,
  ): Promise<{
    ok: boolean
    proof: string
    defect?: string
    pending?: "review" | "readback" | "work"
    // Where the reviewed result was published, when that differs from the worker's link.
    url?: string
  }>
}
export type Selection = {
  ref: string
  revision: number
  source: string
  at: number
  expires: number
  device: string
  kind: "item" | "view" | "result" | "report"
  label: string
  url?: string
  details?: Record<string, string>
}
export type Busy = { request: string; revision: number; generation: number }
export type SendEvent = {
  type: "text" | "tool-start" | "tool-end" | "checkpoint"
  text: string
  ref?: string
}
