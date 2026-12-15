import type { Context } from "../core/runtime.ts"
import type { Outcome, Run } from "../core/types.ts"
import { isVoice, revisionOf } from "../core/inbox.ts"
import { key, minute, requireThat, sensitive } from "../core/util.ts"
import type { Memory, MemoryRecord, SourceReference } from "./service.ts"
import { clean } from "../delivery/render.ts"

type Choice = { refs: string[]; index: number; expires: number; asOf: number }
export type PlaceMention = { text: string; at: number; ref: string; expires: number }
const earlierTopic =
  /^(?:(?:what about |were there |are there )?(?:any )?(?:earlier|older|prior|previous|other) mentions? of|(?:any )?(?:earlier|other) times? i (?:said|mentioned|talked about)) (.{2,120}?)(?: before that)?$/i
const previous =
  /^(?:(?:were there |are there |show me |what about |how about )?(?:any |the )?(?:earlier|older|prior|previous|other)(?: (?:ones?|mentions?|examples?|times?|ideas?|references?|notes?))?(?: (?:of|about) (?:that|it|this))?|(?:what did i (?:say|mention) |what about )?(?:before that|the one before that)|when else did i (?:say|mention) (?:it|that))$/i
const exact =
  /^(?:what (?:exactly )?did i say(?: exactly| word for word)?|(?:show|read|quote)(?: me)? (?:that|it|my (?:exact |original )?(?:message|wording|words))|when did i (?:say|mention) (?:that|it))$/i
const question =
  /^(?:(?:remind me )?(?:what|when) (?:did|have) i (?:last |originally |previously )?(?:say|said|tell you|told you|mention|mentioned|write|written)(?: about| regarding)?|(?:show|find|quote)(?: me)? my (?:last |earlier |previous )?(?:comments?|mentions?|messages?|notes?) (?:of|on|about)|remind me what i (?:said|wrote|mentioned) (?:about|regarding)) (.{2,140}?)$/i
const removeEnd = (s: string) =>
  s
    .trim()
    .normalize("NFKC")
    .replace(/[.!?]+$/, "")
    .replaceAll("’", "'")
const permit = ({ turn, runtime }: Context) =>
  turn.audience === "owner" &&
  turn.direct &&
  turn.actor === runtime.settings.profile.principalRef &&
  (!isVoice(turn.source) || turn.consent === true)
const missing = (text: string): Outcome => ({ text, failed: true, private: true })
const unavailable = () => missing("I couldn’t verify that earlier wording. It may have changed or expired.")
const protectedTopic =
  /\b(?:passwords?|pin codes?|secret[s]?|private keys?|api[ -]?keys?|passphrases?|access tokens?|logins?|verification codes?)\b/i
const stop = new Set(
  "a an the about of or and that with would should could be is was are were me my to what for like on in our i it this".split(
    " ",
  ),
)
const tokens = (s: string) =>
  (
    s
      .normalize("NFKC")
      .toLowerCase()
      .match(/[\p{L}\d]+/gu) ?? []
  ).filter((w) => w.length > 1 && !stop.has(w))
const stem = (word: string) => (word.length > 4 && !word.endsWith("ss") ? word.replace(/s$/, "") : word)
function subject(request: string) {
  const raw = question.exec(request)?.[1]
  if (!raw || /^(?:it|that|this|before that|exactly|to (?:him|her|them)|word for word)$/i.test(raw)) return
  return raw
    .replace(/^(?:the|my|our) /i, "")
    .replace(/ (?:was|is|would be|used to be|should be|again|recently)$/i, "")
    .trim()
}
function attributable(row: MemoryRecord, actor: string, at: number) {
  if (
    row.actor !== actor ||
    row.confidence !== 1 ||
    row.visibility !== "private" ||
    row.known > at ||
    row.observed > at ||
    row.deleted ||
    row.attributes?.quoted ||
    row.attributes?.hypothetical ||
    row.attributes?.forwarded ||
    (row.effective ?? 0) > at ||
    (row.expires ?? Infinity) <= at
  )
    return false
  if (
    row.channel === "attache.notes"
      ? row.kind !== "note" || (row.attributes?.schema && row.attributes.schema !== "owner-note.v1")
      : row.channel !== "attache.turns" || !["owner", "correction"].includes(row.kind)
  )
    return false
  const text = row.content.trim()
  return (
    !!text &&
    text.length <= 1500 &&
    clean(text) === text &&
    !sensitive(text) &&
    !protectedTopic.test(text) &&
    !/^(?:[/>“"]|(?:what|which|who|why|how|when|where|can|could|would|should|do|did|tell me|remind me|find|show me|read me|quote|remember|suppose|imagine|hypothetically)\b)|\?\s*$|https?:|@everyone|@here|<[@#]|\x60{3}|\[(?:credential|authorization|private .*?|secret) removed\]/i.test(
      text,
    )
  )
}

// Only the current search results and owner-attributed originals can answer
// a first-person question. Persist session-scoped pointers, never a parallel
// transcript or a copy of the recalled wording in the next prompt.
export class Recall {
  memory: Memory
  constructor(memory: Memory) {
    this.memory = memory
  }
  get store() {
    return this.memory.store
  }
  eligible(r: Run) {
    const handle = r.payload?.recallSource
    if (typeof handle !== "string") return true
    const item = this.store.get<SourceReference>("source-view", handle)
    return !!item && item.session === r.session && item.expires > this.store.clock.now()
  }
  private prior(ctx: Context) {
    const { run, turn, runtime } = ctx
    let old: Run | undefined
    if (turn.reply) {
      const r = turn.reply
      if (r.venue !== turn.venue || r.thread !== turn.thread) return
      const ref = key(turn.actor, turn.source, r.venue, r.thread, r.message)
      const sent = this.store.get<{ run: string; revision: number }>("sent-detail", ref)
      const received = this.store.get<{ request: string; revision: number; event: string }>("message", ref)
      const id = sent?.run ?? received?.request
      old = id ? runtime.inbox.get(id) : undefined
      if (
        !old ||
        (sent && old.revision !== sent.revision) ||
        (!sent && received?.event !== old.current) ||
        (r.revision !== undefined && r.revision !== (sent?.revision ?? received?.revision))
      )
        return
    } else {
      old = this.store
        .rows<Run>("run", { group: run.focus, newest: true, limit: 12 })
        .map((r) => r.data)
        .find(
          (r) =>
            r.id !== run.id &&
            r.session === run.session &&
            r.created <= run.created &&
            r.origin.audience === run.origin.audience,
        )
    }
    if (
      !old ||
      old.session !== run.session ||
      old.focus !== run.focus ||
      old.state !== "done" ||
      !old.proof ||
      old.payload?.retired
    )
      return
    const value = this.store.get<Choice>("recall-choice", revisionOf(old))
    if (value && value.expires > this.store.clock.now()) return { value, at: old.updated }
  }
  async place(ctx: Context): Promise<PlaceMention | undefined> {
    if (!permit(ctx)) return
    const prior = this.prior(ctx)
    if (!prior) return
    const { value, at } = prior,
      ref = value.refs[value.index]
    const row = await this.memory.original(ref, ctx.run.session, ctx.signal).catch(() => undefined)
    return {
      text: row && attributable(row, ctx.turn.actor, this.store.clock.now()) ? row.content : "",
      at,
      ref,
      expires: value.expires,
    }
  }
  async handle(ctx: Context): Promise<Outcome | undefined> {
    const { turn, run, signal, runtime } = ctx
    if (run.media.length || turn.attachmentCount || run.text.length > 250) return
    const text = removeEnd(run.text),
      related = earlierTopic.exec(text)?.[1],
      query = subject(text) ?? related
    const follow = !!related || (!query && (previous.test(text) || exact.test(text)))
    if (!query && !follow) return
    const prior = follow && permit(ctx) ? this.prior(ctx) : undefined
    if (!query && !prior) return
    const mark = (ref?: string) => {
      const live = runtime.inbox.current(ctx.fence)
      requireThat(live?.state === "running" && !signal.aborted, "cancelled")
      live.payload = { ...live.payload, privateRecall: true, recallSource: ref }
      runtime.inbox.save(live)
    }
    mark()
    if (!permit(ctx)) return missing("Ask me privately with conversation memory enabled.")
    const now = () => this.store.clock.now()
    let selection: Choice | undefined,
      limited = false
    if (prior && !related) {
      selection = { ...prior.value, index: prior.value.index + (previous.test(text) ? 1 : 0) }
      if (selection.index >= selection.refs.length)
        return missing("I couldn’t verify an earlier match in those results.")
    } else if (query) {
      const terms = [...new Set(tokens(query).map(stem))]
      if (!terms.length || sensitive(query) || protectedTopic.test(query))
        return missing("I need a non-sensitive topic to look up.")
      const asOf = now()
      let before = asOf + 1
      if (prior && related) {
        const original = await this.memory
          .original(prior.value.refs[prior.value.index], run.session, signal)
          .catch(() => undefined)
        if (!original) return unavailable()
        before = original.observed
      }
      const match = await this.memory.find(
        { query, channels: ["attache.turns", "attache.notes"], actor: turn.actor, limit: 32, asOf },
        signal,
        2200,
      )
      if (match.state === "unavailable" || match.state === "stale") return unavailable()
      if (match.state === "contradicted")
        return missing("The records disagree. I can’t treat one as your settled wording.")
      limited = match.state === "partial"
      const hits = match.rows
        .filter((row) => {
          if (row.observed >= before || row.id === run.id || !attributable(row, turn.actor, asOf))
            return false
          const words = new Set(tokens(row.content).map(stem))
          return terms.every((w) => words.has(w))
        })
        .sort((a, b) => b.observed - a.observed || b.known - a.known)
      if (!hits.length)
        return missing(
          "I couldn’t verify your own wording about that in the connected notes and conversations.",
        )
      const refs = hits.slice(0, 8).map((r) => this.memory.reference(r, run.session, asOf))
      selection = { refs, index: 0, asOf, expires: asOf + 5 * minute }
    }
    if (!selection) return
    const handle = selection.refs[selection.index]
    const row = await this.memory.original(handle, run.session, signal).catch(() => undefined)
    if (!row || !attributable(row, turn.actor, now()) || selection.expires <= now()) return unavailable()
    const time = new Intl.DateTimeFormat("en-US", {
      timeZone: runtime.settings.profile.timeZone,
      dateStyle: "medium",
      timeStyle: "short",
    }).format(row.observed)
    const copy = row.content.trim()
    this.store.tx(() => {
      mark(handle)
      this.store.put("recall-choice", revisionOf(run), selection, { due: selection!.expires })
    })
    return {
      text: (limited ? "I could verify this match. " : "") + time + " · “" + copy + "”",
      private: true,
      evidence: [row.id, handle],
    }
  }
}
