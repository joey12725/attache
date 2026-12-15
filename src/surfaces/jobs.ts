import type { ScheduledJobs } from "../ops/compatibility.ts"
import { z } from "zod"
import type { Runtime } from "../core/runtime.ts"
import type { Delivery, Input, Message, Run, SendEvent, Transport } from "../core/types.ts"
import { destination } from "../core/inbox.ts"
import { day, excerpt, key, requireThat, sha, token } from "../core/util.ts"
import type { Store } from "../core/store.ts"
import type { MediaVault } from "./media.ts"

const ref = z.string().min(1).max(256)
const image = z
  .object({
    type: z.literal("image"),
    mimeType: z.enum(["image/png", "image/webp", "image/jpeg", "image/gif"]),
    data: z.string().max(12_000_000),
  })
  .strict()
export const submission = z
  .object({
    id: ref,
    text: z.string().max(90_000),
    session: ref,
    images: z.array(image).max(4).optional(),
    model: z.enum(["astra", "sol", "luna", "fallback"]).optional(),
    target: z.enum(["thread", "dm", "home", "passive"]).default("thread"),
    continuation: z
      .object({ mode: z.enum(["steer", "follow_up"]), job: z.string().regex(/^[a-f0-9]{32}$/) })
      .strict()
      .optional(),
  })
  .strict()
export type Submission = z.input<typeof submission>
export type Client = {
  id: string
  role: "owner" | "device" | "job" | "worker" | "peer" | "observer" | "voice" | "source" | "display"
  environment: string
  project: string
  destinations?: Partial<Record<"dm" | "home" | "passive", string>>
}
type Job = {
  id: string
  owner: string
  binding: string
  request: string
  session: string
  revision: number
  digest: string
}
const binding = (c: Client) => key(c.id, c.role, c.environment, c.project)
export const transcript = z.array(
  z.object({ role: z.enum(["assistant", "user"]), text: z.string(), at: z.int() }),
)
export type Transcript = z.infer<typeof transcript>
export type Event = SendEvent & { seq: number }
export class JournalTransport implements Transport {
  store: Store
  constructor(store: Store) {
    this.store = store
  }
  event(request: string, event: SendEvent, revision?: number) {
    const current = this.store.get<Run>("run", request)
    if (current && (!revision || revision === current.revision))
      this.store.add("result-event", token(), event, {
        group: key(request, current.revision),
        due: this.store.clock.now() + 14 * day,
      })
  }
  async send(m: Message) {
    requireThat(m.origin.surface === "t3" && m.origin.audience === "owner", "auth")
    const delivery: Delivery = {
      id: m.id,
      remote: m.id,
      ref: destination(m.origin),
      at: this.store.clock.now(),
      textDigest: sha(m.text),
      media: [],
    }
    requireThat(!m.media.length, "missing-capability")
    this.store.tx(() => {
      if (this.store.add("result-receipt", m.id, delivery, { group: m.ref }))
        this.event(m.ref, { type: "text", text: m.text, ref: m.id }, m.revision)
    })
  }
  async inspect(m: Message) {
    return this.store.get<Delivery>("result-receipt", m.id) ?? ("absent" as const)
  }
}
export class Jobs {
  app: Runtime
  vault?: MediaVault
  scheduled?: ScheduledJobs
  constructor(app: Runtime, vault?: MediaVault) {
    this.app = app
    this.vault = vault
  }
  submit(c: Client, input: Submission) {
    requireThat(["owner", "device", "job"].includes(c.role), "auth")
    const q = submission.parse(input),
      store = this.app.store
    requireThat(this.app.open, "unavailable")
    if (c.role === "job") {
      requireThat(this.scheduled && !q.continuation, "auth")
      return this.scheduled.submit(c, q)
    }
    const session = key(this.app.settings.installation, c.id, c.environment, c.project, q.session),
      id = key(session, q.id)
    const digest = key(q)
    const existing = store.get<Job>("api-job", id)
    if (existing) {
      requireThat(existing.digest === digest && existing.binding === binding(c), "conflict")
      return existing
    }
    const prior = q.continuation ? this.get(c, q.continuation.job) : undefined
    if (prior) {
      const old = this.app.inbox.get(prior.request)
      requireThat(
        q.target === "thread" &&
          prior.session === session &&
          old?.revision === prior.revision &&
          old.origin.surface === "t3",
        "conflict",
      )
    }
    const actor = this.app.settings.profile.principalRef
    const media = (q.images ?? []).map((file, i) => {
      requireThat(this.vault, "missing-capability")
      const data = Buffer.from(file.data, "base64")
      requireThat(data.toString("base64") === file.data, "bad-input")
      return this.vault.put(data, {
        actor,
        name: "image-" + (i + 1) + "." + file.mimeType.split("/")[1],
        message: id,
        revision: 1,
        type: file.mimeType,
      })
    })
    const direct = q.target === "thread"
    const venue = direct ? c.id : c.destinations?.[q.target as "dm"]
    requireThat(venue, "auth")
    const inputTurn: Input = {
      actor,
      source: direct ? "t3" : "discord",
      venue,
      thread: direct ? session : undefined,
      event: id,
      message: id,
      text: q.text,
      media,
      model: q.model,
      at: store.clock.now(),
      audience: direct || q.target === "dm" ? "owner" : "shared",
      steering: q.continuation?.mode === "steer" ? prior?.request : undefined,
      queueAfter: q.continuation?.mode === "follow_up" ? prior?.request : undefined,
    }
    const job = store.tx(() => {
      const a = this.app.accept(inputTurn)
      const job: Job = {
        id,
        owner: c.id,
        binding: binding(c),
        request: a.request,
        session,
        revision: a.revision,
        digest,
      }
      store.add("api-job", id, job, { group: session })
      return job
    })
    void this.app.process(job.request).catch(() => store.metric(job.id, "request-recovery"))
    return job
  }
  get(c: Client, id: string) {
    const job = this.app.store.get<Job>("api-job", id)
    requireThat(
      (c.role === "device" || c.role === "owner") && job && job.owner === c.id && job.binding === binding(c),
      "auth",
    )
    return job
  }
  delivered(r: Run) {
    if (!r.proof || !r.outcome) return
    const letters = this.app.outbox.letters(String(r.payload?.group))
    return letters.length ? letters.map((l) => l.message.text).join("") : r.outcome.text
  }
  history(c: Client, thread: string): Transcript {
    requireThat(c.role === "owner" || c.role === "device", "auth")
    const session = key(this.app.settings.installation, c.id, c.environment, c.project, ref.parse(thread))
    const rows = this.app.store.rows<Job>("api-job", { group: session, newest: true, limit: 60 })
    const messages: Transcript = []
    for (const { data: j } of rows.reverse()) {
      if (j.binding !== binding(c) || j.session !== session) continue
      const r = this.app.inbox.get(j.request)
      if (
        !r ||
        r.payload?.privateReading ||
        r.revision !== j.revision ||
        r.origin.surface !== "t3" ||
        r.origin.thread !== session ||
        r.origin.venue !== c.id
      )
        continue
      const t = this.app.inbox.source(r)
      if (!t || !r.text) continue
      messages.push({ role: "user", text: excerpt(r.text, 16000), at: t.at })
      const text = this.delivered(r)
      if (text) messages.push({ role: "assistant", text: excerpt(text, 16000), at: r.updated })
    }
    return messages
  }
  status(c: Client, id: string, after = 0) {
    if (c.role === "job") {
      requireThat(this.scheduled, "auth")
      return this.scheduled.status(c, id, after)
    }
    const job = this.get(c, id)
    const r = this.app.inbox.get(job.request)!
    if (r.revision !== job.revision)
      return { state: "cancelled", events: [] as Event[], progress: "Superseded" }
    const events = this.app.store
      .rows<SendEvent>("result-event", { group: key(r.id, r.revision), after })
      .map((x) => ({ ...x.data, seq: x.seq }))
    return { state: r.state, events, progress: this.app.progress(r), text: this.delivered(r) }
  }
  cancel(c: Client, id: string) {
    if (c.role === "job") {
      requireThat(this.scheduled, "auth")
      return this.scheduled.cancel(c, id)
    }
    const job = this.get(c, id)
    requireThat(this.app.inbox.get(job.request)?.revision === job.revision, "conflict")
    return this.app.stop(job.request)
  }
}
