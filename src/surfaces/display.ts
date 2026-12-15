import { z } from "zod"
import { isVoice, revisionOf } from "../core/inbox.ts"
import { bounded, key, minute, requireThat, safeURL, sensitive, token } from "../core/util.ts"
import type { Context } from "../core/runtime.ts"
import type { Outcome, Run, Selection, Turn } from "../core/types.ts"
import type { Memory } from "../memory/service.ts"
import type { Client } from "./jobs.ts"
import type { LookupPort } from "./lookups.ts"
import type { Selections } from "./media.ts"

const name = z.string().regex(/^[a-zA-Z][a-zA-Z0-9._-]{0,98}$/)
export const displays = z.record(
  name,
  z.object({ kind: z.enum(["desktop", "phone", "glasses"]), voice: name.optional() }).strict(),
)
type Bindings = z.output<typeof displays>
const stamp = z.int().nonnegative(),
  hash = z.string().regex(/^[a-f0-9]{32}$/)
const clean = z
  .string()
  .trim()
  .min(1)
  .max(240)
  .refine((s) => !sensitive(s) && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(s))
// Selection URLs may become bookmarks and cross devices. Exclude ephemeral grants.
export function permanent(url: string) {
  if (url.length > 1800 || !safeURL(url) || /[\s<>"\\]/.test(url)) return false
  const u = new URL(url)
  return (
    !u.hash &&
    !/^\/m\/\d{4}-\d\d-\d\d\/\d+\//.test(u.pathname) &&
    ![...u.searchParams.keys()].some((k) =>
      /(?:sign|token|auth|secret|key|pass|code|cred|session|^sig$)/i.test(k),
    )
  )
}
const card = z.object({ label: clean, url: z.string().refine(permanent) }).strict()
const screen = z
  .object({
    at: stamp,
    revision: z.int().positive(),
    items: z.array(card.extend({ id: name })).max(20),
    selected: z.int().positive().optional(),
    view: z.object({ name: clean.optional(), entrance: clean.optional() }).strict().optional(),
  })
  .strict()
type Screen = z.infer<typeof screen> & { device: string; owner: string; expires: number; ref: string }
export const delivery = z
  .object({ id: hash, challenge: z.string().length(32), revision: z.int().positive(), expires: stamp, card })
  .strict()
export type DisplayDelivery = z.infer<typeof delivery>
const receipt = z.object({ id: hash, challenge: z.string().length(32), readback: hash }).strict()
type Pending = {
  packet: DisplayDelivery
  request: string
  revision: number
  actor: string
  target: string
  selection: string
  version: number
  state: "waiting" | "sent" | "shown"
  proof?: string
}
const numbers =
  "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty".split(
    " ",
  )
const missing = { text: "Which one did you mean?", failed: true }
const expired = { text: "That view has changed. Show me the item again?", failed: true }
function item(s: Screen, n: number): Selection | undefined {
  const row = s.items[n - 1]
  if (row)
    return {
      ref: key(s.ref, row.id),
      device: s.device,
      source: s.ref,
      kind: "item",
      revision: s.revision,
      at: s.at,
      expires: s.expires,
      label: row.label,
      url: row.url,
    }
}
// The consumer reports what its UI actually displayed, including revision and link.
export function rendered(p: DisplayDelivery, visible: z.infer<typeof card>) {
  return { id: p.id, challenge: p.challenge, readback: key(p.challenge, p.revision, visible) }
}
export class Screens {
  owner: string
  selections: Selections
  bindings: Bindings
  memory: Memory
  listeners = new Map<string, () => void>()
  constructor(owner: string, selections: Selections, memory: Memory, bindings: Bindings = {}) {
    this.owner = owner
    this.selections = selections
    this.memory = memory
    this.bindings = bindings
  }
  get store() {
    return this.selections.store
  }
  eligible(run: Run) {
    if (!run.payload?.screen) return true
    const frame = this.store.get<Screen>("screen", String(run.payload?.screenDevice))
    return !!frame && frame.ref === run.payload.screen && frame.expires > this.store.clock.now()
  }
  publish(client: Client, body: unknown) {
    const cfg = this.config(client),
      s = screen.parse(body),
      now = this.store.clock.now()
    requireThat(s.at <= now && now - s.at < minute, "expired")
    requireThat(
      new Set(s.items.map((v) => v.id)).size === s.items.length &&
        (!s.selected || s.selected <= s.items.length),
    )
    requireThat(
      !s.view ||
        (cfg.kind === "glasses" && cfg.voice && !s.items.length && !!(s.view.name || s.view.entrance)),
      "auth",
    )
    const device = cfg.voice ?? client.id,
      ref = key(this.owner, client.id, device, s.revision)
    const frame: Screen = {
      ...s,
      device,
      owner: this.owner,
      expires: s.at + (s.view ? minute : 3 * minute),
      ref,
    }
    return this.store.tx(() => {
      const old = this.store.get<Screen>("screen", device)
      if (old && key(frame) === key(old)) return { ref, expires: old.expires }
      const head = this.store.get<{ revision: number; at: number }>("screen-version", device)
      requireThat(!head || (head.revision < s.revision && head.at <= s.at), "conflict")
      this.store.put("screen-version", device, { revision: s.revision, at: s.at })
      if (old) this.selections.withdraw(this.owner, device, old.ref)
      this.store.put("screen", device, frame, { group: this.owner, due: frame.expires })
      if (s.selected) this.selections.show(this.owner, item(frame, s.selected)!)
      if (s.view)
        this.selections.show(this.owner, {
          ref,
          device,
          source: ref,
          revision: s.revision,
          at: s.at,
          expires: frame.expires,
          label: "Current view",
          kind: "view",
          details: s.view,
        })
      return { ref, expires: frame.expires }
    })
  }
  config(c: Client) {
    requireThat(c.role === "display" && Object.hasOwn(this.bindings, c.id), "auth")
    return this.bindings[c.id]
  }
  // A ticket containing private content leaves the server once. A lost transport
  // acknowledgment can replay its readback but cannot open a second window.
  next(c: Client) {
    requireThat(this.config(c).kind !== "glasses", "auth")
    return this.store.tx(() => {
      for (const { id, data: p } of this.store.rows<Pending>("display", { group: c.id, status: "waiting" })) {
        const r = this.store.get<Run>("run", p.request),
          now = this.store.clock.now()
        const s = this.selections.resolve(p.actor, { ref: p.selection, revision: p.version })
        if (
          !r ||
          r.state !== "running" ||
          r.revision !== p.revision ||
          p.actor !== this.owner ||
          r.origin.principal !== p.actor ||
          p.packet.expires <= now ||
          !s ||
          s.label !== p.packet.card.label ||
          s.url !== p.packet.card.url
        ) {
          this.store.remove("display", id)
          this.listeners.get(id)?.()
          continue
        }
        p.state = "sent"
        this.store.put("display", id, p, { group: c.id, status: p.state, due: p.packet.expires + minute })
        return { item: p.packet }
      }
      return { item: null }
    })
  }
  acknowledge(c: Client, body: unknown) {
    this.config(c)
    const q = receipt.parse(body),
      p = this.store.get<Pending>("display", q.id)
    requireThat(
      p &&
        p.target === c.id &&
        p.state !== "waiting" &&
        p.actor === this.owner &&
        key(q) === key(rendered(p.packet, p.packet.card)),
      "auth",
    )
    if (!p.proof) {
      const run = this.store.get<Run>("run", p.request)
      requireThat(
        p.packet.expires > this.store.clock.now() && run?.state === "running" && run.revision === p.revision,
        "expired",
      )
      p.proof = key(c.id, q)
      p.state = "shown"
      this.store.put("display", q.id, p, { group: c.id, status: p.state, due: p.packet.expires + minute })
      this.listeners.get(q.id)?.()
    }
    return { confirmed: true }
  }
  api(path: string, body: unknown, c: Client) {
    if (path === "/v1/device/screen") return this.publish(c, body)
    if (path === "/v1/device/rendered") return this.acknowledge(c, body)
    requireThat(path === "/v1/device/next", "missing-capability")
    z.object({}).strict().parse(body)
    return this.next(c)
  }
  async send(ctx: Context, s: Selection, kind: "desktop" | "phone"): Promise<Outcome> {
    const target = Object.keys(this.bindings).find((k) => this.bindings[k].kind === kind)
    if (!target) return { text: "Your " + kind + " display isn’t connected.", failed: true }
    if (!s.url || !permanent(s.url))
      return { text: "I don’t have a permanent link for that item.", failed: true }
    const { run, turn, signal } = ctx,
      id = key("display", run.id, run.revision),
      now = this.store.clock.now()
    const packet = delivery.parse({
      id,
      challenge: token(),
      expires: Math.min(s.expires, now + 3500),
      revision: s.revision,
      card: { label: s.label, url: s.url },
    })
    const p: Pending = {
      packet,
      actor: turn.actor,
      request: run.id,
      revision: run.revision,
      target,
      selection: s.ref,
      version: s.revision,
      state: "waiting",
    }
    this.store.add("display", id, p, { group: target, status: p.state, due: packet.expires + minute })
    const read = () => this.store.get<Pending>("display", id)
    const existing = read()
    requireThat(
      existing?.selection === s.ref && existing.version === s.revision && existing.target === target,
      "conflict",
    )
    try {
      if (!existing.proof && existing.packet.expires > now)
        await bounded(
          Math.min(3500, existing.packet.expires - now),
          () => new Promise<void>((resolve) => this.listeners.set(id, resolve)),
          signal,
        )
    } catch {
    } finally {
      this.listeners.delete(id)
    }
    const current = read()
    if (current?.proof) return { text: "Shown on your " + kind + ".", evidence: [current.proof] }
    if (current?.state === "waiting") this.store.remove("display", id)
    return { text: "I couldn’t confirm that it appeared on your " + kind + ".", failed: true }
  }
  delivered(run: Run, turn: Turn) {
    const result = run.outcome
    if (
      run.state !== "done" ||
      !run.proof ||
      !result?.url ||
      turn.audience !== "owner" ||
      !permanent(result.url)
    )
      return
    const current = turn.device ? this.store.get<Screen>("screen", turn.device) : undefined
    const selected =
      current && result.evidence?.length === 1
        ? current.items.findIndex((row) => key(current.ref, row.id) === result.evidence![0])
        : -1
    if (current && selected >= 0 && current.expires > this.store.clock.now()) {
      const s = item(current, selected + 1)!
      if (s.label !== result.text || s.url !== result.url) return
      this.selections.withdraw(turn.actor, s.device, s.source)
      this.selections.show(turn.actor, { ...s, at: this.store.clock.now() })
      this.store.put("visible-selection", revisionOf(run), s.ref, { due: s.expires })
      return
    }
    if (run.payload?.screen) return
    const label = clean.safeParse(result.text)
    if (!label.success) return
    const now = this.store.clock.now()
    const s: Selection = {
      kind: "result",
      ref: revisionOf(run),
      source: run.id,
      device: turn.device ?? run.focus,
      revision: run.revision,
      label: label.data,
      url: result.url,
      at: now,
      expires: now + 15 * minute,
    }
    this.selections.show(turn.actor, s)
  }
  resolve(ctx: Context) {
    const { turn } = ctx
    let ref = turn.selection
    if (!ref && turn.reply) {
      const r = turn.reply
      const d = this.store.get<{ run: string; revision: number; kind: string }>(
        "sent-detail",
        key(turn.actor, turn.source, r.venue, r.thread, r.message),
      )
      if (!d || d.kind !== "answer" || (r.revision !== undefined && r.revision !== d.revision)) return
      const previous = this.store.get<Run>("run", d.run)
      if (!previous?.proof || previous.state !== "done" || previous.revision !== d.revision) return
      ref = this.store.get<string>("visible-selection", key(d.run, d.revision)) ?? key(d.run, d.revision)
    }
    const s = this.selections.resolve(turn.actor, { device: turn.device, ref })
    if (s?.kind === "result") {
      const run = this.store.get<Run>("run", s.source)
      if (run?.state !== "done" || !run.proof || run.revision !== s.revision) return
    }
    return s
  }
  async handle(ctx: Context, port?: Pick<LookupPort, "save" | "display">): Promise<Outcome | undefined> {
    const { run, turn, runtime, signal, fence } = ctx,
      text = run.text
        .trim()
        .toLowerCase()
        .replace(/[.!?]+$/, "")
    const open = /^(?:open|show)(?: (?:number|item))? ([a-z]+|\d+)$/.exec(text)
    if (open) {
      const frame = turn.device ? this.store.get<Screen>("screen", turn.device) : undefined
      if (turn.selection && turn.selection !== frame?.ref) return
      if (!frame) {
        const head = turn.device ? this.store.get<{ at: number }>("screen-version", turn.device) : undefined
        if (head && this.store.clock.now() - head.at < 15 * minute) return expired
        return
      }
      if (frame.owner !== turn.actor || frame.expires <= this.store.clock.now() || frame.at > turn.at)
        return expired
      const s = item(frame, Number(open[1]) || numbers.indexOf(open[1]))
      if (!s) return missing
      const active = runtime.inbox.current(fence)
      requireThat(active && turn.audience === "owner", "auth")
      active.payload = { ...active.payload, screen: frame.ref, screenDevice: turn.device }
      runtime.inbox.save(active)
      return { text: s.label, url: s.url, private: true, evidence: [s.ref] }
    }
    const save = /^(?:save|bookmark) (?:that|it|that one|this one|this)$/.test(text)
    const display = /^(?:send|open|show) (?:that|this|it|that one) (?:to|on) (?:my )?(desktop|phone)$/.exec(
      text,
    )
    if (!save && !display) return
    requireThat(
      turn.direct &&
        turn.actor === this.owner &&
        turn.audience === "owner" &&
        !signal.aborted &&
        runtime.inbox.current(fence),
      "auth",
    )
    const s = this.resolve(ctx)
    if (!s || s.at > turn.at) return missing
    if (s.kind === "view")
      return { text: "Pick an item first. I keep the camera view on your glasses.", failed: true }
    if (display) {
      const target = display[1] as "desktop" | "phone"
      if (!port?.display || Object.keys(this.bindings).length) return this.send(ctx, s, target)
      const proof = await port.display(s.ref, target, run.id, signal)
      requireThat(proof, "partial")
      return { text: "Shown on your " + target + ".", evidence: [proof] }
    }
    if (port?.save) {
      const proof = await port.save(s.ref, run.id, signal)
      requireThat(proof, "partial")
      return { text: "Saved.", evidence: [proof] }
    }
    if (isVoice(turn.source) && !turn.consent) return { text: "Memory is off for this call.", failed: true }
    requireThat(!s.url || permanent(s.url), "auth")
    const note = this.memory.note(run, [s.label, s.url].filter(Boolean).join("\n"))
    note.attributes = { source: s.source, ref: s.ref, device: s.device, revision: s.revision, shown: s.at }
    const stored = await this.memory.remember(note)
    return stored === "verified"
      ? { text: "Saved.", evidence: [note.id] }
      : { text: "Saved locally. The memory service hasn’t confirmed the bookmark yet.", failed: true }
  }
}
