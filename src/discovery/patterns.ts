import { isVoice, revisionOf } from "../core/inbox.ts"
import type { Context, Runtime } from "../core/runtime.ts"
import type { Run, Turn } from "../core/types.ts"
import { day, key, minute, requireThat } from "../core/util.ts"

export type Pattern = { series: string; example: string }
type Sample = Pattern & { origin: string; intent: string; at: number; until: number; digest: string }

// This is a transient hint about which computation to do first, never a
// preference, negative signal or permission. It lives on the source run
// and ceases to count as soon as either side is edited or retired.
export function pattern(
  run: Run,
  turn: Turn,
  kind: string,
  account: string,
  subject: string,
): Pattern | undefined {
  if (
    turn.audience !== "owner" ||
    !turn.direct ||
    turn.reply ||
    (isVoice(turn.source) && !turn.consent) ||
    run.revision !== 1 ||
    run.intent !== "turn" ||
    run.payload?.readRetry ||
    run.payload?.listingRetry
  )
    return
  return {
    series: key("questions", run.focus, run.session, turn.room, turn.device, kind, account),
    example: key(kind, account, subject),
  }
}
export function recordQuestion(
  ctx: Context,
  about: Pattern | undefined,
  origin: string,
  intent: string,
  until: number,
  text: string,
  refs: string[],
) {
  if (
    !about ||
    !ctx.runtime.settings.memory.maxPreparations ||
    ctx.turn.reply ||
    ctx.run.revision !== 1 ||
    ctx.turn.audience !== "owner" ||
    !ctx.turn.direct ||
    ctx.run.payload?.readRetry ||
    ctx.turn.at >= until
  )
    return
  const live = ctx.runtime.inbox.current(ctx.fence)
  requireThat(live && !ctx.signal.aborted, "expired")
  const sample: Sample = { ...about, origin, intent, at: ctx.turn.at, until, digest: key(text, refs) }
  live.payload = { ...live.payload, forecastPattern: sample }
  ctx.runtime.inbox.save(live)
}

function verified(runtime: Runtime, run: Run, sample: Sample) {
  if (sample.digest !== key(run.outcome?.text, run.outcome?.evidence)) return false
  const group = String(run.payload?.group)
  return (
    runtime.outbox.verified(group) &&
    runtime.outbox
      .letters(group)
      .every(
        (l) =>
          l.message.ref === run.id &&
          l.message.origin.audience === "owner" &&
          l.message.revision === run.revision &&
          l.receipt &&
          l.receipt.at >= sample.at &&
          l.receipt.at < sample.until,
      )
  )
}

// Called only after foreground delivery. No history is sent to a model,
// and no work outside the current eligible, read-only menu can be added.
export function preferred<T extends string>(
  runtime: Runtime,
  run: Run,
  about: Pattern | undefined,
  defaults: T[],
  extra: T[] = [],
  origin?: string,
): T[] {
  const cap = runtime.settings.memory.maxPreparations
  if (!about || !cap) return defaults.slice(0, cap)
  const now = runtime.store.clock.now()
  const recent = runtime.store
    .rows<Run>("run", { group: run.focus, newest: true, limit: 48 })
    .map((r) => r.data)
  const eligible = (r: Run) =>
    r.state === "done" &&
    r.revision === 1 &&
    r.session === run.session &&
    r.origin.audience === "owner" &&
    r.intent === "turn" &&
    r.proof &&
    r.outcome &&
    !r.outcome.failed &&
    !r.payload?.retired &&
    !r.payload?.readRetry &&
    !r.payload?.listingRetry &&
    r.created >= now - day &&
    r.updated <= now
  const counts = new Map<string, Set<string>>(),
    answered = new Set<string>()
  for (const [i, r] of recent.entries()) {
    const sample = r.payload?.forecastPattern as Sample | undefined
    if (!sample || sample.series !== about.series || !eligible(r) || sample.at > now || sample.at < now - day)
      continue
    if (sample.example === about.example) {
      if (origin && origin === sample.origin && verified(runtime, r, sample)) {
        answered.add(sample.intent)
        if (sample.intent === "arrival") answered.add("set")
      }
      continue
    }
    const original = recent.slice(i + 1, i + 3).find((p) => revisionOf(p) === sample.origin)
    if (
      !original ||
      !eligible(original) ||
      original.updated > sample.at ||
      sample.at - original.updated > 5 * minute ||
      !verified(runtime, r, sample)
    )
      continue
    const occasions = counts.get(sample.intent) ?? new Set<string>()
    occasions.add(sample.example)
    counts.set(sample.intent, occasions)
  }
  const support = (intent: string) => counts.get(intent)?.size ?? 0
  const priority = (intent: string) => (support(intent) >= 2 ? support(intent) : 0)
  const choices = [...defaults, ...extra.filter((t) => !defaults.includes(t) && priority(t) > 0)]
    .filter((x) => !answered.has(x))
    .sort((a, b) => priority(b) - priority(a))
    .slice(0, cap)
  if (choices.some((x, i) => defaults[i] !== x && priority(x) > 0))
    runtime.store.metric(revisionOf(run), "forecast-reordered", { examples: support(choices[0]) })
  return choices
}
