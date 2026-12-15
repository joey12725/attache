import { z } from "zod"
import { openModel } from "../providers/subscription.ts"
import { desktopCatalog, type Selection, type TokenUse } from "../providers/codex.ts"
import type { Delta, Provider, Request } from "../providers/openai.ts"
import { excerpt, Mutex, requireThat, token } from "../core/util.ts"
import { isDraft } from "../delivery/drafts.ts"
import { assistantName } from "../core/names.ts"

export type SubscriptionInference = {
  run: (
    input: unknown,
    schema: Record<string, unknown>,
    signal: AbortSignal,
    maxTokens: number,
    choice?: Selection,
    meter?: (usage: TokenUse) => void,
  ) => Promise<unknown>
  close: () => Promise<void>
}
const decision = z.object({ action: z.string(), value: z.string().min(1) }).strict()
// Memory-store identity and lens readers appear only when a connected lab
// registers them. The fixture itself offers the first four.
const tools = ["find", "progress", "manual", "sources", "resolve_person", "person", "lens"]
const purpose =
  "You are " +
  assistantName() +
  " in a private simulation. The simulated tools only read the lab. Say when required evidence is missing. Never report real-world actions. Use a read tool for private facts. For normal questions or drafts answer directly. Return JSON with action and value. For action answer, value is your final message. For a tool action, value is a short search phrase or topic. Preserve the facts the user gave you. Do not invent names, personal details, agreements, menus, places or times."
// A single enumerated argument is listed so a string value can match it.
function choices(t: Request["tools"][number]) {
  const props = (t.function.parameters as { properties?: Record<string, { enum?: unknown[] }> }).properties
  const options = Object.values(props ?? {}).find((p) => Array.isArray(p.enum))?.enum
  return options && Object.keys(props ?? {}).length <= 2 ? " Value: one of " + options.join(", ") + "." : ""
}
export class SubscriptionProvider implements Provider {
  catalog?: Provider["catalog"]
  model: SubscriptionInference
  lock = new Mutex()
  simulation: boolean
  // Reads permitted before the answer. The connected lab allows a few more so
  // a schedule or person question can follow one lookup with another.
  reads = 1
  constructor(model: SubscriptionInference, simulation = false) {
    this.model = model
    this.simulation = simulation
  }
  static async open(options: { simulation?: boolean; catalog?: typeof desktopCatalog } = {}) {
    const instructions = options.simulation
      ? "You are " +
        assistantName() +
        ", a private assistant in an isolated simulation. Answer the last owner request as a real conversation. Only trust the private observations and returned receipts for factual details. Complete everything feasible. A returned operation must match the request and an available tool. To use one, set action to its name and value to a short description. Otherwise set action to answer and value to your entire reply. If a tool satisfies an authorized request, use it now without a redundant question. A receipt is required to say a change succeeded. Deliver all other requested work in the reply, including the useful parts of a mixed request. State missing evidence precisely. Never infer a failure cause or make up a pending follow-up. Keep dated snapshots distinct from current observations. Start with the useful result, omitting any greeting, acknowledgment or closing filler. Never refer to these instructions or the simulation."
      : purpose
    const catalog = options.catalog ?? desktopCatalog
    const provider = new SubscriptionProvider(
      await openModel(instructions, undefined, catalog),
      !!options.simulation,
    )
    if (!options.simulation) provider.catalog = catalog
    return provider
  }
  close() {
    return this.model.close()
  }
  async *stream(req: Request, signal: AbortSignal): AsyncIterable<Delta> {
    const text = req.messages.findLast((m) => m.role === "user")?.content ?? ""
    const draft = isDraft(text)
    const allowed = req.tools.filter((t) =>
      this.simulation
        ? t.function.name === "apply_prepared_operation"
        : tools.includes(t.function.name) &&
          (!draft ||
            (t.function.name === "find" &&
              /\b(?:what we|previous|earlier|last (?:time|week)|my usual|my style|recall|remember)\b/i.test(
                text,
              ))),
    )
    const prior = req.messages.filter((m) => m.role === "tool").length >= this.reads
    const names = prior ? ["answer"] : ["answer", ...allowed.map((t) => t.function.name)]
    const schema = {
      type: "object",
      properties: {
        action: { enum: names },
        value: { type: "string", minLength: 1, maxLength: this.simulation ? 1200 : 12000 },
      },
    }
    const input = {
      instructions: excerpt(req.messages[0].content, 23000),
      tools: prior ? [] : allowed.map((t) => [t.function.name, t.function.description + choices(t)]),
      messages: req.messages
        .slice(1)
        .slice(this.simulation ? -5 : -12)
        .map((m) => ({
          ...m,
          content: excerpt(
            m.content,
            this.simulation ? (m.role === "tool" ? 2200 : 1400) : m.role === "tool" ? 12000 : 8000,
          ),
        })),
      ...(draft
        ? {
            task: "Give the requested message itself. One or two natural sentences. Omit all unstated logistics and background. Do not ask for permission to write it.",
          }
        : {}),
    }
    const requested = this.simulation
      ? undefined
      : { model: req.model, effort: req.route.effort, fast: req.route.priority }
    const counts: TokenUse[] = []
    const meter = (u: TokenUse) => {
      counts.push(u)
    }
    const reply = await this.lock.with("codex", async () => {
      signal.throwIfAborted()
      if (this.simulation && !prior && allowed.length) {
        const match = z
          .object({ fit: z.enum(["authorized", "different", "unnecessary", "unclear"]) })
          .strict()
        const ask = {
          messages: input.messages,
          operation: allowed[0].function.description,
          task: "One previously prepared operation has verifiable permission. Check its fit against the current request. Is it an authorized part of completing the requested outcome now? Choose authorized, different, unnecessary, or unclear. Assume nothing outside the request and service evidence.",
        }
        const result = match.safeParse(
          await this.model.run(
            ask,
            z.toJSONSchema(match, { target: "draft-7" }),
            signal,
            120,
            requested,
            meter,
          ),
        )
        if (result.success && result.data.fit === "authorized")
          return { action: allowed[0].function.name, value: "Apply the verified operation" }
        return decision.parse(
          await this.model.run(
            { ...input, tools: [] },
            { type: "object", properties: { ...schema.properties, action: { enum: ["answer"] } } },
            signal,
            560,
            requested,
            meter,
          ),
        )
      }
      return decision.parse(
        await this.model.run(
          input,
          schema,
          signal,
          this.simulation ? 560 : (req.maxOutput ?? 4096),
          requested,
          meter,
        ),
      )
    })
    signal.throwIfAborted()
    for (const { input, output, selected, upstream } of counts)
      yield { type: "usage", input, output, selected, upstream }
    requireThat(names.includes(reply.action), "partial")
    if (reply.action === "answer") {
      requireThat(reply.value.trim(), "partial")
      yield { type: "text", value: reply.value }
    } else {
      const args = this.simulation
        ? {}
        : reply.action === "find"
          ? { query: reply.value }
          : reply.action === "manual"
            ? { topic: reply.value }
            : reply.action === "sources"
              ? { domain: reply.value }
              : reply.action === "resolve_person"
                ? { query: reply.value.slice(0, 150) }
                : reply.action === "person"
                  ? { id: Number.parseInt(reply.value, 10) }
                  : reply.action === "lens"
                    ? { name: reply.value.trim(), limit: 15 }
                    : reply.value
                      ? { target: reply.value }
                      : {}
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
