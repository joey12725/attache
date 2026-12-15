import type { Board, Run } from "../core/types.ts"
import { bounded, key, sensitive, safeURL } from "../core/util.ts"
import { consult, type Consultation } from "./workers.ts"

type Bindings = {
  branch: string
  taste: string
  board: Pick<Board, "lookup">
  channels: (signal: AbortSignal) => Promise<string[]>
  memoryChannels: readonly string[]
  // What the installation calls its memory service, as the worker may name it. Default "memory".
  memoryName?: string
}
const credentials =
  /\b(?:secrets?|passwords?|passphrase|api[ _-]?keys?|credentials?|auth(?:orization)? tokens?|bearer|access tokens?|access keys?|private keys?|sign[- ]?in|login|session cookie)\b/i
const write =
  /\b(?:release|merge|write|push|pay|book|purchase|upload|publish|spend|post|email|message|contact|deploy|delete|send|install|change|grant)\b/i
const implementation = /\b(?:which|what|pick|choose|recommend|preference)\b/i
const never =
  "Use only the approved adapters and supplied inputs. Keep authentication inside the adapter. No new access is granted."
type Ask = (question: string, run: Run, signal: AbortSignal) => Promise<Consultation>

// The worker supplies no query, account, resource identifier or URL. Each
// result comes from a trusted binding to the current task, or it is withheld.
export function advisor(ports: Bindings): Ask {
  return async (question, run, signal) => {
    const secret = credentials.test(question)
    const stop = (text: string): Consultation => ({ kind: "answer", text: text + " " + never })
    if (sensitive(question) || /\[(?:(?:authorization|credential|private key) )?removed\]/i.test(question))
      return stop(
        "The question contained protected information. Request the concrete read you need without private values.",
      )
    if (secret && write.test(question))
      return stop("No new operation was approved. Return the prepared work and identify any blocked step.")
    const narrow =
      run.intent === "worker" && run.origin.audience === "owner" && !!run.worker && run.state === "running"
    const issue = /\b(?:plane|issue tracker|current (?:issue|ticket|work item))\b/i.test(question)
    const memoryName = (ports.memoryName ?? "memory").trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const memory = new RegExp("\\b(?:memory[ -]?(?:service|system|store)|" + memoryName + ")\\b", "i").test(
      question,
    )
    if (
      narrow &&
      !write.test(question) &&
      issue &&
      !memory &&
      (secret ||
        /\b(?:read|verify|link|url|look up|lookup|ticket id|issue id|issue number|current (?:issue|ticket|work item))\b/i.test(
          question,
        ))
    ) {
      const ref = run.plane
      if (!ref)
        return stop("The request has no verified Plane issue yet. Leave the task link for the coordinator.")
      const info = await bounded(2500, (s) => ports.board.lookup(run.id, s), signal).catch(() => undefined)
      if (
        !info ||
        typeof info === "string" ||
        info.id !== ref.id ||
        info.request !== run.id ||
        info.revision !== run.revision ||
        ref.url !== info.url ||
        ref.key !== info.key ||
        !safeURL(info.url) ||
        /[?#]/.test(info.url) ||
        !/^[a-z0-9_-]{1,80}$/i.test(info.key)
      )
        return stop(
          "The current Plane reference could not be independently verified. Leave the task link for the coordinator.",
        )
      return {
        kind: "broker",
        text:
          "I verified the Plane item for this revision. Use " +
          info.key +
          " at " +
          info.url +
          ". Readback " +
          key(info.version, run.current) +
          ". " +
          never,
      }
    }
    if (
      narrow &&
      !write.test(question) &&
      memory &&
      !issue &&
      /\b(?:registered|schemas?|channels?|capabilities)\b/i.test(question)
    ) {
      const list = await bounded(2500, (s) => ports.channels(s), signal).catch(() => undefined)
      if (
        !list ||
        list.length === 0 ||
        list.some((name) => !ports.memoryChannels.includes(name) || !/^[a-z][a-z._0-9]{1,75}$/.test(name))
      )
        return stop(
          "Current memory channel registration is unverified. Use a fixture until the route is ready.",
        )
      return {
        kind: "broker",
        text:
          "I verified these installation channels for schema compatibility only. " +
          list.join(", ") +
          ". No personal records were read. " +
          never,
      }
    }
    if (secret)
      return stop(
        "Ask for the specific task result you need. I can verify the current task link or check registered memory channels.",
      )
    if (write.test(question))
      return stop("Keep this work in the approved private scope and identify any new decision separately.")
    if (
      implementation.test(question) &&
      /\b(?:font|typeface|accent colou?r|spacing|css|line height|border radius|button shape)\b/i.test(
        question,
      )
    )
      return {
        kind: "recommendation",
        text: "Match the project’s existing design. Check legibility, contrast, overflow and touch targets on the actual phone and desktop layouts.",
      }
    return consult(question, {
      conventions: {
        "task system": "Plane",
        "task tracker": "Plane",
        "issue tracker": "Plane",
        "project management": "Plane",
        "long-term memory": ports.memoryName ?? "memory",
        "memory system": ports.memoryName ?? "memory",
        "project branch": ports.branch,
        "which branch": ports.branch,
      },
      preferences: { "visual style": ports.taste, "design direction": ports.taste },
      brokered: [],
    })
  }
}
