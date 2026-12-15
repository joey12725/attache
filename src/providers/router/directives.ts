// Explicit main-model directives in the owner's own words: model, reasoning effort and speed.
// Port of the Hermes model router plugin 0.7.1 directives module.
//
// A clear directive must not depend on a classifier clearing a probability bar, so this module reads
// them deterministically. It reads only the owner's text for this turn: quoted lines and quoted strings,
// code, attachments and transcripts are never instructions. It separates a request about the model
// serving *this* turn from mentions that are about something else: subagents and workers, scheduled
// jobs, comparisons, configuration and future plans. A plan that picks a model per phase ("for
// planning use Astra; implementation use Sol") is kept as a conditional directive rather than
// collapsed into one model, and a literal model ID the router cannot serve is reported, never
// silently swapped for a supported one.
//
// Attaché difference: directives name a family (luna, sol, astra) or "glm", never a release. A
// literal release ID of a known family ("gpt-<version>-sol") counts as that family, because the
// owner's rule is to follow the current release of the chosen family.
import { parseRelease } from "../catalog.ts"

export const ROUTER_MODELS = ["luna", "sol", "astra", "glm"] as const
export type RouterModel = (typeof ROUTER_MODELS)[number]
export type RouterEffort = "low" | "medium" | "high" | "xhigh" | "max"

const MODEL_ALIASES: [RegExp, RouterModel][] = [
  [/\b(?:gpt[- ]?)?\d+(?:\.\d+)*[- ]?sol\b|\bsol\b/i, "sol"],
  [/\b(?:gpt[- ]?)?\d+(?:\.\d+)*[- ]?luna\b|\bluna\b/i, "luna"],
  [/\b(?:gpt[- ]?)?\d+(?:\.\d+)*[- ]?astra\b|\bastra\b/i, "astra"],
  [/\bglm(?:[- ]?\d+(?:\.\d+)*)?\b/i, "glm"],
]
// A literal vendor model ID, e.g. "gpt-<n>-sol" or "glm-<n>-flash".
const LITERAL_ID = /\b(?:gpt|glm|claude|gemini|o\d)[-.][a-z0-9][a-z0-9.-]*\b/gi

const EFFORT_WORDS: [RegExp, RouterEffort][] = [
  [/\b(?:x-?high|extra[- ]high)\b/i, "xhigh"],
  [/\bmax(?:imum)?\b/i, "max"],
  [/\bhigh\b/i, "high"],
  [/\bmed(?:ium)?\b/i, "medium"],
  [/\blow\b/i, "low"],
]
const EFFORT_KEYWORD = /\b(?:reasoning|effort|thinking)\b/i
const NOT_FAST =
  /\bnon[- ]?fast\b|\bnot\s+(?:on\s+|in\s+|using\s+)?fast\b|\bno\s+fast\b|\bwithout\s+fast\b|\bslow(?:\s+mode)?\b|\bnormal\s+(?:speed|mode)\b|\bturn\s+off\s+fast\b|\bfast\s+mode\s+off\b/i
const FAST = /\bfast(?:\s+mode)?\b|\bpriority\s+mode\b/i
const FAST_MODE_PHRASE = /\bfast\s+mode\b|\bpriority\s+mode\b/i

const ELSEWHERE =
  /\bsub-?agents?\b|\bworkers?\b|\bdelegat\w*\b|\bspawn\w*\b|\bcron\b|\bscheduled?\b|\bjobs?\b|\bcompar\w*\b|\bversus\b|\bvs\.?\b|\bbenchmark\w*\b|\bconfig\w*\b|\bdefault\b|\bsettings?\b|\bnext\s+time\b|\btomorrow\b|\blater\b|\bin\s+the\s+future\b|\bfrom\s+now\s+on\b|\binto\s+both\b/i
const AGENT_NOUN =
  /\bsub-?agents?\b|\bworkers?\b|\bdelegat\w*\b|\bspawn\w*\b|\bcron\b|\bscheduled?\b|\bjobs?\b/i
const TIME_OR_CONFIG =
  /\bconfig\w*\b|\bdefault\b|\bsettings?\b|\bnext\s+time\b|\btomorrow\b|\blater\b|\bin\s+the\s+future\b|\bfrom\s+now\s+on\b/i
const ACTIVITY = /\bcompar\w*\b|\bversus\b|\bvs\.?\b|\bbenchmark\w*\b|\binto\s+both\b/i
const STRONG_VERB = /^(?:use|using|switch(?:ing)?\s+to|swap\s+to|go\s+(?:with|to)|move\s+to|have|let|try)$/i
const CONDITIONAL = /^\s*(?:for|when|if|during|while)\b/i
const DIRECTIVE_VERB =
  /\b(?:use|using|switch(?:ing)?\s+to|swap\s+to|go\s+(?:with|to)|move\s+to|with|have|let|on|via|try)\b/gi
const FILLER = new Set(["", "ok", "okay", "please", "and", "now", "ok,", "okay,"])
const VERB_LEADS = /^(?:please|and|now|ok|okay|just|then|so)\b/i
const QUOTED_LINE = /^\s*>.*$/gm
const QUOTED_SPAN = /“[^”]*”|"[^"\n]*"|`[^`\n]*`|```[\s\S]*?```/g
const SPEC_WORD =
  /^(?:x-?high|extra|max(?:imum)?|high|med(?:ium)?|low|reasoning|effort|thinking|fast|mode|non-?fast|not|on|no|slow|normal|speed|please|,)$/i

export type Directives = {
  model?: RouterModel
  reasoningEffort?: RouterEffort
  fastMode?: boolean
  conditional: [string, RouterModel][]
  unsupported: string[]
  evidence: string[]
  ignored: string[]
}
export const noDirectives = (): Directives => ({
  conditional: [],
  unsupported: [],
  evidence: [],
  ignored: [],
})
export function directiveFields(d: Directives) {
  const named = new Set<string>()
  if (d.model !== undefined) named.add("model")
  if (d.reasoningEffort !== undefined) named.add("reasoning_effort")
  if (d.fastMode !== undefined) named.add("service_tier")
  return named
}
// For the route record: the fields only, never the owner's words.
export function directiveSummary(d: Directives) {
  return {
    model: d.model ?? null,
    reasoning_effort: d.reasoningEffort ?? null,
    fast_mode: d.fastMode ?? null,
    conditional_models: d.conditional.map(([, m]) => m),
    unsupported: d.unsupported,
    evidence_clauses: d.evidence.length,
    ignored_mentions: d.ignored.length,
  }
}

// The owner's text with quoted lines, quoted strings and code removed.
export function ownWords(text: string) {
  return (text || "").replace(QUOTED_LINE, " ").replace(QUOTED_SPAN, " ")
}

function lastMatch(re: RegExp, text: string) {
  let last: RegExpExecArray | undefined
  re.lastIndex = 0
  for (let m = re.exec(text); m; m = re.exec(text)) last = m
  return last
}
function modelIn(clause: string): [RouterModel, RegExpExecArray] | undefined {
  let best: [RouterModel, RegExpExecArray] | undefined
  for (const [pattern, model] of MODEL_ALIASES) {
    const m = pattern.exec(clause)
    if (m && (!best || m.index < best[1].index)) best = [model, m]
  }
  return best
}
function aboutSomethingElse(before: string, after: string) {
  if (AGENT_NOUN.test(before) || TIME_OR_CONFIG.test(before)) return true
  const verb = lastMatch(DIRECTIVE_VERB, before)
  if (verb && ACTIVITY.test(before.slice(verb.index + verb[0].length))) return true
  if (ACTIVITY.test(before) && (!verb || !STRONG_VERB.test(verb[0]))) return true
  const words = after.split(/\s+/).filter(Boolean)
  while (words.length && SPEC_WORD.test(words[0].replace(/^[,.]+|[,.]+$/g, ""))) words.shift()
  if (words.length && words[0].toLowerCase() === "to") return false
  const window: string[] = []
  for (const word of words.slice(0, 3)) {
    if (modelIn(word)) break
    window.push(word)
  }
  return ELSEWHERE.test(window.join(" "))
}
function clauses(text: string) {
  const spaced = text.replace(/[()]/g, " ; ")
  return spaced
    .split(/[;\n]|(?<=[.!?])\s+|,\s*(?:and\s+|but\s+|then\s+)?(?=(?:for|when|if|use|using)\b)/)
    .map((p) => (p ?? "").trim())
    .filter(Boolean)
}
function effortIn(clause: string, needKeyword: boolean): RouterEffort | undefined {
  if (needKeyword && !EFFORT_KEYWORD.test(clause)) return
  for (const [pattern, level] of EFFORT_WORDS) if (pattern.test(clause)) return level
}
function speedIn(clause: string, needPhrase: boolean): boolean | undefined {
  if (NOT_FAST.test(clause)) return false
  if (needPhrase) return FAST_MODE_PHRASE.test(clause) ? true : undefined
  return FAST.test(clause) ? true : undefined
}
const knownFamily = (literal: string) => {
  const parsed = parseRelease(literal)
  return !!parsed && ["luna", "sol", "astra"].includes(parsed.family)
}

// Read explicit main-model directives from the owner's own words for this turn.
// `glmModel` is the owner-configured GLM model ID, the only GLM literal that is supported.
export function parseDirectives(text: string, glmModel = ""): Directives {
  let words = ownWords(text)
  const supported = (literal: string) => knownFamily(literal) || (!!glmModel && literal === glmModel)
  const unsupported: string[] = []
  for (const m of words.matchAll(LITERAL_ID)) {
    const literal = m[0].toLowerCase().replace(/[.-]+$/, "")
    if (!supported(literal)) unsupported.push(literal)
  }
  // Blank unsupported literal IDs so an alias inside one is not read as a supported model.
  words = words.replace(LITERAL_ID, (m) => (supported(m.toLowerCase()) ? m : " "))

  const conditional: [string, RouterModel][] = []
  const ignored: string[] = []
  let candidates: { clause: string; named: RouterModel; prefix: string; rest: string }[] = []
  const plain: string[] = []
  for (const clause of clauses(words)) {
    const found = modelIn(clause)
    if (!found) {
      plain.push(clause)
      continue
    }
    const [named, match] = found
    const before = clause.slice(0, match.index),
      after = clause.slice(match.index + match[0].length)
    if (aboutSomethingElse(before, after)) {
      ignored.push(clause)
      continue
    }
    if (CONDITIONAL.test(clause)) {
      conditional.push([clause, named])
      continue
    }
    const verb = lastMatch(DIRECTIVE_VERB, before)
    if (!verb && !FILLER.has(before.trim().toLowerCase())) {
      ignored.push(clause)
      continue
    }
    const prefix = verb ? before.slice(0, verb.index).trim() : ""
    candidates.push({ clause, named, prefix, rest: before + " " + after })
  }
  if (conditional.length) {
    const branches = candidates.filter((c) => c.prefix && !VERB_LEADS.test(c.prefix))
    conditional.push(...branches.map((c) => [c.clause, c.named] as [string, RouterModel]))
    candidates = candidates.filter((c) => !branches.includes(c))
  }
  let model: RouterModel | undefined, effort: RouterEffort | undefined, fast: boolean | undefined
  const evidence: string[] = []
  if (new Set(candidates.map((c) => c.named)).size > 1) {
    ignored.push(...candidates.map((c) => c.clause))
    candidates = []
  }
  for (const c of candidates) {
    model = c.named
    evidence.push(c.clause)
    effort = effort ?? effortIn(c.rest, false)
    if (fast === undefined) fast = speedIn(c.rest, false)
  }
  for (const clause of plain) {
    if (ELSEWHERE.test(clause)) continue
    const clauseEffort = effortIn(clause, true),
      clauseFast = speedIn(clause, true)
    if (clauseEffort || clauseFast !== undefined) {
      effort = effort ?? clauseEffort
      fast = fast === undefined ? clauseFast : fast
      evidence.push(clause)
    }
  }
  let plan = conditional
  if (conditional.length === 1 && model === undefined) {
    const [clause, named] = conditional[0]
    model = named
    plan = []
    evidence.push(clause)
  }
  return {
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { reasoningEffort: effort } : {}),
    ...(fast !== undefined ? { fastMode: fast } : {}),
    conditional: plan,
    unsupported: [...new Set(unsupported)],
    evidence,
    ignored,
  }
}

// ── What the serving model sees ──────────────────────────────────────────────
// A routing directive is for the router, not the model. Left in the request, "use astra for this:
// …" reads to the model as a request to reach an agent named Astra (the assistant may answer "I
// couldn't reach Astra" while Astra serves the turn). The router keeps the owner's words
// unchanged in the record; the model gets the request with a leading or trailing directive phrase
// removed. Only a phrase that is wholly routing is removed: a verb, a family, optional effort and
// speed words and "for this". Anything else in the message stays as the owner wrote it.
const FAMILY_WORD = String.raw`(?:gpt[- ]?\d+(?:\.\d+)*[- ]?)?(?:astra|sol|luna)`
const ROUTE_VERB = String.raw`(?:use|using|switch(?:ing)?\s+to|swap\s+to|go\s+with|move\s+to|try)`
const ROUTE_SPEC = String.raw`(?:with|and|at|in|on|low|med(?:ium)?|high|x-?high|extra[- ]high|max(?:imum)?|effort|reasoning|thinking|fast|mode|priority|normal|slow|speed|non-?fast|not|no|the)`
const LEADING_DIRECTIVE = new RegExp(
  String.raw`^\s*(?:(?:please|ok(?:ay)?|now|just|hey)[,\s]+)*${ROUTE_VERB}\s+(?:the\s+)?${FAMILY_WORD}(?:\s+model)?(?:[\s,]+${ROUTE_SPEC}\b)*(?:\s+(?:for|on)\s+(?:this|that|it)(?:\s+one)?)?\s*(?:[,:;.!—–-]+\s*|$)`,
  "i",
)
// A trailing directive must follow a clause boundary (a comma, semicolon, dash, parenthesis or the
// end of a sentence), so "let's switch to sol" or "the weather on sol" is never cut.
const TRAILING_DIRECTIVE = new RegExp(
  String.raw`(?:\s*[,;(—–-]+\s*|(?<=[.!?])\s+)(?:please\s+)?${ROUTE_VERB}\s+(?:the\s+)?${FAMILY_WORD}(?:\s+model)?(?:[\s,]+${ROUTE_SPEC}\b)*(?:\s+(?:for|on)\s+(?:this|that|it)(?:\s+one)?)?(?:\s+please)?\s*\)?\s*[.!]?\s*$`,
  "i",
)
const FRAGMENT_END =
  /\b(?:to|let's|lets|let us|want|wanna|gonna|should|could|would|will|can|the|a|an)\s*[,:;—–-]?$/i
// The owner's text with quoted lines, quoted strings and code blanked to the same length, so a match can
// be located in the original without ever touching quoted material.
const masked = (text: string) =>
  text
    .replace(QUOTED_LINE, (m) => "\u0000".repeat(m.length))
    .replace(QUOTED_SPAN, (m) => "\u0000".repeat(m.length))
// `served` is the family actually serving the turn. A phrase is removed only when it names that
// family, so a directive the router did not follow (a voice turn, an owner pin) stays in the request.
// A leading phrase the parser set aside (e.g. "use astra for this: compare …", where "compare" reads
// as ELSEWHERE) is still removed when the phrase on its own is a directive for the serving family.
export function withoutDirectives(text: string, d: Directives, served?: string) {
  const own = masked(text)
  const strip = (re: RegExp, leading: boolean) => {
    const m = re.exec(own)
    if (!m || m[0].includes("\u0000")) return text
    const named = modelIn(m[0])?.[0]
    if (!named) return text
    const followed = d.model !== undefined && d.model !== "glm" && named === d.model
    const ok = served
      ? named === served && (followed || (leading && parseDirectives(m[0]).model === named))
      : followed
    return ok ? text.slice(0, m.index) + text.slice(m.index + m[0].length) : text
  }
  let out = strip(LEADING_DIRECTIVE, true)
  const trailing = out === text
  if (trailing) out = strip(TRAILING_DIRECTIVE, false)
  out = out.trim()
  // Never leave the model an empty or fragmentary request.
  if (out === text.trim() || out.length < 3) return text
  if (trailing && (out.split(/\s+/).length < 3 || FRAGMENT_END.test(out))) return text
  return out.charAt(0).toUpperCase() + out.slice(1)
}
// Whether the owner's own words name a GPT family at all (directive or not).
export function namesFamily(text: string) {
  return MODEL_ALIASES.slice(0, 3).some(([pattern]) => pattern.test(ownWords(text)))
}
