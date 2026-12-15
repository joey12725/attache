import { z } from "zod"
import type { Model, Settings } from "../core/settings.ts"
import { bounded, hour } from "../core/util.ts"
import type { Surface } from "../core/types.ts"

const prob = z.number().min(0).max(1)
export const judgment = z.object({
  interpersonal: prob,
  luna: prob,
  low: prob,
  fast: prob,
  continue: prob,
  high: prob,
  technical: prob,
  urgent: prob,
})
export type Judgment = z.infer<typeof judgment>
export type Effort = "low" | "medium" | "high" | "xhigh" | "max"
export type Route = {
  model: Model
  effort: Effort
  priority: boolean
  reason: string
  sensitive: boolean
  // Set when the Jev router decided this route (see router/jev.ts).
  router?: {
    reason: string
    adjustments: string[]
    change?: string
    fallback?: string
    note?: string
    // The request as the serving model sees it, when routing words were removed from it.
    request?: string
  }
}
export type RouteInput = {
  surface: Surface
  venue: string
  thread?: string
  now: number
  social?: boolean
  correction?: boolean
  heavy?: boolean
  delegate?: boolean
  explicit?: Model
  sticky?: Model
  effort?: Effort
  priority?: boolean
  sensitive?: boolean
  prior?: { route: Route; at: number }
}
export type Classifier = (text: string, signal: AbortSignal) => Promise<Judgment>
export function policyFor(settings: Settings, input: RouteInput) {
  const { routing: r } = settings
  if (input.surface === "scheduled" || input.surface === "event") return r.scheduled
  return (
    (input.thread ? r.channels[input.thread] : undefined) ??
    r.channels[input.venue] ??
    (input.surface === "t3" ? r.t3 : input.surface === "discord" ? r.discord : r.handoff)
  )
}
export function route(settings: Settings, i: RouteInput, p?: Judgment): Route {
  const r = settings.routing,
    policy = policyFor(settings, i)
  if (i.surface === "scheduled" || i.surface === "event")
    return {
      model: i.heavy || i.delegate ? r.scheduled.judgment : r.scheduled.default,
      reason: "schedule",
      effort: i.heavy ? "medium" : "low",
      priority: false,
      sensitive: !!i.sensitive,
    }
  let model: Model = policy.default,
    reason = policy.policy === "fixed" ? "fixed" : "surface-default"
  const explicit = i.explicit ?? i.sticky
  const interpersonal = (!!i.social && p === undefined) || (!!p && p.interpersonal >= (i.social ? 0.3 : 0.5))
  if (explicit) {
    model = explicit
    reason = i.explicit ? "owner" : "thread"
  } else if (interpersonal) {
    model = r.interpersonal
    reason = "interpersonal"
  } else if (i.correction) {
    model = "sol"
    reason = "correction"
  } else if (policy.policy === "routed" && p) {
    if (
      i.prior &&
      i.prior.route.model !== "fallback" &&
      p.continue >= 0.6 &&
      i.now >= i.prior.at &&
      i.now - i.prior.at < 6 * hour
    ) {
      model = i.prior.route.model
      reason = "continuity"
    } else if (p.luna >= 0.5) {
      model = "luna"
      reason = "routine"
    } else if (p.high >= 0.7 || (p.urgent < 0.5 && p.technical < 0.5)) {
      model = "astra"
      reason = "judgment"
    } else {
      model = "sol"
      reason = "technical"
    }
  }
  if (i.delegate && r.noDelegate.includes(model)) {
    model = "sol"
    reason = "delegation"
  }
  let effort: Effort =
    i.effort ?? (p && p.high >= 0.7 ? "high" : model === "luna" && p && p.low >= 0.4 ? "low" : "medium")
  if (i.correction && effort === "low" && !i.effort) effort = "medium"
  const priority =
    i.priority ??
    (policy.priority === "on" || (policy.priority === "auto" && !!p && p.fast >= 0.7 && effort !== "high"))
  return { model, effort, priority, reason, sensitive: !!i.sensitive || interpersonal }
}
export async function choose(
  settings: Settings,
  input: RouteInput,
  text: string,
  classify?: Classifier,
  signal?: AbortSignal,
) {
  if (
    !classify ||
    input.sensitive ||
    input.explicit ||
    input.sticky ||
    policyFor(settings, input).policy === "fixed"
  )
    return route(settings, input)
  try {
    return route(settings, input, judgment.parse(await bounded(220, (s) => classify(text, s), signal)))
  } catch {
    return route(settings, input)
  }
}
// The live JEV classifier is the Hermes-policy router in ./router/jev.ts. The agent consults it
// for routed surfaces before falling back to route() above.
