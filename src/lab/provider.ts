import { z } from "zod"
import { SubscriptionProvider, type SubscriptionInference } from "../fixture/model.ts"
import { openModel } from "../providers/subscription.ts"
import type { CodexCatalog } from "../providers/catalog.ts"
import type { TokenUse } from "../providers/codex.ts"
import type { Delta, Request } from "../providers/openai.ts"
import { assistantName, ownerName } from "../core/names.ts"
import { excerpt, requireThat, token } from "../core/util.ts"
import { labToolOrder } from "./tools.ts"

// The desktop subscription answers through a structured decision, not native
// tool calls. The fixture provider offers only its own simulated readers with
// a single string argument. The lab's live tools take structured arguments,
// so when any is offered this provider adds an `args` field holding a JSON
// object and passes it through. Otherwise the fixture behaviour is unchanged.
const simulated = ["find", "progress", "manual", "sources", "resolve_person", "person", "lens"]
const decision = z.object({ action: z.string(), value: z.string().min(1), args: z.string() }).strict()
const guide =
  "Live tools read the owner's real services. Use one when the request needs current facts from it, then answer from its result. When the request has several parts, call a tool for each part that needs one before answering. For a tool action set value to a short phrase and args to a JSON object string with that tool's parameters, or {} when it has none. For a simulated reader args is {}. For answer args is {}. A write tool in this lab only records the request unless its description says the write really happens; when a result is recorded, say it was recorded, not done. A tool result with done false, refused or a failure state means nothing happened; say so."
function simulatedArgs(name: string, value: string) {
  if (name === "find") return { query: value }
  if (name === "manual") return { topic: value }
  if (name === "sources") return { domain: value }
  if (name === "resolve_person") return { query: value.slice(0, 150) }
  if (name === "person") return { id: Number.parseInt(value, 10) }
  if (name === "lens") return { name: value.trim(), limit: 15 }
  return value ? { target: value } : {}
}
export function parseArgs(raw: string) {
  try {
    const v = JSON.parse(raw || "{}")
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}
export const labPolicy = (a = assistantName(), o = ownerName()) =>
  `You are ${a}, ${o}'s personal assistant, running in a lab connected to their real services through live tools such as web search, Home Assistant, a media stack, location history, Plane, a glasses gateway and chat. When` +
  " a request needs current facts from one of those services, call its tool first and answer from the result; do not say you lack the information while a fitting tool is offered. Never put private details in a web search. Return JSON with action, value and args. For action answer, value is your final message. Write tools here only record the request unless their description says the write really happens; when a result is recorded, say it was recorded, not done. Do not invent names, places, times or results."
export class LabProvider extends SubscriptionProvider {
  live: Set<string>
  labModel: SubscriptionInference
  // What the model chose on each step, for the lab's private trace.
  decisions: { action: string; suggested: string[]; offered: number; prior: boolean }[] = []
  constructor(base: SubscriptionProvider, live: Iterable<string>, labModel = base.model) {
    super(base.model, false)
    this.catalog = base.catalog
    this.reads = base.reads
    this.live = new Set(live)
    this.labModel = labModel
  }
  static async wrap(base: SubscriptionProvider, live: Iterable<string>, catalog: CodexCatalog) {
    return new LabProvider(base, live, await openModel(labPolicy(), undefined, catalog))
  }
  override async close() {
    if (this.labModel !== this.model) await this.labModel.close()
    await this.model.close()
  }
  override async *stream(req: Request, signal: AbortSignal): AsyncIterable<Delta> {
    if (!req.tools.some((t) => this.live.has(t.function.name))) {
      yield* super.stream(req, signal)
      return
    }
    const allowed = req.tools.filter(
      (t) => this.live.has(t.function.name) || simulated.includes(t.function.name),
    )
    const prior = req.messages.filter((m) => m.role === "tool").length >= this.reads
    const names = prior ? ["answer"] : ["answer", ...allowed.map((t) => t.function.name)]
    const request = req.messages.findLast((m) => m.role === "user")?.content ?? ""
    const suggested = prior
      ? []
      : labToolOrder(
          request,
          allowed.map((t) => t.function.name),
        ).filter((n) => this.live.has(n))
    const schema = {
      type: "object",
      properties: {
        action: { enum: names },
        value: { type: "string", minLength: 1, maxLength: 12000 },
        args: { type: "string", maxLength: 2000 },
      },
    }
    const input = {
      instructions: excerpt(req.messages[0].content, 23000),
      task: guide,
      ...(suggested.length
        ? {
            suggested:
              "This request concerns " +
              suggested.join(", ") +
              ". Call the fitting one now unless its current result is already in the messages.",
          }
        : {}),
      tools: prior
        ? []
        : allowed.map((t) => [
            t.function.name,
            t.function.description,
            this.live.has(t.function.name)
              ? excerpt(
                  JSON.stringify((t.function.parameters as { properties?: unknown }).properties ?? {}),
                  900,
                )
              : "simulated reader: value is the phrase",
          ]),
      messages: req.messages
        .slice(1)
        .slice(-12)
        .map((m) => ({ ...m, content: excerpt(m.content, m.role === "tool" ? 12000 : 8000) })),
    }
    const counts: TokenUse[] = []
    const choice = { model: req.model, effort: req.route.effort, fast: req.route.priority }
    const reply = await this.lock.with("codex", async () => {
      signal.throwIfAborted()
      // When the request names a live service, a narrow first decision picks
      // the read without the persona's evidence rules in view. The full
      // decision below still answers, using the result.
      if (suggested.length && !req.messages.some((m) => m.role === "tool")) {
        const pick = z
          .object({ action: z.enum(["none", ...suggested] as [string, ...string[]]), args: z.string() })
          .strict()
          .safeParse(
            await this.labModel.run(
              {
                task: "Choose the live tool call that gets the current facts this request needs, with its arguments as a JSON object string. Choose none only if no listed tool fits.",
                request: excerpt(request, 4000),
                tools: allowed
                  .filter((t) => suggested.includes(t.function.name))
                  .map((t) => [
                    t.function.name,
                    t.function.description,
                    excerpt(
                      JSON.stringify((t.function.parameters as { properties?: unknown }).properties ?? {}),
                      900,
                    ),
                  ]),
              },
              {
                type: "object",
                properties: {
                  action: { enum: ["none", ...suggested] },
                  args: { type: "string", maxLength: 2000 },
                },
              },
              signal,
              400,
              choice,
              (u) => counts.push(u),
            ),
          )
        if (pick.success && pick.data.action !== "none")
          return { action: pick.data.action, value: "live read", args: pick.data.args }
      }
      return decision.parse(
        await this.labModel.run(input, schema, signal, req.maxOutput ?? 4096, choice, (u) => counts.push(u)),
      )
    })
    signal.throwIfAborted()
    this.decisions.push({ action: reply.action, suggested, offered: allowed.length, prior })
    for (const { input: i, output, selected, upstream } of counts)
      yield { type: "usage", input: i, output, selected, upstream }
    requireThat(names.includes(reply.action), "partial")
    if (reply.action === "answer") {
      requireThat(reply.value.trim(), "partial")
      yield { type: "text", value: reply.value }
    } else {
      const args = this.live.has(reply.action)
        ? parseArgs(reply.args)
        : simulatedArgs(reply.action, reply.value)
      yield {
        type: "call",
        call: {
          id: token(),
          type: "function",
          function: { name: reply.action, arguments: JSON.stringify(args) },
        },
      }
    }
    yield { type: "stop" }
  }
}
