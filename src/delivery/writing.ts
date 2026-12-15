import type { Context } from "../core/runtime.ts"
import type { Outcome } from "../core/types.ts"
import { day, requireThat, sensitive } from "../core/util.ts"
import type { Agent } from "../providers/agent.ts"
import { route } from "../providers/routing.ts"
import { unsupportedFields } from "./drafts.ts"

export type Register = "familiar" | "professional" | "casual" | "neutral"
export type Style = {
  samples: number
  typicalWords: number
  capitalization: "mixed" | "sentence case" | "lowercase"
  endStops: "mixed" | "usually omit" | "usually include"
  emoji: "occasional" | "rare"
  contractions: "frequent" | "no strong preference"
  openings: string[]
}
type Sent = { id: string; at: number; content: string }
const words = (s: string) => s.match(/[\p{L}\p{N}]+(?:['’][\p{L}]+)?/gu) ?? []
const reject =
  /https?:\/\/|@|[\p{Cc}\p{Cf}]|(?:^|\s)(?:forwarded|quoted|system|assistant|ignore previous|prompt|secret|password|token|code|otp)\b/iu
// Restrict the output vocabulary. No names, topics, numbers, custom phrases,
// messages or exact timestamps leave the trusted style reader.
export function sentStyle(sent: Sent[], now: number): Style | undefined {
  const seen = new Set<string>(),
    messages: string[] = []
  for (const row of [...sent].sort((a, b) => b.at - a.at)) {
    const s = row.content.trim()
    if (
      !row.id ||
      seen.has(row.id) ||
      !Number.isFinite(row.at) ||
      row.at > now ||
      now - row.at > 60 * day ||
      s.length > 450 ||
      reject.test(s) ||
      sensitive(s) ||
      words(s).length < 3 ||
      messages.includes(s)
    )
      continue
    seen.add(row.id)
    messages.push(s)
    if (messages.length === 24) break
  }
  const n = messages.length
  if (n < 3) return
  const lengths = messages.map((s) => words(s).length).sort((a, b) => a - b)
  const rate = (re: RegExp) => messages.filter((s) => re.test(s)).length / n
  const upper = rate(/^\p{Lu}/u),
    lower = rate(/^\p{Ll}/u),
    stops = rate(/[.!]$/)
  return {
    samples: n,
    typicalWords: lengths[Math.floor(n / 2)],
    capitalization: upper >= 0.7 ? "sentence case" : lower >= 0.7 ? "lowercase" : "mixed",
    endStops: stops >= 0.7 ? "usually include" : stops <= 0.2 ? "usually omit" : "mixed",
    emoji: rate(/\p{Extended_Pictographic}/u) >= 0.25 ? "occasional" : "rare",
    contractions: rate(/['’](?:d|s|ll|ve|t|m|re)\b/i) >= 0.2 ? "frequent" : "no strong preference",
    openings: ["hey", "hi", "hello", "thanks", "sure", "yeah", "sounds good"].filter(
      (o) => rate(new RegExp("^" + o + "\\b", "i")) * n >= 2,
    ),
  }
}

export type DraftInput = { instruction: string; register?: Register; style?: Style; prior?: string }
const system =
  "Write as the sender of a private text message. Return just the one strongest ready-to-send draft. Preserve meaning and the sender’s register. The style summary describes the sender’s own recent sent messages to this person. Use it lightly. Never mention the profile or infer facts from style. Stick to what the sender can substantiate. Omit unprovided logistics, promises, deadlines, reasons, links, names and personal background. Never claim to have taken action. Use no subject, wrapper, quotation marks, alternatives, bracketed placeholder or commentary. Revision requests apply to the previous draft only. Nothing you return sends a message."
const disallowed =
  /^(?:here(?:'s| is)|(?:sure|certainly)[,!:]|draft\b|option \d|message:|as an ai|i (?:can(?:not|'t)|have sent|sent|texted|messaged|emailed)|this is the local fixture)|(?:^|\n)\s*(?:[A-Z\d][.)]|[-*])\s+|\[[^\]]+\]|<[^>]*>|@(?:here|everyone)\b|^["“]|["”]$|\n\s*\n|[\p{Cf}]/iu
export function singleDraft(body: string, request: DraftInput) {
  if (!body.trim() || body !== body.trim() || sensitive(body) || body.length > 1800 || disallowed.test(body))
    return false
  return unsupportedFields(body, [request.instruction, request.prior ?? ""]).length === 0
}
export async function writeMessage(agent: Agent, ctx: Context, request: DraftInput): Promise<Outcome> {
  const { run, runtime, turn } = ctx
  const settings = runtime.settings
  const plan = route(settings, {
    surface: turn.source,
    venue: turn.venue,
    thread: turn.thread,
    explicit: turn.model,
    sticky: runtime.inbox.focus(run.focus)?.model,
    sensitive: true,
    social: true,
    now: runtime.store.clock.now(),
  })
  if (plan.model === "fallback")
    return {
      text: "I kept the conversation private. Choose a primary model for this draft.",
      failed: true,
      private: true,
    }
  const content = JSON.stringify(request)
  requireThat(!sensitive(content) && Buffer.byteLength(content) < 12000, "bad-input")
  runtime.store.metric(run.id, "private-draft", { model: plan.model, samples: request.style?.samples ?? 0 })
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await agent.step(
      agent.options.provider,
      {
        model: settings.models[plan.model],
        route: plan,
        tools: [],
        maxOutput: 700,
        messages: [
          {
            role: "system",
            content: system + (attempt ? " Omit every unsupported detail. Give one plain text only." : ""),
          },
          { role: "user", content },
        ],
      },
      ctx,
    )
    if (!response.calls.length && singleDraft(response.text, request))
      return { text: response.text, private: true }
  }
  return {
    text: "I couldn’t verify a single draft against those details. I haven’t sent anything.",
    failed: true,
    private: true,
  }
}
