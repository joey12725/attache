import type { Child } from "../core/types.ts"
import { key, minute, requireThat } from "../core/util.ts"
import { stepText } from "./progress.ts"

export type ChildRecord = Pick<Child, "id" | "key" | "state" | "at" | "instance" | "progress"> & {
  changed?: number
  observed?: number
  recent?: string[]
}

// A fresh poll, timestamp, percent or repeated phase isn't evidence of work.
// Retain a small set of phase digests so two alternating messages can't
// defeat the no-progress deadline. The child never resets the clock itself.
function checkpoint(text: string) {
  const clean = stepText(text, "")
  if (
    !clean ||
    /^(?:worker |still )?(?:running|working|active|in progress|heartbeat|thinking|no (?:change|update)|waiting|checking|answer|revise|resume)(?:\b.*)?$/i.test(
      clean,
    ) ||
    /^(?:\d+(?:\.\d+)?%|elapsed\b)|\b(?:compact(?:ing|ion)|heartbeat|keep[- ]?alive|tokens? remaining)\b/i.test(
      clean,
    )
  )
    return
  return clean
    .replace(/\b\d+(?:\.\d+)?%|\b\d+(?:\.\d+)?\s*(?:ms|sec(?:onds?)?|min(?:utes?)?|s)\b/gi, "")
    .trim()
    .replace(/\s+/g, " ")
}
export function observeChild(child: Child, previous: ChildRecord | undefined, now: number) {
  requireThat(
    Number.isFinite(child.at) &&
      child.at <= now + minute &&
      (!previous || (previous.id === child.id && previous.key === child.key)),
    "conflict",
  )
  requireThat(!previous || previous.at <= child.at, "unavailable")
  const running = child.state === "running"
  const detail = running ? checkpoint(child.progress) : undefined
  const digest = detail && key(detail.toLowerCase())
  const recent = previous?.recent ?? []
  const novel = digest && !recent.includes(digest)
  const resumed = running && previous && previous.state !== "running"
  const fresh = !previous || resumed || novel || !running
  const changed = fresh ? Math.min(child.at, now) : (previous.changed ?? Math.min(previous.at, now))
  const progress = running
    ? novel
      ? detail!
      : previous?.state === "running"
        ? stepText(previous.progress, "Worker running")
        : "Worker running"
    : stepText(child.progress, "Worker " + child.state)
  return {
    id: child.id,
    key: child.key,
    instance: child.instance,
    at: child.at,
    state: child.state,
    observed: now,
    changed,
    progress,
    recent: novel ? [...recent.slice(-15), digest] : recent,
  } satisfies ChildRecord
}
