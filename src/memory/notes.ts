import { isVoice, revisionOf } from "../core/inbox.ts"
import type { Context } from "../core/runtime.ts"
import type { Outcome, Run } from "../core/types.ts"
import { bounded, day, key, minute, Mutex, requireThat, sensitive } from "../core/util.ts"
import { contentDigest, type Memory, type MemoryRecord } from "./service.ts"

const channel = "attache.notes"
const write = /^(?:please )?remember(?: that)?\s+(.+)$/is
const query =
  /^(?:show|find|read|show me|read me) (?:my |the )?(?:saved )?note (?:on|about|for) (.{2,120}?)\s*[.!?]*$/i
const recall = /^what did i (?:ask you to remember|save|tell you to remember) about (.{2,120}?)\s*[.!?]*$/i
const where = /^where (?:did i say|did i tell you) (.{2,100}?) (?:was|is|were|are)\s*[.!?]*$/i
const revision =
  /^(?:please )?(?:change|correct|replace|update) (?:this|that|the) (?:saved )?note (?:to|with) (.+)$/is
const forget = /^(?:please )?(?:forget|remove|retire) (?:this|that|the) (?:saved )?note[.!]?$/i
const original =
  /^(?:(?:show|read)(?: me)? (?:the |that )?(?:original|saved) note|when did i (?:save|write|tell you) (?:that|this)(?: note)?|where did that note come from)[?.!]*$/i
const reserved =
  /(?:\b(?:passphrases?|passwords?|private keys?|login code|one.time code|verification code|access token|secret key|api[ _-]?key|session cookie|payment card)\b|\[(?:removed|credential removed|authorization removed|private key removed)\])/i
const clean = (s: string) =>
  !sensitive(s) &&
  !reserved.test(s) &&
  !/[\p{Cc}\p{Cf}]|<[@#]|@(?:everyone|here)\b/iu.test(s) &&
  s.length <= 1800
const normalize = (s: string) =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
const notFound = (text: string): Outcome => ({ text, failed: true, private: true })
type Pin = { id: string; version: number; digest: string; expires: number }
type Saved = { pin: Pin; receipt: string; removed: boolean }

export class Notes {
  memory: Memory
  lock = new Mutex()
  constructor(memory: Memory) {
    this.memory = memory
  }
  private get store() {
    return this.memory.store
  }
  private get now() {
    return this.store.clock.now()
  }
  private valid(r: MemoryRecord, owner: string) {
    return (
      r.kind === "note" &&
      r.channel === channel &&
      r.actor === owner &&
      r.confidence === 1 &&
      r.visibility === "private" &&
      (!r.attributes || r.attributes.schema === "owner-note.v1") &&
      !r.deleted &&
      r.observed <= this.now &&
      r.known <= this.now &&
      (r.expires ?? Infinity) > this.now &&
      clean(r.content) &&
      this.memory.currentNote(r)
    )
  }
  private pin(row: MemoryRecord): Pin {
    return {
      id: row.id,
      version: row.version,
      digest: contentDigest(row),
      expires: Math.min(row.expires ?? Infinity, this.now + 5 * minute),
    }
  }
  private previous({ runtime, turn, run }: Context) {
    const reply = turn.reply
    let source: Run | undefined
    if (reply) {
      if (reply.venue !== turn.venue || reply.thread !== turn.thread) return
      const target = key(turn.actor, turn.source, reply.venue, reply.thread, reply.message)
      const detail = this.store.get<{ revision: number; kind: string; run: string }>("sent-detail", target)
      if (
        !detail ||
        detail.kind !== "answer" ||
        (reply.revision !== undefined && detail.revision !== reply.revision)
      )
        return
      source = runtime.inbox.get(detail.run)
      if (source?.revision !== detail.revision) return
    } else {
      source = this.store
        .rows<Run>("run", { group: run.focus, newest: true })
        .find((x) => x.id !== run.id)?.data
    }
    if (
      !source?.proof ||
      source.state !== "done" ||
      source.session !== run.session ||
      source.focus !== run.focus
    )
      return
    const pin = this.store.get<Pin>("note-choice", revisionOf(source))
    return pin && pin.expires > this.now ? pin : undefined
  }
  private async load(pin: Pin, owner: string, signal: AbortSignal) {
    const current = await bounded(1800, (s) => this.memory.remote.read(channel, pin.id, s), signal)
    if (
      current &&
      this.valid(current, owner) &&
      pin.expires > this.now &&
      pin.version === current.version &&
      pin.digest === contentDigest(current)
    )
      return current
  }
  private mark({ runtime, fence }: Context) {
    const r = runtime.inbox.current(fence)
    requireThat(r?.state === "running", "cancelled")
    r.payload = { ...r.payload, privateNote: true }
    runtime.inbox.save(r)
  }
  private show(ctx: Context, row: MemoryRecord, dated: boolean): Outcome {
    this.mark(ctx)
    const pin = this.pin(row)
    this.store.put("note-choice", revisionOf(ctx.run), pin, { due: pin.expires })
    const when = new Intl.DateTimeFormat("en-US", {
      timeZone: ctx.runtime.settings.profile.timeZone,
      dateStyle: "medium",
      timeStyle: "short",
    }).format(row.observed)
    return {
      text: dated
        ? "Your note from " + when + " reads “" + row.content + "”"
        : "You wrote “" + row.content + "”",
      private: true,
      evidence: [row.id, key(channel, row.id, row.version)],
    }
  }
  private result(event: string, op: Saved): Outcome {
    if (!this.store.get("memory-receipt", op.receipt))
      return notFound("I saved the change locally for retry. The memory service hasn’t confirmed it yet.")
    if (!op.removed && op.pin.expires > this.now)
      this.store.put("note-choice", event, op.pin, { due: op.pin.expires })
    return {
      text: op.removed
        ? "I retired that note. Conversation history is separate."
        : op.pin.version > 1
          ? "I updated that note."
          : "I’ll remember that.",
      private: true,
      evidence: [op.pin.id, op.receipt],
    }
  }
  private async save(ctx: Context, body: string, remove: boolean, pin?: Pin) {
    const { turn, run, runtime, signal, fence } = ctx
    this.mark(ctx)
    if (!clean(body) || !body.trim())
      return notFound(
        "I can save a short, ordinary note here. Leave out credentials, mentions and control text.",
      )
    const event = revisionOf(run)
    return this.lock.with(turn.actor, async () => {
      const done = this.store.get<Saved>("note-change", event)
      if (done) return this.result(event, done)
      const prior = pin ? await this.load(pin, turn.actor, signal) : undefined
      if (pin && !prior)
        return notFound("That note changed or expired. Open the current note before editing it.")
      const base = this.memory.note(run, body)
      const head = this.store.get<Pin>("note-head", base.id)
      const id = prior?.id ?? base.id
      const version = prior ? prior.version + 1 : head ? head.version + 1 : run.revision
      if (!prior && head) {
        const priorChange = this.store.get<Saved>("note-change", key(run.id, run.revision - 1))
        if (
          run.revision < 2 ||
          priorChange?.pin.digest !== head.digest ||
          !(await this.load({ ...head, expires: this.now + minute }, turn.actor, signal))
        )
          return notFound("I couldn’t verify the previous version. I left it unchanged.")
      }
      requireThat(!signal.aborted && runtime.inbox.current(fence)?.state === "running", "cancelled")
      const row: MemoryRecord = {
        ...base,
        id,
        version,
        observed: turn.at,
        known: this.now,
        thread: prior?.thread ?? base.thread,
        deleted: remove || undefined,
        expires: prior?.expires,
        attributes: { schema: "owner-note.v1", source: event },
      }
      const change = this.store.tx(() => {
        const saved = { pin: this.pin(row), receipt: this.memory.queue(row), removed: remove }
        this.store.put("note-head", row.id, saved.pin)
        this.store.put("note-change", event, saved, { due: this.now + 30 * day })
        this.memory.invalidate(row.id)
        return saved
      })
      await this.memory.flush()
      return this.result(event, change)
    })
  }
  async handle(ctx: Context): Promise<Outcome | undefined> {
    const { turn, run, runtime, signal } = ctx
    const text = run.text.trim(),
      save = write.exec(text),
      what = query.exec(text) ?? recall.exec(text),
      place = where.exec(text)
    const amend = revision.exec(text),
      remove = forget.test(text),
      source = original.test(text)
    const corrected =
      run.revision > 1 &&
      text.includes("\nOwner correction") &&
      /^(?:actually|i meant|sorry,? i meant|make that|instead)\b|^.{1,64}\*+$/i.test(turn.text)
    const old = corrected ? this.store.get<Run>("superseded", key(run.id, run.revision - 1)) : undefined
    const pinned =
      old?.proof && old.state === "done" && old.session === run.session
        ? this.store.get<Pin>("note-choice", revisionOf(old))
        : undefined
    if (!save && !what && !place && !amend && !remove && !source && !pinned) return
    if (
      turn.audience !== "owner" ||
      !turn.direct ||
      turn.actor !== runtime.settings.profile.principalRef ||
      (isVoice(turn.source) && !turn.consent)
    ) {
      this.mark(ctx)
      return notFound("Use a private conversation with memory enabled for that.")
    }
    if (run.media.length || turn.attachmentCount) return notFound("Tell me which text to use for the note.")
    if (pinned) {
      this.mark(ctx)
      const prior = await this.load(pinned, turn.actor, signal)
      const old = prior?.content.match(
        /^((?:(?:the|my|our) )?[\p{L}\p{N} '’-]{2,80}?) (is|are) (?:in|on|at|near|inside|under|behind|above|beside|by|next to)\b[^.!?\n]{1,120}[.!]?$/iu,
      )
      const change = turn.text
        .replace(/^(?:actually|i meant|sorry,? i meant|make that|instead)[, ]+/i, "")
        .replace(/\*+$/, "")
        .trim()
      const detail = change.match(
        /^(.{1,80}?)(?: (is|are)|['’](s|re)) ((?:in|on|at|near|inside|under|behind|above|beside|by|next to)\b[^.!?\n]{1,110}[.!]?)$/iu,
      )
      if (
        old &&
        detail &&
        !/\b(?:maybe|if|or|unless|might|probably|except|instead|and|but)\b/i.test(detail[4]) &&
        (normalize(old[1]) === normalize(detail[1]) ||
          normalize(detail[1]) === (old[2].toLowerCase() === "is" ? "it" : "they")) &&
        (detail[2] ?? (detail[3]?.toLowerCase() === "s" ? "is" : "are")).toLowerCase() ===
          old[2].toLowerCase()
      )
        return this.save(ctx, old[1] + " " + old[2] + " " + detail[4], false, pinned)
      return notFound(
        "I left that note unchanged. Open it and say “Change that note to” followed by the full wording.",
      )
    }
    if (save) {
      // A transport edit supplies the complete corrected message. A short
      // unscoped correction must never append instructions to stored text.
      if (save[1].includes("\nOwner correction"))
        return notFound("What should the corrected note say? Start with “Remember that” and the full text.")
      return this.save(ctx, save[1].trim(), false)
    }
    if (amend || remove || source) {
      this.mark(ctx)
      const previous = this.previous(ctx)
      if (!previous) return notFound("Open the saved note first, then reply to it here.")
      if (!source) return this.save(ctx, amend?.[1].trim() ?? "Retired note", remove, previous)
      const row = await this.load(previous, turn.actor, signal)
      return row
        ? this.show(ctx, row, true)
        : notFound("That copy is out of date. Find the note again to see the current version.")
    }
    const subject = (what ?? place)![1].replace(/^(?:the|my|a|an) /i, "").trim()
    if (!clean(subject) || normalize(subject).length < 2) return notFound("Which saved note should I find?")
    const lookup = await this.memory.find(
      { actor: turn.actor, query: subject, channels: [channel], asOf: this.now, limit: 20 },
      signal,
    )
    if (lookup.state === "unavailable" || lookup.state === "partial" || lookup.state === "contradicted")
      return notFound("I couldn’t verify a complete set of current notes.")
    const rows = lookup.rows.filter(
      (r) =>
        this.valid(r, turn.actor) &&
        (" " + normalize(r.content) + " ").includes(" " + normalize(subject) + " "),
    )
    if (!rows.length) return what ? notFound("I didn’t find a saved note matching that phrase.") : undefined
    if (rows.length > 1) return notFound("I found several notes about that. Give me a more specific phrase.")
    const row = await this.load(this.pin(rows[0]), turn.actor, signal)
    if (!row) return notFound("That note changed while I was checking it. I held the earlier wording.")
    return this.show(ctx, row, !!what)
  }
}
