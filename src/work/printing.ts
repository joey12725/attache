import { z } from "zod"
import type { Context, Runtime } from "../core/runtime.ts"
import type { Run, Outcome, Media } from "../core/types.ts"
import { bounded, day, key, minute, requireThat, sensitive, sha, token } from "../core/util.ts"
import { revisionOf } from "../core/inbox.ts"
import type { MediaVault } from "../surfaces/media.ts"
import { operationDigest, type Committer, type Effect, type Operation } from "./authority.ts"
import { printCheck } from "./errands.ts"
import { waitForReceipt, lateReceipts } from "./receipts.ts"

const field = z
  .string()
  .trim()
  .min(1)
  .max(700)
  .refine(
    (x) =>
      !sensitive(x) &&
      !/(?:https?:|@|[\x00-\x08\x0b-\x1f\x7f]|password|passphrase|api key|token|credential|payment|pin code|waive|bypass|override)/i.test(
        x,
      ),
  )
const safeName = z.string().regex(/^[a-z][a-z0-9_]{1,60}$/i)
const checkbox = z
  .object({
    type: z.literal("boolean"),
    title: field.optional(),
    description: field.optional(),
    default: z.boolean().optional(),
  })
  .strict()
export const hardwareForm = z
  .object({
    mode: z.literal("form").optional(),
    message: field,
    requestedSchema: z
      .object({
        type: z.literal("object"),
        properties: z.record(safeName, checkbox),
        required: z.array(safeName).min(1).max(5),
        additionalProperties: z.literal(false).optional(),
      })
      .strict(),
  })
  .strict()
  .refine((q) => {
    const fields = q.requestedSchema.required
    return (
      fields.length === new Set(fields).size &&
      fields.every((k) => Object.hasOwn(q.requestedSchema.properties, k)) &&
      fields.some((k) => /bed|plate/i.test(k + " " + JSON.stringify(q.requestedSchema.properties[k]))) &&
      fields.every((k) =>
        /bed|plate|printer|hardware|nozzle|slot|material|filament|loaded|ready|confirm|safety|area|time|duration|grams/i.test(
          k,
        ),
      ) &&
      !sensitive(JSON.stringify(q))
    )
  })
export type PrintPlan = {
  id: string
  target: string
  fileSHA: string
  material: "PLA"
  slot: string
  color: string
  at: number
  expires: number
  grams: number
  seconds: number
}
export type PrinterState = {
  target: string
  checked: number
  state: "idle" | "printing" | "complete" | "offline" | "paused" | "error"
  fileSHA?: string
  progress?: number
  job?: string
  started?: number
  plan?: string
}
export type Photo = { at: number; type: "image/jpeg" | "image/png"; bytes: Buffer }
export interface PrinterPort {
  target: string
  cleanup?: () => Promise<void>
  status: (signal: AbortSignal) => Promise<PrinterState>
  camera: (signal: AbortSignal) => Promise<Photo>
  prepare: (file: Buffer, slot: string, color: string, signal: AbortSignal) => Promise<PrintPlan>
  recheck: (
    plan: PrintPlan,
    signal: AbortSignal,
  ) => Promise<{ at: number; idle: boolean; loaded: boolean; sha: string }>
  dispatch: (
    plan: PrintPlan,
    form: (raw: unknown, signal: AbortSignal) => Promise<Record<string, boolean> | undefined>,
    signal: AbortSignal,
  ) => Promise<void>
}
export type Confirmation = {
  id: string
  request: string
  revision: number
  expires: number
  remote?: string
  owner: string
  venue: string
  digest: string
}
// "printer", or the connected printer's configured name, as in "Workshop
// status" or "is the Workshop printer busy".
function printerWord(target?: string) {
  const name = target?.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return "(?:printer|print" + (name ? "|" + name + "(?: printer)?" : "") + ")"
}
const status = (target?: string) => {
  const p = printerWord(target)
  return new RegExp(
    "^(?:how(?:'s| is) (?:the |my )?(?:print|printer)(?: doing)?|" +
      p +
      " status|is (?:the )?" +
      p +
      " (?:busy|idle|printing|done))[.?]?$",
    "i",
  )
}
const bed = (target?: string) =>
  new RegExp(
    "^(?:show|check|inspect|look at)(?: me)? (?:my |the )?" + printerWord(target) + " bed(?: camera)?[.?]?$",
    "i",
  )
const send =
  /^(?:please )?(?:start )?print(?:ing)? (?:this|that|the file) on (?:the )?([a-z0-9-]+) (?:in|with) ([a-z][a-z -]{0,28}) pla (?:in |from )?(?:slot )?([a-z][a-z0-9-]{0,8})[.!]?$/i
const fail = (text: string): Outcome => ({ text, private: true, failed: true })
type Answer = { id: string; at: number; accepted: boolean }
type Job = {
  plan: PrintPlan
  file: Media
  source: string
  grant: string
  effect: string
  request: string
  revision: number
  approval?: Answer
  blocker?: string
}
const expiry = 20 * minute
export class Printing {
  runtime: Runtime
  vault: MediaVault
  port?: PrinterPort
  sessions = new Map<string, { answer: (x: Answer) => void }>()
  active = new Map<string, { controller: AbortController; pending: Promise<void>; revision: number }>()
  constructor(runtime: Runtime, vault: MediaVault, port?: PrinterPort) {
    this.runtime = runtime
    this.vault = vault
    this.port = port
  }
  get store() {
    return this.runtime.store
  }
  invalidate(run: Run) {
    const current = this.active.get(run.id)
    if (current && (current.revision !== run.revision || run.state === "cancelled"))
      current.controller.abort()
  }
  async drain() {
    for (const item of this.active.values()) item.controller.abort()
    await Promise.allSettled([...this.active.values()].map((x) => x.pending))
  }
  async inspect(signal: AbortSignal) {
    requireThat(this.port, "missing-capability")
    const r = await bounded(3000, (s) => this.port!.status(s), signal)
    const now = this.store.clock.now()
    requireThat(r.target === this.port.target && r.checked <= now && now - r.checked < minute, "expired")
    return r
  }
  async photo(turn: Context["turn"], s: AbortSignal) {
    const pic = await bounded(3500, (x) => this.port!.camera(x), s),
      now = this.store.clock.now()
    requireThat(
      pic.at <= now &&
        now - pic.at < 15_000 &&
        pic.bytes.length > 64 &&
        pic.bytes.length < 8_000_000 &&
        (pic.type === "image/jpeg"
          ? pic.bytes.readUInt16BE(0) === 0xffd8
          : pic.bytes.readUInt32BE(0) === 0x89504e47),
      "partial",
    )
    return this.vault.put(pic.bytes, {
      actor: turn.actor,
      message: turn.message,
      revision: turn.revision,
      type: pic.type,
      expiry: now + 2 * minute,
      name: "printer-bed." + (pic.type === "image/jpeg" ? "jpg" : "png"),
    })
  }
  answer(id: string, actor: string, venue: string, remote: string, event: string, accept: boolean) {
    const f = this.store.get<Confirmation>("print-form", id),
      pending = this.sessions.get(id),
      now = this.store.clock.now()
    if (
      !f ||
      !pending ||
      f.venue !== venue ||
      f.owner !== actor ||
      !f.remote ||
      f.remote !== remote ||
      f.expires <= now ||
      !event
    )
      return false
    const run = this.runtime.inbox.get(f.request)
    if (!run || run.revision !== f.revision || run.state !== "waiting" || !this.runtime.open) return false
    const response = { id: key(event, id, remote, actor), at: now, accepted: accept }
    if (!this.store.add("print-answer", id, response, { due: now + day })) return false
    this.sessions.delete(id)
    pending.answer(response)
    return true
  }
  private async confirm(ctx: Context, job: Job, raw: unknown, signal: AbortSignal) {
    const { runtime, fence, turn } = ctx,
      run = runtime.inbox.current(fence),
      q = hardwareForm.safeParse(raw)
    const now = this.store.clock.now()
    if (!run || run.state !== "waiting" || signal.aborted || job.approval) return
    if (!q.success) {
      job.blocker = "The printer’s hardware form needs a different kind of answer."
      return
    }
    if (now >= job.plan.expires) {
      job.blocker = "The printer’s confirmation expired."
      return
    }
    const { message, requestedSchema: schema } = q.data,
      p = job.plan,
      id = token()
    const labels = schema.required.map((k) =>
      [schema.properties[k].title ?? k.replaceAll("_", " "), schema.properties[k].description]
        .filter(Boolean)
        .join(" — "),
    )
    const prompt = [
      p.target +
        " · " +
        p.color +
        " PLA · " +
        p.slot +
        " · " +
        p.grams +
        " g · " +
        Math.ceil(p.seconds / 60) +
        " min",
      job.file.name + " · " + p.fileSHA.slice(0, 12),
      message,
      ...labels.map((x) => "• " + x),
      "Confirm only if every check above is true and the bed is clear.",
    ].join("\n")
    requireThat(prompt.length < 1800 && !sensitive(prompt), "auth")
    const photo = await this.photo(turn, signal)
    const f: Confirmation = {
      id,
      request: run.id,
      revision: run.revision,
      owner: turn.actor,
      venue: turn.venue,
      expires: Math.min(p.expires, now + expiry),
      digest: key(p, q.data, photo.digest),
    }
    this.store.add("print-form", id, f, { group: revisionOf(run), due: f.expires })
    const group = runtime.outbox.stage({
      ref: run.id,
      revision: run.revision,
      origin: runtime.privateOrigin(run),
      kind: "notice",
      text: prompt,
      edition: "printer." + id,
      media: [photo],
    })
    try {
      const state = await runtime.outbox.flush(
        group,
        (m) =>
          runtime.eligible(m) &&
          !!runtime.inbox.current(fence) &&
          !signal.aborted &&
          this.store.clock.now() < f.expires,
      )
      const letter = runtime.outbox.letters(group)[0]
      requireThat(
        state === "delivered" && letter?.receipt && runtime.inbox.current(fence) && !signal.aborted,
        "partial",
      )
      f.remote = letter.receipt.remote
      this.store.put("print-form", id, f, { group: revisionOf(run), due: f.expires })
      const answer = await bounded(
        Math.max(1, f.expires - this.store.clock.now()),
        () => new Promise<Answer>((resolve) => this.sessions.set(id, { answer: resolve })),
        signal,
      )
      if (this.store.clock.now() >= f.expires) {
        job.blocker = "The printer’s confirmation expired."
        return
      }
      if (!answer.accepted) {
        job.blocker = "You declined the hardware check."
        return
      }
      if (signal.aborted || !runtime.inbox.current(fence)) return
      const check = await bounded(4000, (s) => this.port!.recheck(p, s), signal)
      const current = this.store.clock.now(),
        op = this.operation(p)
      const proof = printCheck(
        op,
        {
          target: p.target,
          material: p.material,
          fileSHA: check.sha,
          idle: check.idle,
          clearBed: true,
          bedProof: answer.id,
          at: check.at,
          form: { accepted: answer.accepted, expires: f.expires },
        },
        current,
      )
      if (!check.loaded || !proof.ready)
        job.blocker = !check.loaded ? "The loaded slot or material changed." : proof.blocker
      requireThat(
        check.loaded &&
          check.at >= answer.at - 1000 &&
          check.at <= current &&
          current - check.at < 15_000 &&
          proof.ready &&
          !signal.aborted,
        "expired",
      )
      runtime.authority.resolve(fence, op, job.grant)
      job.approval = answer
      this.store.put("print-job", job.effect, job, { group: run.id, due: p.expires + 14 * day })
      return Object.fromEntries(schema.required.map((k) => [k, true]))
    } catch {
      if (this.store.clock.now() >= f.expires) job.blocker = "The printer’s confirmation expired."
      return
    } finally {
      this.sessions.delete(id)
      this.store.remove("print-form", id)
    }
  }
  operation(p: PrintPlan): Operation {
    return {
      action: "print",
      capability: "device",
      target: p.target,
      args: {
        plan: p.id,
        fileSHA: p.fileSHA,
        material: p.material,
        slot: p.slot,
        color: p.color,
        grams: p.grams,
        seconds: p.seconds,
      },
    }
  }
  adapter(ctx?: Context, job?: Job): Committer {
    return {
      commit: async (id, op, grant, signal) => {
        requireThat(
          ctx &&
            job &&
            this.port &&
            id === job.effect &&
            grant.id === job.grant &&
            grant.basis === "explicit" &&
            this.port.target === op.target &&
            operationDigest(this.operation(job.plan)) === grant.argumentsDigest,
          "auth",
        )
        requireThat(
          this.store.add("print-once", job.plan.target + "." + job.plan.id, id, {
            due: job.plan.expires + 14 * day,
          }),
          "conflict",
        )
        await this.port.dispatch(
          job.plan,
          (q, s) => this.confirm(ctx, job, q, AbortSignal.any([signal, s])),
          signal,
        )
      },
      reconcile: async (id, op, signal) => {
        const j = this.store.get<Job>("print-job", id)
        if (!j?.approval?.accepted) return "absent"
        requireThat(
          j.effect === id && operationDigest(op) === operationDigest(this.operation(j.plan)),
          "conflict",
        )
        const observed = await this.inspect(signal)
        if (
          observed.checked < j.approval.at ||
          observed.fileSHA !== j.plan.fileSHA ||
          observed.target !== j.plan.target ||
          (observed.plan !== undefined
            ? observed.plan !== j.plan.id
            : observed.started === undefined ||
              observed.started < j.approval.at ||
              observed.started > observed.checked) ||
          !observed.job ||
          !observed.progress ||
          observed.progress <= 0 ||
          observed.progress > 100 ||
          !["printing", "complete"].includes(observed.state) ||
          (observed.state === "complete" && observed.progress !== 100)
        )
          return "unknown"
        return {
          key: id,
          target: j.plan.target,
          ref: key(observed.job, observed.fileSHA, observed.progress),
          at: observed.checked,
          state: observed.state === "complete" ? "complete" : "applied",
        }
      },
    }
  }
  async settle(ctx: Context, job: Job, effect?: Effect): Promise<Outcome | undefined> {
    const { runtime, fence } = ctx
    requireThat(runtime.inbox.current(fence), "cancelled")
    if (effect?.state === "verified" && effect.proof) {
      const progress =
        effect.proof.state === "complete"
          ? " finished the print."
          : " started printing. I verified progress on the matching file."
      return { text: job.plan.target + progress, evidence: [effect.proof.ref], private: true }
    }
    if (!job.approval) {
      const fallback = fail(
        (job.blocker ?? "The printer’s hardware confirmation didn’t complete.") +
          " I kept the prepared file and didn’t authorize a start.",
      )
      try {
        this.vault.read(job.file, ctx.turn.actor)
        fallback.media = [job.file]
      } catch {}
      return fallback
    }
    if (
      !effect ||
      effect.state === "failed" ||
      (ctx.run.deadline !== undefined && ctx.run.deadline <= this.store.clock.now())
    )
      return fail("The printer hasn’t confirmed progress on that file. I won’t submit it again.")
    await waitForReceipt(ctx, {
      action: "print",
      effect: job.effect,
      progress: "Start unconfirmed",
      next: "Verify exact job and positive progress on the printer",
      notice: "I’m checking for progress on that file. I won’t send it twice.",
      until: this.store.clock.now() + 10 * minute,
    })
  }
  async handle(ctx: Context): Promise<Outcome | undefined> {
    const { run, turn, signal, runtime, fence } = ctx,
      text = run.text.trim()
    const pending = run.payload?.errand === "print",
      request = send.exec(text)
    if (
      !pending &&
      !request &&
      !status(this.port?.target).test(text) &&
      !bed(this.port?.target).test(text) &&
      !/^print (?:this|that|the file) on /i.test(text)
    )
      return
    requireThat(
      turn.actor === runtime.settings.profile.principalRef &&
        turn.direct &&
        turn.audience === "owner" &&
        turn.source === "discord" &&
        turn.venue === runtime.settings.privateVenue &&
        turn.text.trim() === text,
      "auth",
    )
    if (!this.port) return fail("The printer isn’t connected here.")
    if (status(this.port.target).test(text)) {
      const observed = await this.inspect(signal)
      return {
        text:
          observed.target +
          " · " +
          observed.state +
          (observed.progress !== undefined ? " · " + observed.progress + "%" : ""),
        private: true,
        evidence: [key(observed)],
      }
    }
    if (bed(this.port.target).test(text))
      return {
        text: "Current bed view · " + this.port.target,
        media: [await this.photo(turn, signal)],
        private: true,
      }
    if (pending) {
      const id = String(run.payload?.effect),
        j = this.store.get<Job>("print-job", id),
        e = this.store.get<Effect>("effect", id)
      requireThat(j && j.request === run.id && j.revision === run.revision, "conflict")
      return this.settle(ctx, j, e && (await runtime.authority.reconcile(e, this.adapter())))
    }
    if (!request)
      return fail("Which file, printer, PLA color and physical slot? I need the exact prepared G-code.")
    const [_, target, color, slot] = request
    requireThat(
      target.toLowerCase() === this.port.target.toLowerCase() &&
        this.store.clock.now() - turn.at < 30 * minute &&
        turn.at <= this.store.clock.now(),
      "auth",
    )
    if (
      this.store
        .rows<Effect>("effect", { group: run.id })
        .some(
          (x) =>
            x.data.scope.action === "print" && ["verified", "submitted", "ambiguous"].includes(x.data.state),
        )
    )
      return fail("The previous print was already submitted. I won’t start a second job from an edit.")
    if (this.active.size) return fail("There’s another print waiting for confirmation.")
    const files = this.vault.resolve(turn)
    if (files.length !== 1 || !files[0].name.toLowerCase().endsWith(".gcode"))
      return fail("Attach the single prepared .gcode file for that printer.")
    const file = files[0],
      bytes = this.vault.read(file, turn.actor)
    requireThat(
      /^[\p{L}\d_ +().-]+$/u.test(file.name) &&
        bytes.length < 16_000_000 &&
        !sensitive(bytes.toString("utf8")),
      "auth",
    )
    const p = await bounded(
      9000,
      (s) => this.port!.prepare(bytes, slot.toUpperCase(), color.toLowerCase(), s),
      signal,
    )
    const now = this.store.clock.now(),
      r = runtime.inbox.current(fence)
    requireThat(
      r &&
        !signal.aborted &&
        this.active.size === 0 &&
        p.target === this.port.target &&
        p.color === color.toLowerCase() &&
        p.material === "PLA" &&
        p.slot === slot.toUpperCase() &&
        p.fileSHA === sha(bytes) &&
        p.id &&
        p.at <= now &&
        now - p.at < minute &&
        p.expires > now &&
        p.grams > 0 &&
        Number.isFinite(p.grams) &&
        p.seconds > 0 &&
        Number.isFinite(p.seconds),
      "conflict",
    )
    const op = this.operation(p),
      effect = key(run.id, "print", operationDigest(op))
    const until = Math.min(now + expiry, p.expires)
    const grant = runtime.authority.issue(run, op, "explicit", run.current, until)
    const job: Job = {
      plan: p,
      file,
      source: run.current,
      grant,
      effect,
      request: r.id,
      revision: r.revision,
    }
    r.intent = "errand"
    r.state = "waiting"
    r.lease = undefined
    r.due = until + minute
    r.payload = { ...r.payload, effect, errand: "print" }
    r.progress = "Prepared the exact slice"
    r.remaining = "Verify the hardware form and actual print progress"
    this.store.tx(() => {
      runtime.inbox.activate(r)
      this.store.add("print-job", effect, job, { group: r.id, due: until + 14 * day })
      runtime.inbox.save(r)
      runtime.plane.stage(r)
    })
    const controller = new AbortController()
    const work = async () => {
      const result = await runtime.authority.execute(
        fence,
        op,
        grant,
        this.adapter(ctx, job),
        controller.signal,
        "print",
      )
      if (!runtime.inbox.current(fence) || controller.signal.aborted) return
      const outcome = await this.settle(ctx, job, result)
      if (outcome) await runtime.finish(fence, outcome)
    }
    const task = work()
      .catch(() => {
        const current = runtime.inbox.current(fence)
        if (current?.state === "waiting") {
          current.due = this.store.clock.now()
          runtime.inbox.save(current)
        }
      })
      .finally(() => this.active.delete(r.id))
    this.active.set(r.id, { controller, pending: task, revision: r.revision })
  }
  async poll(boot: boolean) {
    if (!this.port) return
    if (boot) {
      this.store.expire("print-form", Number.MAX_SAFE_INTEGER)
      for (const { data: r } of this.store.rows<Run>("run", { status: "waiting" })) {
        if (r.payload?.errand === "print" && !this.active.has(r.id)) {
          r.due = this.store.clock.now()
          this.runtime.inbox.save(r)
        }
      }
    }
    for (const row of this.store.rows<Confirmation>("print-form", { due: this.store.clock.now() })) {
      this.sessions.get(row.id)?.answer({ id: row.id, at: this.store.clock.now(), accepted: false })
    }
    await this.port.cleanup?.()
    await lateReceipts(this.runtime, new Map([["print", this.adapter()]]))
  }
}
