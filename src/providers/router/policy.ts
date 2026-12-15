// Pure routing logic ported from Hermes model router plugin 0.7.1 (core.py and voice.py):
// configuration, Jev state construction and answer interpretation. Nothing here performs I/O
// beyond reading the owner's router files, so it is unit-testable without Jev.
//
// Attaché differences: the policy labels are families (luna, sol, astra) plus "glm", never a
// release. The concrete GPT release is resolved later from the live Codex catalog. Timestamps
// are epoch milliseconds internally and rendered exactly as Hermes renders them.
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { redact, sha } from "../../core/util.ts"
import { assistantName, ownerName } from "../../core/names.ts"
import { parseToml, type TomlTable, type TomlValue } from "./toml.ts"
import type { Directives, RouterEffort, RouterModel } from "./directives.ts"

export const CONTEXT_MODELS = ["luna", "sol", "astra"] as const
export type ContextModel = (typeof CONTEXT_MODELS)[number]
export const GLM: RouterModel = "glm"
export const REASONING_LEVELS: RouterEffort[] = ["low", "medium", "high", "xhigh", "max"]
const MODEL_RANK: Record<ContextModel, number> = { luna: 0, sol: 1, astra: 2 }
export const CONTINUITY_CHOICES = ["same_task", "harder", "easier", "different_task"] as const
export type Decision = { model: RouterModel; effort: RouterEffort; fast: boolean }
const isContext = (m: unknown): m is ContextModel => CONTEXT_MODELS.includes(m as ContextModel)

export type Thresholds = {
  luna_min_probability: number
  astra_min_probability: number
  explicit_model_min_probability: number
  fast_min_probability: number
  explicit_fast_min_probability: number
  explicit_slow_min_probability: number
  max_effort_min_probability: number
  effort_confidence: number
  refusal_pushback_min_probability: number
  glm_continuation_min_probability: number
  refusal_likely_min_probability: number
  glm_effort_confidence: number
  route_change_min_probability: number
}
export const defaultThresholds = (): Thresholds => ({
  luna_min_probability: 0.5,
  astra_min_probability: 0.5,
  explicit_model_min_probability: 0.8,
  fast_min_probability: 0.5,
  explicit_fast_min_probability: 0.8,
  explicit_slow_min_probability: 0.8,
  max_effort_min_probability: 0.5,
  effort_confidence: 0.7,
  refusal_pushback_min_probability: 0.6,
  glm_continuation_min_probability: 0.6,
  refusal_likely_min_probability: 0.8,
  glm_effort_confidence: 0.9,
  route_change_min_probability: 0.6,
})
export type VoiceThresholds = {
  luna_bias_probability: number
  explicit_model_min_probability: number
  explicit_effort_min_probability: number
  effort_confidence: number
  effort_cap: RouterEffort
}
export const defaultVoiceThresholds = (): VoiceThresholds => ({
  luna_bias_probability: 0.3,
  explicit_model_min_probability: 0.8,
  explicit_effort_min_probability: 0.8,
  effort_confidence: 0.55,
  effort_cap: "medium",
})

export type RouterConfig = {
  // The Jev model is owner configuration (config/assistant/router/router.toml); there is no code default.
  jevModel: string
  endpoint: string
  apiKeyRef: string
  timeoutSeconds: number
  deadlineSeconds: number
  contextMessages: number
  contextTurns: number
  continuityMaxAgeSeconds: number
  thresholds: Thresholds
  glm: {
    enabled: boolean
    model: string
    apiKeyRef: string
    baseUrl: string
    checkSeconds: number
    checkTimeoutSeconds: number
    minEffort: RouterEffort
  }
  fallback: Decision
  messageMaxChars: number
  currentMessageMaxChars: number
  attachmentMaxTotalChars: number
  wave: {
    enabled: boolean
    apiKeyRef: string
    baseUrl: string
    trigger: RegExp
    maxChars: number
    minTranscriptChars: number
    sessionsToScan: number
    cacheSeconds: number
    timeoutSeconds: number
  }
  voice: { thresholds: VoiceThresholds; speaker: Decision; fallback: Decision }
  policyHash: string
}

const table = (t: TomlTable, k: string): TomlTable => {
  const v = t[k]
  if (v === undefined) return {}
  if (typeof v !== "object" || Array.isArray(v)) throw new Error("router config: [" + k + "] must be a table")
  return v
}
function num(t: TomlTable, k: string, fallback?: number): number {
  const v = t[k] ?? fallback
  if (typeof v !== "number" || !Number.isFinite(v))
    throw new Error("router config: " + k + " must be a number")
  return v
}
function str(t: TomlTable, k: string, fallback?: string): string {
  const v = t[k] ?? fallback
  if (typeof v !== "string" || !v) throw new Error("router config: " + k + " must be a string")
  return v
}
function bool(t: TomlTable, k: string, fallback: boolean): boolean {
  const v = t[k] ?? fallback
  if (typeof v !== "boolean") throw new Error("router config: " + k + " must be a boolean")
  return v
}
const effortOf = (v: string, what: string): RouterEffort => {
  if (!REASONING_LEVELS.includes(v as RouterEffort)) throw new Error("router config: unsupported " + what)
  return v as RouterEffort
}
const familyOf = (v: string, what: string): ContextModel => {
  if (!isContext(v)) throw new Error("router config: " + what + " must be luna, sol or astra")
  return v
}

export type Policy = { questions: TomlTable; voiceQuestions: TomlTable; config: RouterConfig }

// Load router.toml and the two policies it names (paths relative to router.toml).
export function loadRouter(file: string): Policy {
  const raw = readFileSync(file, "utf8")
  const parsed = parseToml(raw)
  const router = table(parsed, "router")
  const dir = dirname(resolve(file))
  const policyFile = resolve(dir, str(router, "policy", "policy.toml"))
  const voiceFile = resolve(dir, str(router, "voice_policy", "policy-voice.toml"))
  const policyText = readFileSync(policyFile, "utf8"),
    voiceText = readFileSync(voiceFile, "utf8")
  const config = routerConfig(parsed, sha(raw + "\0" + policyText + "\0" + voiceText).slice(0, 12))
  return {
    config,
    questions: loadQuestions(parseToml(policyText)),
    voiceQuestions: loadVoiceQuestions(parseToml(voiceText)),
  }
}

export function routerConfig(parsed: TomlTable, policyHash = ""): RouterConfig {
  const router = table(parsed, "router"),
    t = table(parsed, "thresholds"),
    glm = table(parsed, "glm"),
    fallback = table(parsed, "fallback"),
    context = table(parsed, "context"),
    attachments = table(parsed, "attachments"),
    wave = table(parsed, "wave"),
    voice = table(parsed, "voice"),
    vt = table(voice, "thresholds"),
    speaker = table(voice, "speaker"),
    vcFallback = table(voice, "fallback")
  const defaults = defaultThresholds(),
    voiceDefaults = defaultVoiceThresholds()
  const thresholds = Object.fromEntries(
    Object.entries(defaults).map(([k, v]) => [k, num(t, k, v)]),
  ) as Thresholds
  const config: RouterConfig = {
    jevModel: str(router, "model"),
    endpoint: str(router, "endpoint"),
    apiKeyRef: str(router, "api_key_ref"),
    timeoutSeconds: num(router, "timeout_seconds", 15),
    deadlineSeconds: num(router, "deadline_seconds", 20),
    contextMessages: num(router, "context_messages", 12),
    contextTurns: num(router, "context_turns", 4),
    continuityMaxAgeSeconds: num(router, "continuity_max_age_seconds", 6 * 3600),
    thresholds,
    glm: {
      enabled: bool(glm, "enabled", false),
      model: str(glm, "model", "glm"),
      apiKeyRef: str(glm, "api_key_ref", "glm"),
      baseUrl: str(glm, "base_url", "https://invalid.example"),
      checkSeconds: num(glm, "check_seconds", 300),
      checkTimeoutSeconds: num(glm, "check_timeout_seconds", 20),
      minEffort: effortOf(str(glm, "min_effort", "medium"), "glm min_effort"),
    },
    fallback: {
      model: familyOf(str(fallback, "family", "sol"), "fallback family"),
      effort: effortOf(str(fallback, "reasoning_effort", "medium"), "fallback effort"),
      fast: bool(fallback, "fast_mode", false),
    },
    messageMaxChars: num(context, "message_max_chars", 2000),
    currentMessageMaxChars: num(context, "current_message_max_chars", 6000),
    attachmentMaxTotalChars: num(attachments, "max_total_chars", 24000),
    wave: {
      enabled: bool(wave, "enabled", false),
      apiKeyRef: str(wave, "api_key_ref", "wave"),
      baseUrl: str(wave, "base_url", "https://invalid.example"),
      trigger: new RegExp(str(wave, "trigger_pattern", "\\bwave\\b"), "i"),
      maxChars: num(wave, "max_chars", 40000),
      minTranscriptChars: num(wave, "min_transcript_chars", 40),
      sessionsToScan: num(wave, "sessions_to_scan", 10),
      cacheSeconds: num(wave, "cache_seconds", 300),
      timeoutSeconds: num(wave, "timeout_seconds", 8),
    },
    voice: {
      thresholds: {
        luna_bias_probability: num(vt, "luna_bias_probability", voiceDefaults.luna_bias_probability),
        explicit_model_min_probability: num(
          vt,
          "explicit_model_min_probability",
          voiceDefaults.explicit_model_min_probability,
        ),
        explicit_effort_min_probability: num(
          vt,
          "explicit_effort_min_probability",
          voiceDefaults.explicit_effort_min_probability,
        ),
        effort_confidence: num(vt, "effort_confidence", voiceDefaults.effort_confidence),
        effort_cap: effortOf(str(vt, "effort_cap", voiceDefaults.effort_cap), "voice effort_cap"),
      },
      speaker: {
        model: familyOf(str(speaker, "family", "luna"), "speaker family"),
        effort: effortOf(str(speaker, "reasoning_effort", "low"), "speaker effort"),
        fast: true,
      },
      fallback: {
        model: familyOf(str(vcFallback, "family", "luna"), "voice fallback family"),
        effort: effortOf(str(vcFallback, "reasoning_effort", "low"), "voice fallback effort"),
        fast: true,
      },
    },
    policyHash,
  }
  if (!(config.deadlineSeconds > 0 && config.deadlineSeconds < 30))
    throw new Error("router config: deadline_seconds must be positive and below 30")
  if (!(config.timeoutSeconds > 0)) throw new Error("router config: timeout_seconds must be positive")
  if (config.contextMessages < 0 || config.contextTurns < 0)
    throw new Error("router config: context sizes must be non-negative")
  return config
}

// Strip instructions and criteria exactly as Hermes' load_questions does.
function normalize(questions: TomlTable) {
  for (const q of Object.values(questions) as TomlTable[]) {
    q.instructions = String(q.instructions).trim()
    const c = q.criteria as TomlValue
    q.criteria = Array.isArray(c)
      ? c.map((x) => String(x).trim())
      : Object.fromEntries(Object.entries(c as TomlTable).map(([k, v]) => [k, String(v).trim()]))
  }
  return questions
}
const keysOf = (q: TomlTable, name: string) =>
  Object.keys((q[name] as TomlTable).criteria as TomlTable).sort()
const same = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i])
function effortCriteriaOk(q: TomlTable) {
  const c = (q.effort as TomlTable).criteria
  return (
    Array.isArray(c) &&
    same(
      c.map((x) => String(x).split(" — ", 1)[0]),
      REASONING_LEVELS,
    )
  )
}
export function loadQuestions(parsed: TomlTable): TomlTable {
  const questions = normalize(structuredClone(parsed.questions as TomlTable))
  if (!same(keysOf(questions, "model"), [...CONTEXT_MODELS].sort()))
    throw new Error("model question criteria must be exactly the context families")
  if (!effortCriteriaOk(questions))
    throw new Error("effort criteria must match the supported reasoning levels in order")
  if (!same(keysOf(questions, "explicit_model"), ["none", ...CONTEXT_MODELS, GLM].sort()))
    throw new Error("explicit_model criteria must be 'none' plus the allowed models")
  for (const name of [
    "fast",
    "explicit_fast",
    "explicit_slow",
    "refusal_pushback",
    "glm_continuation",
    "refusal_likely",
  ])
    if ((questions[name] as TomlTable)?.type !== "noul") throw new Error(name + " question must be a noul")
  if (questions.continuity && !same(keysOf(questions, "continuity"), [...CONTINUITY_CHOICES].sort()))
    throw new Error("continuity criteria must be exactly " + CONTINUITY_CHOICES.join(", "))
  return questions
}
export function loadVoiceQuestions(parsed: TomlTable): TomlTable {
  const questions = normalize(structuredClone(parsed.questions as TomlTable))
  if (!same(keysOf(questions, "model"), [...CONTEXT_MODELS].sort()))
    throw new Error("voice model criteria must be exactly the context families")
  if (!effortCriteriaOk(questions))
    throw new Error("voice effort criteria must match the supported reasoning levels in order")
  if (!same(keysOf(questions, "explicit_model"), ["none", ...CONTEXT_MODELS].sort()))
    throw new Error("voice explicit_model criteria must be 'none' plus the families")
  if (
    !keysOf(questions, "explicit_effort").every((k) => k === "none" || REASONING_LEVELS.includes(k as never))
  )
    throw new Error("voice explicit_effort criteria must be 'none' or reasoning levels")
  return questions
}

// ── Conversation formatting ──────────────────────────────────────────────────

export type HistoryRow = {
  role: "user" | "assistant"
  content: string
  at?: number // epoch ms
  model?: string // assistant only: the label of what produced it (release when known)
  fast?: boolean // assistant only
}
export type VisibleMessage = HistoryRow

// Hermes renders datetime.isoformat(timespec="seconds") in UTC: 2026-12-14T16:00:00+00:00
export function isoTimestamp(ms: number | undefined) {
  if (ms === undefined || !Number.isFinite(ms)) return "unknown"
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "+00:00")
}

// Keep the head and tail of long text; routing needs the gist, not every word. Counts code
// points, as Python does.
export function truncate(text: string, limit: number) {
  const chars = Array.from(text)
  if (limit <= 0 || chars.length <= limit) return text
  const marker = "\n…[" + (chars.length - limit) + " characters omitted]…\n"
  const head = Math.floor(limit * 0.75),
    tail = Math.max(limit - head, 0)
  return chars.slice(0, head).join("") + marker + (tail ? chars.slice(-tail).join("") : "")
}

export function messageLine(m: VisibleMessage, limit: number) {
  let stamp = isoTimestamp(m.at)
  if (m.role === "assistant") {
    const speed = m.fast === undefined ? "unknown speed" : m.fast ? "fast" : "normal"
    stamp = stamp + " | " + (m.model || "unknown model") + " | " + speed
  }
  return (
    "[" +
    stamp +
    "] " +
    (m.role === "user" ? ownerName() : assistantName()) +
    ": " +
    truncate(m.content, limit)
  )
}

const SENDER_PREFIX = /^\[[^\]\n]{1,64}\]\s*/
// Reduce a transcript to the recent visible conversation, grouped by turn. Consecutive messages
// from the same side are merged, so a run of progress replies counts as one assistant turn. The window
// holds the last `turns` user turns (and the replies after them), capped at `limit` groups.
// `currentText` is given only when the transcript may already contain the current message.
export function visibleHistory(
  rows: HistoryRow[],
  currentText: string | undefined,
  limit: number,
  turns?: number,
): VisibleMessage[] {
  let groups: VisibleMessage[] = []
  for (const row of rows) {
    if (row.role !== "user" && row.role !== "assistant") continue
    if (typeof row.content !== "string" || !row.content.trim()) continue
    const content = row.content.trim()
    const last = groups.at(-1)
    if (last && last.role === row.role) {
      groups[groups.length - 1] = {
        role: row.role,
        content: last.content + "\n" + content,
        at: row.at ?? last.at,
        model: last.model ?? (row.role === "assistant" ? row.model : undefined),
        fast: last.fast ?? (row.role === "assistant" ? row.fast : undefined),
      }
    } else
      groups.push({
        role: row.role,
        content,
        at: row.at,
        ...(row.role === "assistant" ? { model: row.model, fast: row.fast } : {}),
      })
  }
  const final = groups.at(-1)
  if (currentText !== undefined && final?.role === "user") {
    const lastLine = final.content.split("\n").at(-1)!
    if (lastLine.replace(SENDER_PREFIX, "").trim() === currentText.trim().replace(SENDER_PREFIX, "")) {
      const remaining = final.content.slice(0, final.content.length - lastLine.length).replace(/\n+$/, "")
      if (remaining) groups[groups.length - 1] = { ...final, content: remaining }
      else groups.pop()
    }
  }
  if (!limit) return []
  if (turns) {
    const users = groups.flatMap((g, i) => (g.role === "user" ? [i] : []))
    if (users.length > turns) groups = groups.slice(users[users.length - turns])
  }
  return groups.slice(-limit)
}

// ── Injected context ─────────────────────────────────────────────────────────

export type Attachment = { name: string; content: string }
export type WaveTranscript = { title: string; capturedAt: string; text: string }

export const waveEntry = (t: WaveTranscript, limit: number) =>
  "[Wave transcript — latest recording “" +
  t.title +
  "”, captured " +
  t.capturedAt +
  "]\n" +
  truncate(t.text, limit)

export function attachmentEntries(attachments: Attachment[], limit: number) {
  const entries: string[] = []
  let remaining = limit
  for (const a of attachments) {
    if (remaining <= 0) {
      entries.push("[Attachment " + a.name + " — omitted, attachment budget exhausted]")
      continue
    }
    const body = truncate(a.content, remaining)
    remaining -= Array.from(body).length
    entries.push("[Attachment " + a.name + "]\n" + body)
  }
  return entries
}

export type JevState = Record<string, string | string[]>
// Assemble the Jev `state` object. Order is significant: injected context sits directly after
// the message it belongs to. `waveAfter` indexes `history`, or is -1 for the current message.
export function buildState(input: {
  history: VisibleMessage[]
  currentText: string
  attachments: Attachment[]
  wave?: WaveTranscript
  waveAfter?: number
  config: Pick<RouterConfig, "messageMaxChars" | "currentMessageMaxChars" | "attachmentMaxTotalChars"> & {
    wave: Pick<RouterConfig["wave"], "maxChars">
  }
  now: number
  previousRoute?: string
  directives?: Directives
}): JevState {
  const { config } = input
  const conversation: string[] = []
  input.history.forEach((m, index) => {
    conversation.push(messageLine(m, config.messageMaxChars))
    if (input.wave && input.waveAfter === index)
      conversation.push(waveEntry(input.wave, config.wave.maxChars))
  })
  const state: JevState = {
    current_time: isoTimestamp(input.now),
    conversation: conversation.length ? conversation : ["(none)"],
    current_message: truncate(input.currentText, config.currentMessageMaxChars),
  }
  if (input.attachments.length)
    state.current_message_attachments = attachmentEntries(input.attachments, config.attachmentMaxTotalChars)
  if (input.wave && input.waveAfter === -1)
    state.current_message_wave_transcript = waveEntry(input.wave, config.wave.maxChars)
  if (input.previousRoute) state.previous_turn_route = input.previousRoute
  const d = input.directives
  if (d) {
    // Read from the FULL message before truncation, so a directive in the middle of a long
    // message is never cut out of what Jev sees.
    const lines = [
      ...d.evidence.map((c) => "The owner's own words: " + c),
      ...d.conditional.map(([c]) => "Per-phase plan: " + c),
      ...d.unsupported.map((n) => "The owner named a model the router cannot serve: " + n),
    ]
    if (lines.length) state.current_message_directives = lines
  }
  return state
}

// The previous turn as continuity sees it. `model` is the family (or glm) that was routed,
// `served` the label that actually served it (the resolved release when known).
export type PreviousRoute = {
  model: RouterModel
  served?: string
  effort: RouterEffort
  fast: boolean
  status: "pending" | "completed" | "failed" | "interrupted" | "unknown"
  objective?: string
  adjustments: string[]
  decidedAt: number // epoch ms
}

// One line describing the previous turn's route for Jev; served model, not routed, when known.
export function previousRouteLine(p: PreviousRoute | undefined) {
  if (!p) return undefined
  const model = p.served || p.model || "unknown model"
  const note =
    p.served && p.model && !p.served.endsWith(p.model)
      ? " (routed to " + p.model + "; " + p.served + " actually served it)"
      : ""
  const objective = truncate(p.objective ?? "", 300)
  const why = p.adjustments.length ? p.adjustments.join(", ") : "context"
  return (
    model +
    note +
    " | effort " +
    (p.effort || "unknown") +
    " | " +
    (p.fast ? "fast" : "normal") +
    " | outcome: " +
    (p.status || "unknown") +
    " | chosen because: " +
    why +
    " | task: " +
    (objective || "(unknown)")
  )
}

// Vendor-style tokens a generic redactor does not recognise, e.g. "wave_api_…".
const EXTRA_SECRET = /\b[A-Za-z][A-Za-z0-9]*_(?:api|key|token|secret|live|test)_[A-Za-z0-9_-]{16,}/g
// Mask secrets in every string of the state before it leaves the host.
export function redactState<T>(state: T): T {
  if (typeof state === "string") return redact(state).replace(EXTRA_SECRET, "[REDACTED]") as T
  if (Array.isArray(state)) return state.map((x) => redactState(x)) as T
  if (state && typeof state === "object")
    return Object.fromEntries(Object.entries(state).map(([k, v]) => [k, redactState(v)])) as T
  return state
}

// Smaller fallback state used when Jev rejects the full one (e.g. context overflow).
export function compactState(state: JevState): JevState {
  const compact: JevState = {
    current_time: state.current_time,
    conversation: (state.conversation as string[]).map((l) => truncate(l, 500)),
    current_message: truncate(state.current_message as string, 3000),
  }
  for (const k of ["previous_turn_route", "current_message_directives"]) if (k in state) compact[k] = state[k]
  for (const k of ["current_message_attachments", "current_message_wave_transcript"])
    if (k in state) {
      const v = state[k]
      compact[k] = Array.isArray(v) ? v.map((x) => truncate(x, 2000)) : truncate(v, 4000)
    }
  return compact
}

// ── Answer interpretation ────────────────────────────────────────────────────

export type Answers = Record<string, unknown>
export type Interpretation = {
  decision: Decision
  adjustments: string[]
  signals: Record<string, unknown>
  // The route had GLM not been chosen; used when GLM turns out to be unavailable.
  withoutGlm?: Decision
  // True when GLM was chosen because the owner is pushing back on a refusal.
  refusalEscape: boolean
}
function unit(value: unknown, name: string) {
  const n = Number(value)
  if (typeof value === "boolean" || value === null || !Number.isFinite(n) || n < 0 || n > 1)
    throw new RangeError(
      name + ": probability " + JSON.stringify(value) + " is not a finite number in [0, 1]",
    )
  return n
}
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
// A validated distribution: finite, each in [0, 1], summing to at most 1 (Jev may omit options).
export function probabilities(answer: unknown, name = "answer") {
  const raw = obj(answer).probabilities ?? {}
  if (typeof raw !== "object" || Array.isArray(raw))
    throw new RangeError(name + ": probabilities must be an object")
  const probs: Record<string, number> = {}
  for (const [k, v] of Object.entries(raw as object)) probs[k] = unit(v, name)
  const total = Object.values(probs).reduce((a, b) => a + b, 0)
  if (total > 1.02)
    throw new RangeError(name + ": probabilities sum to " + total.toFixed(3) + ", more than 1")
  return probs
}
function noul(answers: Answers, name: string, required = false) {
  const answer = answers[name]
  if (answer === undefined || answer === null) {
    if (required) throw new RangeError(name + ": missing answer")
    return 0
  }
  return unit(typeof answer === "object" ? (obj(answer).noul ?? 0) : answer, name)
}
const round = (n: number, digits = 3) => Math.round(n * 10 ** digits) / 10 ** digits
const roundAll = (p: Record<string, number>, digits = 3) =>
  Object.fromEntries(Object.entries(p).map(([k, v]) => [k, round(v, digits)]))

// Lowest level whose cumulative probability (walking up from the lowest) reaches `confidence`.
export function effortFor(probs: Record<string, number>, confidence: number): [RouterEffort, number] {
  let index = REASONING_LEVELS.length - 1,
    cumulative = 0
  for (let i = 0; i < REASONING_LEVELS.length; i++) {
    cumulative += probs[String(i)] ?? 0
    if (cumulative >= confidence - 1e-9) {
      index = i
      break
    }
  }
  return [REASONING_LEVELS[index], probs[String(index)] ?? 0]
}

// Turn Jev's typed answers into a Decision, applying the confidence rules. Probabilities are
// always read by name. With `directives` the explicit model, effort and speed come from the owner's
// words instead of Jev's explicit_* answers, which are then recorded as signals only.
export function interpretAnswers(
  answers: Answers,
  t: Thresholds,
  glmMinEffort: RouterEffort = "medium",
  directives?: Directives,
): Interpretation {
  const adjustments: string[] = []
  const modelAnswer = obj(answers.model)
  if (!answers.model) throw new RangeError("model: missing answer")
  const modelProbs = probabilities(modelAnswer, "model")
  let model = String(modelAnswer.choice) as RouterModel
  if (!isContext(model)) throw new RangeError("Jev chose unknown model " + JSON.stringify(model))
  if (model === "astra" && (modelProbs[model] ?? 0) < t.astra_min_probability) {
    model = "sol"
    adjustments.push("astra_below_threshold")
  }
  if (model === "luna" && (modelProbs[model] ?? 0) < t.luna_min_probability) {
    model = "sol"
    adjustments.push("luna_below_threshold")
  }

  // GLM: pushback on a refusal, or a follow-up to a task GLM already took over.
  let contextModel: RouterModel = model
  const refusal = noul(answers, "refusal_pushback"),
    continuation = noul(answers, "glm_continuation"),
    likely = noul(answers, "refusal_likely")
  let refusalEscape = refusal >= t.refusal_pushback_min_probability
  if (refusalEscape) {
    model = GLM
    adjustments.push("refusal_pushback")
  } else if (continuation >= t.glm_continuation_min_probability) {
    model = GLM
    adjustments.push("glm_continuation")
  } else if (likely >= t.refusal_likely_min_probability) {
    model = GLM
    adjustments.push("refusal_likely")
  }

  const requested = obj(answers.explicit_model)
  let requestedModel = String(requested.choice ?? "none")
  let requestedProbability = probabilities(requested, "explicit_model")[requestedModel] ?? 0
  const jevRequestedModel = requestedModel
  if (directives) {
    requestedModel = directives.model ?? "none"
    requestedProbability = directives.model ? 1 : 0
    if (jevRequestedModel !== requestedModel && jevRequestedModel !== "none")
      adjustments.push("jev_explicit_model_not_in_owner_words")
  }
  if (
    (isContext(requestedModel) || requestedModel === GLM) &&
    requestedProbability >= t.explicit_model_min_probability
  ) {
    if (requestedModel !== GLM) {
      contextModel = requestedModel as RouterModel
      refusalEscape = false
    }
    if (requestedModel !== model) {
      model = requestedModel as RouterModel
      adjustments.push("explicit_model_request")
    }
  }

  // Lowest effort Jev is at least `effort_confidence` sure is enough.
  if (!answers.effort) throw new RangeError("effort: missing answer")
  const effortProbs = probabilities(answers.effort, "effort")
  const unknown = Object.keys(effortProbs).filter((k) => !/^[0-4]$/.test(k))
  if (unknown.length) throw new RangeError("effort: unknown levels " + unknown.join(", "))
  let [effort, best] = effortFor(effortProbs, t.effort_confidence)
  if (effort === "max" && best < t.max_effort_min_probability) {
    effort = "xhigh"
    adjustments.push("max_below_threshold")
  }
  let contextEffort = effort
  if (model === GLM) {
    // GLM leans higher: a stricter bar for "enough", plus a floor.
    ;[effort, best] = effortFor(effortProbs, t.glm_effort_confidence)
    if (effort === "max" && best < t.max_effort_min_probability) effort = "xhigh"
    const floor = REASONING_LEVELS.indexOf(glmMinEffort)
    if (REASONING_LEVELS.indexOf(effort) < floor) effort = REASONING_LEVELS[floor]
  }
  if (directives?.reasoningEffort !== undefined) {
    if (directives.reasoningEffort !== effort) adjustments.push("explicit_effort_request")
    effort = contextEffort = directives.reasoningEffort
  }

  // Speed: an explicit request for slow beats everything; an explicit request for fast beats
  // context; otherwise context decides, except that Astra is never fast unless the owner asked.
  const fastProbability = noul(answers, "fast", true)
  let explicitFast = noul(answers, "explicit_fast", true),
    explicitSlow = noul(answers, "explicit_slow", true)
  if (directives) {
    explicitFast = directives.fastMode === true ? 1 : 0
    explicitSlow = directives.fastMode === false ? 1 : 0
  }
  let fast: boolean
  if (explicitSlow >= t.explicit_slow_min_probability) {
    fast = false
    if (fastProbability >= t.fast_min_probability) adjustments.push("explicit_slow_request")
  } else if (explicitFast >= t.explicit_fast_min_probability) {
    fast = true
    if (fastProbability < t.fast_min_probability || model === "astra")
      adjustments.push("explicit_fast_request")
  } else {
    fast = fastProbability >= t.fast_min_probability
    if (contextModel === "astra" && fast) {
      fast = false
      if (model === "astra") adjustments.push("astra_fast_not_requested")
    }
  }
  const contextFast = fast
  if (model === GLM && fast) {
    // Fast Mode is an OpenAI priority tier; GLM has no equivalent.
    fast = false
    adjustments.push("glm_no_fast_mode")
  }
  const signals = {
    model_probabilities: roundAll(modelProbs),
    effort_probabilities: Object.fromEntries(
      Object.entries(roundAll(effortProbs, 4)).sort(([a], [b]) => a.localeCompare(b)),
    ),
    model_confidence: modelAnswer.confidence ?? null,
    effort_score: obj(answers.effort).score ?? null,
    effort_probability: round(best),
    fast_probability: round(fastProbability),
    explicit_fast_probability: round(explicitFast),
    explicit_slow_probability: round(explicitSlow),
    explicit_model: requestedModel,
    explicit_model_probability: round(requestedProbability),
    jev_explicit_model: jevRequestedModel,
    jev_explicit_fast_probability: round(noul(answers, "explicit_fast")),
    jev_explicit_slow_probability: round(noul(answers, "explicit_slow")),
    refusal_pushback_probability: round(refusal),
    glm_continuation_probability: round(continuation),
    refusal_likely_probability: round(likely),
  }
  return {
    decision: { model, effort, fast },
    adjustments,
    signals,
    ...(model === GLM
      ? { withoutGlm: { model: contextModel, effort: contextEffort, fast: contextFast } }
      : {}),
    refusalEscape: refusalEscape && model === GLM,
  }
}

// ── Continuity ───────────────────────────────────────────────────────────────

export type Continuity = {
  decision: Decision
  // kept_previous | harder | easier | different_task | explicit | no_previous | stale_previous
  // | glm_route | previous_not_context_model
  reason: string
  previousModel?: string
  probabilities: Record<string, number>
}
// `same_task` unless Jev is at least `route_change_min_probability` sure something changed.
export function continuityChoice(answers: Answers, t: Thresholds): [string, Record<string, number>] {
  const answer = answers.continuity
  if (!answer) return ["same_task", {}]
  const probs = probabilities(answer, "continuity")
  const unknown = Object.keys(probs).filter((k) => !CONTINUITY_CHOICES.includes(k as never))
  if (unknown.length) throw new RangeError("continuity: unknown choices " + unknown.join(", "))
  let choice = String(obj(answer).choice || "same_task")
  if (!CONTINUITY_CHOICES.includes(choice as never))
    throw new RangeError("continuity: unknown choice " + JSON.stringify(choice))
  if (choice !== "same_task" && (probs[choice] ?? 0) < t.route_change_min_probability) choice = "same_task"
  return [choice, probs]
}

// Use the previous turn's model as the baseline for this one. The model changes only for a
// stated reason: the owner named one, or Jev is confident the follow-up is harder, easier or a
// different task. Effort may rise on any follow-up; speed follows the previous turn unless the owner
// set it. GLM routing is left as interpretAnswers decided, and a GLM turn is never a baseline.
export function applyContinuity(
  decision: Decision,
  previous: PreviousRoute | undefined,
  answers: Answers,
  t: Thresholds,
  directives: Directives | undefined,
  now: number,
  maxAgeSeconds: number,
): Continuity {
  if (decision.model === GLM) return { decision, reason: "glm_route", probabilities: {} }
  if (!previous) return { decision, reason: "no_previous", probabilities: {} }
  const previousModel = previous.model
  if (!isContext(previousModel))
    return { decision, reason: "previous_not_context_model", previousModel, probabilities: {} }
  if (now - previous.decidedAt > maxAgeSeconds * 1000)
    return { decision, reason: "stale_previous", previousModel, probabilities: {} }
  if (directives?.model !== undefined)
    return { decision, reason: "explicit", previousModel, probabilities: {} }
  const [choice, probs] = continuityChoice(answers, t)
  const rounded = roundAll(probs)
  if (choice === "easier" || choice === "different_task")
    return { decision, reason: choice, previousModel, probabilities: rounded }
  const previousEffort = REASONING_LEVELS.includes(previous.effort) ? previous.effort : decision.effort
  let effort = decision.effort
  if (
    directives?.reasoningEffort === undefined &&
    REASONING_LEVELS.indexOf(previousEffort) > REASONING_LEVELS.indexOf(effort)
  )
    effort = previousEffort
  const explicitSpeed = directives?.fastMode !== undefined
  if (choice === "harder") {
    const model =
      MODEL_RANK[previousModel] >= MODEL_RANK[decision.model as ContextModel] ? previousModel : decision.model
    let fast = decision.fast
    if (model === "astra" && !explicitSpeed) fast = false // Astra is never fast unless the owner asked
    return { decision: { model, effort, fast }, reason: "harder", previousModel, probabilities: rounded }
  }
  const fast = explicitSpeed ? decision.fast : previous.fast
  return {
    decision: { model: previousModel, effort, fast },
    reason: "kept_previous",
    previousModel,
    probabilities: rounded,
  }
}

// ── Voice (Discord voice chat handoffs; speakers are pinned and never reach Jev) ──

export function interpretVoiceAnswers(answers: Answers, t: VoiceThresholds): Interpretation {
  const adjustments: string[] = []
  const modelAnswer = obj(answers.model)
  const modelProbs = probabilities(modelAnswer)
  let model = String(modelAnswer.choice) as RouterModel
  if (!isContext(model)) throw new RangeError("Jev chose unknown model " + JSON.stringify(model))
  if (model === "astra") {
    model = "sol"
    adjustments.push("astra_needs_explicit_request")
  }
  if (model !== "luna" && (modelProbs.luna ?? 0) >= t.luna_bias_probability) {
    model = "luna"
    adjustments.push("voice_luna_bias")
  }
  const requested = obj(answers.explicit_model)
  const requestedModel = String(requested.choice ?? "none")
  const requestedProbability = probabilities(requested)[requestedModel] ?? 0
  if (
    isContext(requestedModel) &&
    requestedProbability >= t.explicit_model_min_probability &&
    requestedModel !== model
  ) {
    model = requestedModel
    adjustments.push("explicit_model_request")
  }
  const effortProbs = probabilities(answers.effort)
  let index = REASONING_LEVELS.length - 1,
    cumulative = 0
  for (let i = 0; i < REASONING_LEVELS.length; i++) {
    cumulative += effortProbs[String(i)] ?? 0
    if (cumulative >= t.effort_confidence - 1e-9) {
      index = i
      break
    }
  }
  const cap = REASONING_LEVELS.indexOf(t.effort_cap)
  if (index > cap) {
    index = cap
    adjustments.push("voice_effort_cap")
  }
  const asked = obj(answers.explicit_effort)
  const askedLevel = String(asked.choice ?? "none")
  const askedProbability = probabilities(asked)[askedLevel] ?? 0
  if (
    REASONING_LEVELS.includes(askedLevel as RouterEffort) &&
    askedProbability >= t.explicit_effort_min_probability &&
    REASONING_LEVELS.indexOf(askedLevel as RouterEffort) > index
  ) {
    index = REASONING_LEVELS.indexOf(askedLevel as RouterEffort)
    adjustments.push("explicit_effort_request")
  }
  return {
    decision: { model, effort: REASONING_LEVELS[index], fast: true },
    adjustments,
    signals: {
      model_probabilities: roundAll(modelProbs),
      effort_probabilities: roundAll(effortProbs),
      explicit_model: requestedModel,
      explicit_model_probability: round(requestedProbability),
      explicit_effort: askedLevel,
      explicit_effort_probability: round(askedProbability),
    },
    refusalEscape: false,
  }
}

// Selector failed: keep the owner's explicit fields, else the previous route, else the configured fallback.
export function fallbackDecision(
  config: Pick<RouterConfig, "fallback" | "continuityMaxAgeSeconds">,
  directives: Directives,
  previous: PreviousRoute | undefined,
  now: number,
): Decision {
  let base = config.fallback
  if (
    previous &&
    isContext(previous.model) &&
    now - previous.decidedAt <= config.continuityMaxAgeSeconds * 1000
  )
    base = { model: previous.model, effort: previous.effort || base.effort, fast: previous.fast }
  const model = directives.model && directives.model !== GLM ? directives.model : base.model
  const effort = directives.reasoningEffort ?? base.effort
  let fast = directives.fastMode ?? base.fast
  if (model === "astra" && directives.fastMode === undefined) fast = false
  return { model, effort, fast }
}
