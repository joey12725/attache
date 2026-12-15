import { z } from "zod"
import { requireThat, sensitive } from "../core/util.ts"

// Deliberately select a small subset of protocol 2. A projection can also
// contain tool logs, requests for secrets, reasoning and unrelated turns.
const id = z.string().min(1).max(256)
const selection = z.object({ model: id, provider: id.optional(), instanceId: id.optional() })
export const modelInfo = z.object({
  provider: id.optional(),
  providerInstanceId: id.optional(),
  modelSelection: selection.optional(),
  model: id.optional(),
  selected: id.optional(),
  reported: id.optional(),
  executedModel: id.optional(),
})
export type ModelInfo = z.infer<typeof modelInfo>

export function identity(...observations: (ModelInfo | undefined | null)[]) {
  let conflict = false
  const agree = (labels: (string | undefined)[]) => {
    const known = new Set(labels.filter((x): x is string => x !== undefined))
    if (known.size > 1) conflict = true
    return [...known][0]
  }
  const provider = agree(
    observations.flatMap((o) => [
      o?.provider,
      o?.providerInstanceId,
      o?.modelSelection?.provider,
      o?.modelSelection?.instanceId,
    ]),
  )
  // A thread's configured model cannot establish upstream attribution.
  const selected = agree(observations.flatMap((o) => [o?.selected, o?.modelSelection?.model, o?.model]))
  const reported = agree(observations.flatMap((o) => [o?.reported, o?.executedModel]))
  return {
    provider,
    selected,
    reported,
    modelConflict: conflict || (!!selected && !!reported && selected !== reported) || undefined,
  }
}

const run = modelInfo.extend({
  id,
  threadId: id,
  ordinal: z.int().nonnegative(),
  userMessageId: id,
  providerThreadId: id.nullable(),
  activeAttemptId: id.nullable(),
  status: z.enum([
    "preparing",
    "queued",
    "starting",
    "running",
    "waiting",
    "completed",
    "interrupted",
    "failed",
    "cancelled",
    "rolled_back",
  ]),
})
const attempt = z.object({
  id,
  runId: id,
  attemptOrdinal: z.int().nonnegative(),
  rootNodeId: id,
  providerInstanceId: id,
  providerThreadId: id,
  providerTurnId: id.nullable(),
  status: id,
})
const turn = z.object({
  id,
  providerThreadId: id,
  runAttemptId: id.nullable(),
  ordinal: z.int().nonnegative(),
  status: id,
  model: id.optional(),
  promptDropped: z.boolean().optional(),
})
const node = z.object({
  id,
  threadId: id,
  runId: id.nullable(),
  rootNodeId: id,
  providerTurnId: id.nullable(),
  providerThreadId: id.nullable(),
  runtimeRequestId: id.nullable(),
  kind: id,
  status: id,
})
const question = z.object({
  id,
  question: z.string().trim().min(1).max(500),
  multiSelect: z.boolean().optional(),
  allowCustomAnswer: z.boolean().optional(),
  options: z.array(z.unknown()).optional(),
})
const input = z.object({
  type: z.literal("user_input_request"),
  threadId: id,
  runId: id,
  nodeId: id,
  providerTurnId: id,
  requestId: id,
  questions: z.tuple([question]),
  responseMode: z.never().optional(),
})
const projection = z.object({
  thread: modelInfo.extend({
    id,
    projectId: id,
    branch: id,
    updatedAt: z.string(),
    settledAt: z.string().nullish(),
  }),
  runs: z.array(run),
  attempts: z.array(attempt),
  providerTurns: z.array(turn),
  nodes: z.array(node),
  messages: z.array(
    z.object({
      threadId: id,
      runId: id.nullable(),
      nodeId: id.nullable(),
      role: id,
      text: z.string(),
      streaming: z.boolean(),
    }),
  ),
  runtimeRequests: z.array(
    z.object({
      id,
      nodeId: id,
      providerTurnId: id.nullable(),
      kind: id,
      status: id,
      responseCapability: z.object({ type: id }),
    }),
  ),
  turnItems: z.array(z.unknown()),
})

function latest<T extends { id: string }>(rows: T[], ordinal: (item: T) => number): T | undefined {
  requireThat(
    new Set(rows.map(ordinal)).size === rows.length && new Set(rows.map((x) => x.id)).size === rows.length,
    "conflict",
  )
  return rows.sort((a, b) => ordinal(b) - ordinal(a))[0]
}

export const projectionFields = [
  "runs",
  "attempts",
  "providerTurns",
  "nodes",
  "messages",
  "runtimeRequests",
  "turnItems",
]

// Only the newest run, its actual attempt and its delivered root turn can
// supply progress, a question or an artifact. Never fill gaps from history.
export function projectThread(raw: unknown) {
  const envelope = z.object({ threadId: id.optional(), projection: z.unknown().optional() }).parse(raw)
  const p = projection.parse(envelope.projection ?? raw)
  const t = p.thread
  requireThat(!envelope.threadId || envelope.threadId === t.id, "conflict")
  requireThat(
    p.runs.every((r) => r.threadId === t.id),
    "conflict",
  )
  const r = latest(p.runs, (x) => x.ordinal)
  if (!r) return { thread: { ...t, messages: [] } }
  const attempts = p.attempts.filter((a) => a.runId === r.id)
  const a = latest(attempts, (x) => x.attemptOrdinal)
  requireThat(!r.activeAttemptId || a?.id === r.activeAttemptId, "conflict")
  requireThat(
    !a ||
      ((!r.providerThreadId || a.providerThreadId === r.providerThreadId) &&
        p.attempts.filter((x) => x.id === a.id).length === 1),
    "conflict",
  )
  const turns = a
    ? p.providerTurns.filter(
        (v) => v.runAttemptId === a.id && v.providerThreadId === a.providerThreadId && !v.promptDropped,
      )
    : []
  const v = latest(turns, (x) => x.ordinal)
  requireThat(!a?.providerTurnId || v?.id === a.providerTurnId, "conflict")
  requireThat(!v || p.providerTurns.filter((x) => x.id === v.id).length === 1, "conflict")
  const confirmed = r.status === "completed" && a?.status === "completed" && v?.status === "completed"
  const active =
    (r.status === "running" || r.status === "waiting") && a?.status === "running" && v?.status === "running"
  if (r.status === "completed") requireThat(confirmed, "partial")
  const nodes = new Map(
    p.nodes
      .filter(
        (n) =>
          a &&
          v &&
          n.threadId === t.id &&
          n.runId === r.id &&
          n.rootNodeId === a.rootNodeId &&
          n.providerThreadId === v.providerThreadId &&
          n.providerTurnId === v.id,
      )
      .map((n) => [n.id, n]),
  )
  const messages =
    confirmed || active
      ? p.messages
          .filter((m) => {
            if (m.threadId !== t.id || m.runId !== r.id || m.role !== "assistant" || m.streaming) return false
            if (!m.nodeId) return attempts.length === 1 && turns.length === 1
            const node = nodes.get(m.nodeId)
            return (
              node &&
              (node.kind === "assistant_message" || node.kind === "root_turn") &&
              node.status === "completed"
            )
          })
          .map(({ role, text }) => ({ role, text }))
      : []
  const pending = p.runtimeRequests.filter((q) => q.status === "pending" && q.providerTurnId === v?.id)
  let pendingRequest
  const q = pending[0]
  if (
    active &&
    pending.length === 1 &&
    q.kind === "user_input" &&
    q.responseCapability.type === "live" &&
    nodes.get(q.nodeId)?.kind === "user_input_request" &&
    nodes.get(q.nodeId)?.runtimeRequestId === q.id
  ) {
    const items = p.turnItems.flatMap((row) => {
      const parsed = input.safeParse(row)
      if (!parsed.success) return []
      const x = parsed.data
      return x.requestId === q.id &&
        x.threadId === t.id &&
        x.runId === r.id &&
        x.providerTurnId === v?.id &&
        x.nodeId === q.nodeId
        ? x.questions
        : []
    })
    const item = items[0]
    if (
      items.length === 1 &&
      !item.multiSelect &&
      (!item.options?.length || item.allowCustomAnswer) &&
      !sensitive(item.question)
    )
      pendingRequest = { requestId: q.id, questionId: item.id, question: item.question }
  }
  const model = identity(t, r, a, ...turns.map((row) => ({ reported: row.model })))
  return {
    thread: {
      ...t,
      messages,
      pendingRequest,
      latestTurn: {
        runId: r.id,
        userMessageId: r.userMessageId,
        attemptId: a?.id,
        providerTurnId: v?.id,
        state: r.status,
        ...model,
        reported: v?.model,
      },
    },
  }
}
