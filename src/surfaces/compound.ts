import type { Context, Handler } from "../core/runtime.ts"
import type { Outcome, Run } from "../core/types.ts"
import { directAnswer } from "../core/fast.ts"
import { key, requireThat, sensitive } from "../core/util.ts"
import { homeCommand, homeTurn } from "./home.ts"
import { calendarQuestion } from "./agenda.ts"
import { hoursQuestion } from "./venues.ts"
import { wakePrefix } from "../core/names.ts"

type Read = { calendar?: Handler; hours?: Handler }
type Branch = {
  text: string
  kind: "home" | "calendar" | "hours" | "direct"
  request?: NonNullable<ReturnType<typeof homeCommand>>
  answer?: string
}
type Completed = { revision: number; signature: string; receipts: Record<number, Outcome> }

function parts(ctx: Context): Branch[] | undefined {
  const { turn, run, runtime } = ctx
  if (
    run.intent !== "turn" ||
    turn.media.length ||
    run.media.length ||
    !turn.direct ||
    turn.text.trim() !== run.text.trim() ||
    run.text.length > 300 ||
    /[\r\n"“”«»<>`]|(?:^|\s)['‘]|(?:^|\s)(?:unless|if|before|after|instead|or|then|except|don't|don’t|not|never)\b/i.test(
      run.text,
    ) ||
    sensitive(run.text)
  )
    return
  const input = run.text.trim().replace(wakePrefix(), "")
  const phrases = input.split(/(?:,?\s+and\s+|[.!?]\s+|,\s+)/i)
  if (phrases.length < 2 || phrases.length > 3) return
  const result: Branch[] = []
  for (const phrase of phrases) {
    const text = phrase.replace(/^(?:also |please |can you |could you |tell me )+/i, "").trim()
    if (!text) return
    const request = homeCommand(text, runtime.ports.home, turn.room)
    if (request) {
      if (request.change?.[1] && request.change[3] && request.change[1] !== request.change[3]) return
      if (
        request.selectedMix &&
        !request.room?.mixes?.some((m) => m.name.toLowerCase() === request.selectedMix![1])
      )
        return
      result.push({ text, kind: "home", request })
      continue
    }
    const answer = directAnswer(text, runtime.store.clock.now(), runtime.settings.profile.timeZone)
    if (answer) result.push({ text, kind: "direct", answer })
    else if (calendarQuestion(text)) result.push({ text, kind: "calendar" })
    else if (hoursQuestion(text)) result.push({ text, kind: "hours" })
    else return
  }
  if (
    !result.some((b) => b.request) ||
    result.filter((b) => b.kind === "calendar" || b.kind === "hours").length > 1
  )
    return
  return result
}

export function confirmedControls(run: Run) {
  const result = run.payload?.compound as Completed | undefined
  if (!result || result.revision !== run.revision) return ""
  return Object.values(result.receipts)
    .filter((x) => !x.failed && x.evidence?.length && !x.private)
    .map((x) => x.text)
    .join(" ")
}

// Recognize the whole request before dispatching any part. Each room and
// device must be unambiguous. No generated prose ever reaches this parser.
export async function compound(ctx: Context, read: Read): Promise<Outcome | undefined> {
  const { runtime, run, turn, signal, fence } = ctx
  const list = parts(ctx)
  if (!list) return
  const home = list.flatMap((x) => (x.request ? [x.request] : []))
  if (home.length > 1 && home.some((r) => !r.room))
    return { text: "Which room should I use for each change?", failed: true }
  const groups = new Set<string>()
  for (const request of home) {
    for (const area of request.domains) {
      const targets =
        area === "lights"
          ? [...(request.room?.lights ?? []), request.room?.dinner]
          : [request.room?.player, request.room?.tv]
      for (const target of new Set(targets.filter(Boolean))) {
        if (groups.has(target!))
          return {
            text: "Those requests could affect the same device. Which change should I make?",
            failed: true,
          }
        groups.add(target!)
      }
    }
  }
  const signature = key(
    run.revision,
    run.current,
    list.map((x) => [x.kind, x.text, x.request?.room?.name]),
  )
  const complete = run.payload?.compound as Completed | undefined
  requireThat(!complete || complete.signature === signature, "conflict")
  const attempt = async (b: Branch, i: number): Promise<Outcome> => {
    const sub: Context = { ...ctx, run: { ...run, text: b.text }, turn: { ...turn, text: b.text } }
    if (b.answer) return { text: b.answer }
    const fail = {
      text:
        b.kind === "calendar"
          ? "I couldn’t verify the calendar."
          : b.kind === "hours"
            ? "I couldn’t verify the hours."
            : "I couldn’t verify the device change.",
      failed: true,
    }
    try {
      if (b.kind === "home") {
        const prior = complete?.receipts[i]
        if (prior) return prior
        const answer =
          (await homeTurn(
            sub.run,
            sub.turn,
            fence,
            runtime.ports.home,
            runtime.authority,
            signal,
            runtime.ports.learnedVolume,
            "-" + i,
          )) ?? fail
        const live = runtime.inbox.current(fence)
        requireThat(live && !signal.aborted, "cancelled")
        const saved = live.payload?.compound as Completed | undefined
        const compound: Completed = {
          revision: live.revision,
          signature,
          receipts: { ...saved?.receipts, [i]: answer },
        }
        live.payload = { ...live.payload, compound }
        runtime.inbox.save(live)
        return answer
      }
      if (b.kind === "calendar" || b.kind === "hours") return (await read[b.kind]?.(sub)) ?? fail
    } catch {
      signal.throwIfAborted()
    }
    return fail
  }
  const output = await Promise.all(list.map(attempt))
  requireThat(!signal.aborted && runtime.inbox.current(fence), "cancelled")
  return {
    text: output.map((r) => r.text).join("\n"),
    private: output.some((r) => r.private),
    failed: output.some((r) => r.failed),
    evidence: output.flatMap((x) => x.evidence ?? []),
  }
}
