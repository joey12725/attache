// The live Jev model router: Hermes model router plugin 0.7.1 (runtime_adapter.py and sources.py)
// ported to Attaché. One routing decision per owner turn on a routed surface. Jev (TypeSafe's
// decision model on OpenRouter's decisions API) answers the owner's typed-question policy; the
// rules in policy.ts turn its answers into a family, an effort and Fast Mode. The concrete GPT
// release is resolved afterwards from the live Codex catalog, never here.
//
// Secrets are read through Attaché's SecretSource at execution time and never logged. Only the
// owner's own turns are routed through Jev (Hermes routes only authorized senders).
import { readBytes, type Fetcher, type SecretSource } from "../../adapters/http.ts"
import { Fault } from "../../core/util.ts"
import {
  ROUTER_MODELS,
  directiveFields,
  directiveSummary,
  ownWords,
  parseDirectives,
  type Directives,
  type RouterEffort,
  type RouterModel,
} from "./directives.ts"
import {
  GLM,
  applyContinuity,
  buildState,
  compactState,
  fallbackDecision,
  interpretAnswers,
  interpretVoiceAnswers,
  loadRouter,
  previousRouteLine,
  redactState,
  truncate,
  visibleHistory,
  type Answers,
  type Attachment,
  type Decision,
  type HistoryRow,
  type Interpretation,
  type JevState,
  type Policy,
  type PreviousRoute,
  type RouterConfig,
  type WaveTranscript,
} from "./policy.ts"
import type { TomlTable } from "./toml.ts"

export {
  ROUTER_MODELS,
  type RouterModel,
  type RouterEffort,
  type Decision,
  type PreviousRoute,
  type HistoryRow,
}

// A compact retry is only worth starting with at least this much budget left.
const COMPACT_RETRY_MIN_MS = 3000
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024
export const UNSUPPORTED_MODEL_NOTE =
  "[Model router note, not written by the owner] The owner asked for {names}, which the router cannot serve, so this turn runs on {model} instead. Tell them briefly if it matters."

export class JevError extends Error {
  status?: number
  constructor(message: string, status?: number) {
    super(message)
    this.status = status
  }
}
export class DeadlineExceeded extends Error {}

// One time budget shared by every step of a routing decision.
class Deadline {
  end: number
  signal: AbortSignal
  constructor(seconds: number, outer?: AbortSignal) {
    this.end = performance.now() + seconds * 1000
    const timer = AbortSignal.timeout(Math.max(1, Math.ceil(seconds * 1000)))
    this.signal = outer ? AbortSignal.any([outer, timer]) : timer
  }
  remaining() {
    return this.end - performance.now()
  }
  // A step's own timeout limited to what is left; throws when nothing useful is left.
  cap(timeoutSeconds: number, step: string) {
    const left = this.remaining()
    if (left <= 250 || this.signal.aborted)
      throw new DeadlineExceeded("routing deadline reached before " + step)
    return AbortSignal.any([
      this.signal,
      AbortSignal.timeout(Math.max(1, Math.floor(Math.min(timeoutSeconds * 1000, left)))),
    ])
  }
}

export type RouterTurn = {
  // "text" for Discord, T3 and other typed handoffs; "voice" for Discord voice chat handoffs;
  // "speaker" for Home Assistant speakers, which are pinned and never reach Jev.
  mode: "text" | "voice" | "speaker"
  // The message as the assistant receives it.
  text: string
  // The owner's own words for this turn, when they differ from `text` (directives come only from these).
  words?: string
  history: HistoryRow[]
  attachments?: Attachment[]
  previous?: PreviousRoute
  now: number
  signal?: AbortSignal
}
export type RouteRecord = Record<string, unknown>
export type RouterResult = {
  decision: Decision
  // The route had GLM not been chosen, when GLM was chosen.
  withoutGlm?: Decision
  adjustments: string[]
  changeReason?: string
  explicit: string[]
  directives: Directives
  fallback?: { stage: string; error: string }
  note?: string
  // A short, word-free explanation for /model last.
  reason: string
  // The owner's words for this turn, redacted and shortened, kept only for the next turn's continuity.
  objective: string
  record: RouteRecord
}
export type RouterDeps = {
  secret: SecretSource
  fetch?: Fetcher
}

// Interface used by the agent, so tests can substitute a scripted router.
export interface TurnRouter {
  decide(turn: RouterTurn): Promise<RouterResult>
}

export function safeError(err: unknown) {
  if (err instanceof JevError) return err.status ? "JevError: HTTP " + err.status : "JevError"
  const e = err as Error
  return redactState((e?.name ?? "Error") + ": " + String(e?.message ?? err).slice(0, 200))
}
export function fallbackStage(err: unknown) {
  if (err instanceof DeadlineExceeded) return "deadline"
  if (err instanceof JevError) return err.status ? "jev_http_" + err.status : "jev"
  if (err instanceof RangeError || err instanceof TypeError || err instanceof SyntaxError)
    return "invalid_jev_answer"
  if ((err as Error)?.name === "TimeoutError" || (err as Error)?.name === "AbortError") return "deadline"
  return "exception"
}

export class JevRouter implements TurnRouter {
  config: RouterConfig
  questions: TomlTable
  voiceQuestions: TomlTable
  private secret: SecretSource
  private fetcher: Fetcher
  private glmStatus = new Map<string, { at: number; ok: boolean; reason: string }>()
  private waveCache?: { at: number; transcript: WaveTranscript }

  constructor(policy: Policy, deps: RouterDeps) {
    this.config = policy.config
    this.questions = policy.questions
    this.voiceQuestions = policy.voiceQuestions
    this.secret = deps.secret
    this.fetcher = deps.fetch ?? fetch
  }
  static load(file: string, deps: RouterDeps) {
    return new JevRouter(loadRouter(file), deps)
  }

  // The exact request body Hermes sends: {"model", "state", "questions"}.
  body(state: JevState, voice = false) {
    return { model: this.config.jevModel, state, questions: voice ? this.voiceQuestions : this.questions }
  }

  private async post(url: string, token: string, body: unknown, signal: AbortSignal) {
    let response: Response
    // Nothing a server does (trickled headers, a stalled body) can hold the router past its budget.
    const aborted = new Promise<never>((_resolve, reject) => {
      const stop = () =>
        reject(new DeadlineExceeded("routing deadline reached during " + new URL(url).pathname))
      if (signal.aborted) stop()
      else signal.addEventListener("abort", stop, { once: true })
    })
    aborted.catch(() => {})
    try {
      response = await Promise.race([
        aborted,
        this.fetcher(new URL(url), {
          method: "POST",
          signal,
          redirect: "error",
          headers: {
            authorization: "Bearer " + token,
            accept: "application/json",
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        }),
      ])
    } catch (err) {
      if (signal.aborted)
        throw new DeadlineExceeded("routing deadline reached during " + new URL(url).pathname)
      throw err
    }
    // The body can echo what was sent; it is never kept (callers log only the status).
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new JevError("HTTP " + response.status + " from " + new URL(url).origin, response.status)
    }
    try {
      return JSON.parse(
        (await Promise.race([aborted, readBytes(response, MAX_RESPONSE_BYTES)])).toString("utf8"),
      ) as unknown
    } catch (err) {
      if (signal.aborted) throw new DeadlineExceeded("routing deadline reached during the response body")
      throw err instanceof Fault ? new RangeError("Jev response too large or truncated") : err
    }
  }

  async askJev(state: JevState, questions: TomlTable, deadline: Deadline) {
    const body = { model: this.config.jevModel, state, questions }
    const attempt = async () => {
      const token = await this.secret(this.config.apiKeyRef, deadline.cap(10, "secret"))
      return this.post(this.config.endpoint, token, body, deadline.cap(this.config.timeoutSeconds, "Jev"))
    }
    try {
      return await attempt()
    } catch (err) {
      // A rotated key is picked up without a restart: the resolver reads at execution time.
      if (!(err instanceof JevError) || err.status !== 401) throw err
    }
    return attempt()
  }

  // (available, reason) for the GLM route, cached for check_seconds. One tiny completion proves
  // the key, the endpoint and the balance. A deadline overrun says nothing about GLM and is not cached.
  async glmAvailable(deadline?: Deadline): Promise<[boolean, string]> {
    const g = this.config.glm
    const id = [g.baseUrl.replace(/\/+$/, ""), g.apiKeyRef, g.model].join("\0")
    const cached = this.glmStatus.get(id)
    const now = performance.now()
    if (cached && now - cached.at < g.checkSeconds * 1000) return [cached.ok, cached.reason]
    let result: [boolean, string]
    const budget = deadline ?? new Deadline(g.checkTimeoutSeconds + 1)
    try {
      const token = await this.secret(g.apiKeyRef, budget.cap(10, "GLM secret"))
      await this.post(
        g.baseUrl.replace(/\/+$/, "") + "/chat/completions",
        token,
        { model: g.model, messages: [{ role: "user", content: "Reply: ok" }], max_tokens: 64 },
        budget.cap(g.checkTimeoutSeconds, "GLM probe"),
      )
      result = [true, "ok"]
    } catch (err) {
      if (err instanceof DeadlineExceeded) return [false, "DeadlineExceeded"]
      result = [false, err instanceof JevError ? "HTTP " + err.status : (err as Error)?.name || "Error"]
    }
    this.glmStatus.set(id, { at: performance.now(), ok: result[0], reason: result[1] })
    return result
  }

  // The newest Wave session that actually contains speech (cached briefly).
  async latestWave(deadline: Deadline): Promise<WaveTranscript | undefined> {
    const w = this.config.wave
    if (this.waveCache && performance.now() - this.waveCache.at < w.cacheSeconds * 1000)
      return this.waveCache.transcript
    const token = await this.secret(w.apiKeyRef, deadline.cap(10, "Wave secret"))
    const base = w.baseUrl.replace(/\/+$/, "")
    const budget = deadline.cap(w.timeoutSeconds, "Wave")
    const get = async (path: string) => {
      const r = await this.fetcher(new URL(base + path), {
        signal: budget,
        redirect: "error",
        headers: { authorization: "Bearer " + token, accept: "application/json" },
      })
      if (!r.ok) {
        await r.body?.cancel().catch(() => {})
        throw new JevError("Wave HTTP " + r.status, r.status)
      }
      return JSON.parse((await readBytes(r, MAX_RESPONSE_BYTES)).toString("utf8")) as Record<string, unknown>
    }
    const listing = await get("/sessions?limit=" + w.sessionsToScan)
    for (const session of (listing.sessions as Record<string, unknown>[] | undefined) ?? []) {
      if (
        String(session.title ?? "")
          .trim()
          .toLowerCase() === "no speech detected"
      )
        continue
      const transcript = await get("/sessions/" + encodeURIComponent(String(session.id)) + "/transcript")
      const text = String(transcript?.transcript ?? "").trim()
      if (Array.from(text).length < w.minTranscriptChars) continue
      const found = {
        title: String(session.title || "Untitled"),
        capturedAt: String(session.timestamp || "unknown"),
        text,
      }
      this.waveCache = { at: performance.now(), transcript: found }
      return found
    }
    return undefined
  }

  // Build the redacted Jev state for a turn (also used by tools and tests).
  async state(turn: RouterTurn, directives: Directives, record: RouteRecord, deadline?: Deadline) {
    const c = this.config
    const history = visibleHistory(turn.history, undefined, c.contextMessages, c.contextTurns)
    let wave: WaveTranscript | undefined, waveAfter: number | undefined
    if (c.wave.enabled && deadline) {
      if (c.wave.trigger.test(turn.text)) waveAfter = -1
      else
        for (let i = history.length - 1; i >= 0; i--)
          if (c.wave.trigger.test(history[i].content)) {
            waveAfter = i
            break
          }
      if (waveAfter !== undefined)
        try {
          wave = await this.latestWave(deadline)
        } catch (err) {
          record.wave_error = safeError(err)
        }
    }
    const attachments = turn.attachments ?? []
    record.history_messages = history.length
    record.attachments = attachments.length
    record.wave_injected = !!wave
    return redactState(
      buildState({
        history,
        currentText: turn.text,
        attachments,
        wave,
        waveAfter,
        config: c,
        now: turn.now,
        previousRoute: previousRouteLine(turn.previous),
        directives,
      }),
    )
  }

  async decide(turn: RouterTurn): Promise<RouterResult> {
    const c = this.config,
      started = performance.now()
    const words = turn.words ?? turn.text
    const directives = parseDirectives(words, c.glm.model)
    const record: RouteRecord = {
      router: c.jevModel,
      policy: c.policyHash,
      mode: turn.mode,
      requested: directiveSummary(directives),
      previous: turn.previous
        ? {
            model: turn.previous.model,
            served: turn.previous.served ?? null,
            effort: turn.previous.effort,
            fast: turn.previous.fast,
            status: turn.previous.status,
          }
        : null,
    }
    const objective = redactState(truncate(ownWords(words).trim(), 300))
    let decision: Decision,
      withoutGlm: Decision | undefined,
      interpretation: Interpretation | undefined,
      changeReason: string | undefined,
      fallback: RouterResult["fallback"],
      voice = turn.mode !== "text"
    if (turn.mode === "speaker") {
      record.router = "pinned-speaker"
      decision = c.voice.speaker
    } else {
      const deadline = new Deadline(c.deadlineSeconds, turn.signal)
      try {
        const state = await this.state(turn, directives, record, deadline)
        const questions = voice ? this.voiceQuestions : this.questions
        const jevStarted = performance.now()
        let response: unknown
        try {
          response = await this.askJev(state, questions, deadline)
        } catch (err) {
          if (
            !(err instanceof JevError) ||
            ![400, 413].includes(err.status!) ||
            deadline.remaining() < COMPACT_RETRY_MIN_MS
          )
            throw err
          record.compact_retry = true
          response = await this.askJev(compactState(state), questions, deadline)
        }
        record.jev_ms = Math.round((performance.now() - jevStarted) * 10) / 10
        const r = (response ?? {}) as Record<string, unknown>
        const answers = r.answers as Answers
        if (!answers || typeof answers !== "object" || Array.isArray(answers))
          throw new RangeError("Jev response has no answers object")
        interpretation = voice
          ? interpretVoiceAnswers(answers, c.voice.thresholds)
          : interpretAnswers(answers, c.thresholds, c.glm.minEffort, directives)
        decision = interpretation.decision
        withoutGlm = interpretation.withoutGlm
        record.selected = { ...decision }
        if (decision.model === GLM) {
          const [ok, reason] = c.glm.enabled ? await this.glmAvailable(deadline) : [false, "disabled"]
          if (!ok) {
            decision = interpretation.withoutGlm!
            withoutGlm = undefined
            interpretation.adjustments.push(c.glm.enabled ? "glm_unavailable" : "glm_disabled")
            interpretation.refusalEscape = false
            record.glm_error = redactState(String(reason).slice(0, 200))
            record.substitution = {
              requested: GLM,
              served: decision.model,
              reason: c.glm.enabled ? "glm_unavailable" : "glm_disabled",
            }
          }
        }
        if (!voice) {
          const continuity = applyContinuity(
            decision,
            turn.previous,
            answers,
            c.thresholds,
            directives,
            turn.now,
            c.continuityMaxAgeSeconds,
          )
          decision = continuity.decision
          changeReason = continuity.reason
          record.continuity_probabilities = continuity.probabilities
        }
        const usage = (r.usage ?? {}) as Record<string, unknown>
        Object.assign(record, {
          jev_id: r.id ?? null,
          jev_model: r.model ?? null,
          jev_cost: usage.cost ?? null,
          jev_input_tokens: usage.input_tokens ?? null,
          signals: interpretation.signals,
          adjustments: interpretation.adjustments,
        })
      } catch (err) {
        decision = voice ? c.voice.fallback : fallbackDecision(c, directives, turn.previous, turn.now)
        withoutGlm = undefined
        fallback = { stage: fallbackStage(err), error: safeError(err) }
        Object.assign(record, { fallback: true, fallback_stage: fallback.stage, error: fallback.error })
      }
    }
    let note: string | undefined
    if (directives.unsupported.length)
      note = UNSUPPORTED_MODEL_NOTE.replace("{names}", directives.unsupported.join(", ")).replace(
        "{model}",
        decision.model,
      )
    // Only fields this turn really serves as the owner asked count as explicit. Voice turns are decided
    // by the voice policy, and a substituted model is not what they asked for.
    const served: Directives =
      voice || turn.mode === "speaker"
        ? { conditional: [], unsupported: [], evidence: [], ignored: [] }
        : directives.model !== undefined && directives.model !== decision.model
          ? { ...directives, model: undefined }
          : directives
    const explicit = [...directiveFields(served)].sort()
    if (turn.previous && changeReason === undefined) changeReason = fallback ? "fallback" : "fresh"
    const adjustments = interpretation?.adjustments ?? []
    Object.assign(record, {
      model: decision.model,
      reasoning_effort: decision.effort,
      fast_mode: decision.fast,
      explicit,
      change_reason: changeReason ?? null,
      fallback: !!fallback,
      latency_ms: Math.round((performance.now() - started) * 10) / 10,
    })
    return {
      decision,
      ...(withoutGlm ? { withoutGlm } : {}),
      adjustments,
      changeReason,
      explicit,
      directives,
      fallback,
      note,
      reason: describe(decision, record, adjustments, changeReason, fallback, interpretation),
      objective,
      record,
    }
  }
}

// e.g. "Jev 0.62 sol · effort high · normal · continuity kept_previous · luna_below_threshold"
function describe(
  decision: Decision,
  record: RouteRecord,
  adjustments: string[],
  changeReason: string | undefined,
  fallback: RouterResult["fallback"],
  interpretation?: Interpretation,
) {
  if (record.router === "pinned-speaker") return "speaker route (pinned)"
  if (fallback) return "router fallback (" + fallback.stage + ")"
  const probs = (interpretation?.signals.model_probabilities ?? {}) as Record<string, number>
  const p = probs[decision.model]
  const parts = [
    "Jev" + (p !== undefined ? " " + p.toFixed(2) : "") + " " + decision.model,
    "effort " + decision.effort,
    decision.fast ? "fast" : "normal",
  ]
  if (changeReason && changeReason !== "no_previous") parts.push("continuity " + changeReason)
  if (adjustments.length) parts.push(adjustments.join(", "))
  return parts.join(" · ")
}
