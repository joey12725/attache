import { z } from "zod"
import { isVoice, revisionOf } from "../core/inbox.ts"
import { day, excerpt, key, minute, requireThat, sensitive } from "../core/util.ts"
import type { Context } from "../core/runtime.ts"
import type { Run, Turn, Outcome } from "../core/types.ts"
import { Learning, type Feedback } from "./learning.ts"
import { Sessions } from "../providers/context.ts"

const value = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .refine((x) => !sensitive(x))
const feedback = z
  .object({
    ref: value,
    revision: z.int().positive(),
    result: value,
    resultVersion: z.int().positive(),
    owner: value,
    domain: value,
    feature: value,
    audience: value,
    context: value,
    entity: value.optional(),
    positive: z.boolean(),
    explicit: z.boolean(),
    confidence: z.number().min(0.8).max(1),
    observed: z.int().nonnegative(),
    known: z.int().nonnegative(),
    expires: z.int().positive().optional(),
    reverses: value.optional(),
  })
  .strict()
const domains: [RegExp, string][] = [
  [
    /\b(?:page|website|site|interface|dashboard|style|typography|layout|graphics?|visual|design|poster|logo|slides?|colors?)\b/i,
    "visual",
  ],
  [/\b(?:reply|email|text message|draft|writing|rewrite|copy|phrasing|sentence)\b/i, "writing"],
  [/\b(?:meal|dinner|breakfast|lunch|cook|recipe|restaurant|food)\b/i, "food"],
  [/\b(?:travel|flight|hotel|visit|trip|itinerary)\b/i, "travel"],
  [/\b(?:music|playlist|audiobook|book|movie|film|series|show|album|listen)\b/i, "media"],
  [/\b(?:coding|source code|script|fix|implement|deploy|tests?|debug)\b/i, "engineering"],
  [/\b(?:morning|briefing|report|news)\b/i, "morning"],
]
function domain(text: string) {
  return domains.find(([pattern]) => pattern.test(text))?.[1]
}
function feedbackRequest(text: string) {
  const m = text
    .replaceAll("’", "'")
    .match(
      /^(?:i (?:really )?)?(like|love|dislike|hate|do not like|don't like) (?:this|that|what you did)(?: (?:one|version|result))?(?:,? (?:especially |because of )?(?:the |its )?([^.!?\n]{2,160}))?[.!]?$/i,
    )
  if (!m) return
  if (m[2] && /\b(?:but|except|please|instead|change|send|publish|make it)\b/i.test(m[2])) return
  return { positive: /^(like|love)$/i.test(m[1]), feature: m[2]?.trim() }
}
export class Preferences {
  learning: Learning
  sessions: Sessions
  constructor(learning: Learning, sessions: Sessions) {
    this.learning = learning
    this.sessions = sessions
  }
  async handle(ctx: Context): Promise<Outcome | undefined> {
    const { turn, run, runtime } = ctx
    const input = feedbackRequest(run.text)
    if (!input || turn.audience !== "owner" || (isVoice(turn.source) && !turn.consent)) return
    const now = runtime.store.clock.now()
    const reply = turn.reply
    const explicit =
      reply &&
      runtime.store.get<{ run: string; revision: number; kind: string }>(
        "sent-detail",
        key(turn.actor, turn.source, reply.venue, reply.thread, reply.message),
      )
    const last = this.sessions
      .tail(run.session, 4)
      .findLast((x) => x.role === "assistant" && x.at <= turn.at && now - x.at < 15 * minute)
    const pointer = reply
      ? explicit?.kind === "answer"
        ? { ref: explicit.run, revision: explicit.revision }
        : undefined
      : last
    const prior = pointer && runtime.inbox.get(pointer.ref)
    if (
      !prior ||
      !prior.proof ||
      prior.focus !== run.focus ||
      prior.session !== run.session ||
      prior.origin.audience !== "owner" ||
      prior.revision !== pointer?.revision ||
      prior.state !== "done" ||
      prior.updated > now ||
      prior.payload?.retired ||
      prior.id === run.id ||
      feedbackRequest(prior.text)
    )
      return { text: "Which result did you mean?", failed: true }
    const topic = domain(prior.text) ?? "conversation"
    const attrs: Feedback = {
      ref: key(run.id, "feedback"),
      owner: turn.actor,
      observed: turn.at,
      known: now,
      domain: topic,
      context: topic,
      feature: input.feature ?? "the delivered result as a whole",
      entity: input.feature ? undefined : prior.id,
      result: prior.id,
      resultVersion: prior.revision,
      revision: run.revision,
      audience: "owner",
      explicit: true,
      positive: input.positive,
      confidence: 1,
    }
    const validated = feedback.parse(attrs)
    requireThat(runtime.inbox.current(ctx.fence) && turn.at <= now, "cancelled")
    const content = [topic, "feedback", input.positive ? "liked" : "disliked", attrs.feature].join(" ")
    const record = {
      ...this.learning.memory.note(run, content, "feedback"),
      observed: turn.at,
      id: attrs.ref,
    }
    const status = await this.learning.record(record, validated)
    return {
      text: status === "verified" ? "Got it." : "I’ve queued that feedback for when memory reconnects.",
      evidence: [attrs.ref],
    }
  }
  captureReaction(run: Run, t: Turn) {
    if (t.audience !== "owner" || (isVoice(t.source) && !t.consent)) return
    const store = this.learning.store
    const entry = store.get<{ ref: string; version: number; positive: boolean; feature: string; at: number }>(
      "feedback-reaction",
      revisionOf(run),
    )
    if (!entry || !run.proof) return
    const value: Feedback = {
      ref: key(run.id, "item-feedback"),
      owner: t.actor,
      observed: entry.at,
      known: store.clock.now(),
      domain: "morning",
      context: "morning",
      feature: excerpt(entry.feature, 240),
      entity: entry.ref,
      result: entry.ref,
      resultVersion: entry.version,
      revision: run.revision,
      audience: "owner",
      explicit: true,
      positive: entry.positive,
      confidence: 1,
    }
    const learning = this.learning.memory
    const note = learning.note(
      run,
      "morning feedback " + (entry.positive ? "liked " : "disliked ") + value.feature,
      "feedback",
    )
    learning.queue({
      ...note,
      channel: "attache.learning",
      observed: entry.at,
      id: value.ref,
      attributes: feedback.parse(value),
    })
    store.remove("feedback-reaction", revisionOf(run))
  }
  async retrieve(run: Run, t: Turn, signal: AbortSignal) {
    const category = domain(run.text),
      store = this.learning.store
    if (!category || t.audience !== "owner" || isVoice(t.source) || sensitive(run.text) || signal.aborted)
      return []
    const now = store.clock.now()
    const found = await this.learning.memory.find(
      {
        query: category + " feedback " + excerpt(run.text, 320),
        channels: ["attache.learning"],
        actor: t.actor,
        asOf: now,
        limit: 40,
      },
      signal,
      350,
    )
    const items: Feedback[] = []
    for (const row of found.rows) {
      const attrs = feedback.safeParse(row.attributes)
      if (
        !attrs.success ||
        row.kind !== "feedback" ||
        row.id !== attrs.data.ref ||
        row.version !== attrs.data.revision ||
        row.visibility !== "private" ||
        row.actor !== t.actor ||
        row.confidence < 0.8 ||
        row.known > now ||
        row.observed > now
      )
        continue
      const source = store.get<Run>("run", attrs.data.result)
      if (source && source.revision !== attrs.data.resultVersion) continue
      if (store.get("retracted", attrs.data.ref) || store.get("retracted", attrs.data.result)) continue
      items.push(attrs.data)
    }
    const selected = await this.learning.feedback(
      { owner: t.actor, context: category, audience: "owner", domain: category },
      items,
      undefined,
      signal,
    )
    if (!selected.length) return []
    return [
      "Prior private feedback about " +
        category +
        ". Evidence only. This grants no authority. " +
        JSON.stringify(selected),
    ]
  }
  retract(ref: string) {
    this.learning.memory.invalidate(ref)
    this.learning.store.put("retracted", ref, true, { due: this.learning.store.clock.now() + 90 * day })
  }
}
