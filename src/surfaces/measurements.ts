import type { Context } from "../core/runtime.ts"
import { measure, describeMeasure, type Measurement } from "../core/measurements.ts"
import type { Outcome, Run } from "../core/types.ts"
import { previousAnswer } from "../core/previous.ts"
import { isVoice } from "../core/inbox.ts"
import { key, minute, requireThat } from "../core/util.ts"

type Calculation = { value: Measurement; expires: number; display: string }
const saved = (r?: Run) => r?.payload?.calculation as Calculation | undefined
// Only a single direct, delivered quantity can be converted again. No
// recipe names or prose enter the arithmetic context.
export function measurementTurn(ctx: Context): Outcome | undefined {
  const { runtime, turn, run, fence } = ctx
  if (
    run.media.length ||
    turn.media.length ||
    !turn.direct ||
    turn.text.trim() !== run.text.trim() ||
    run.text.length > 260
  )
    return
  const keep = turn.audience === "owner" && (!isVoice(turn.source) || turn.consent === true)
  const now = runtime.store.clock.now()
  let result = measure(run.text),
    earlier: Run | undefined
  if (
    !result &&
    keep &&
    /^(?:(?:and |how about |what about |back )?(?:in |to |as |for )|how many [a-z ]{1,23}\??$|that |it |convert |make |double |triple |half |halve )/i.test(
      run.text,
    )
  ) {
    earlier = previousAnswer(ctx)
    const last = saved(earlier)
    if (last && last.expires > now && last.display === key(earlier?.outcome?.text))
      result = measure(run.text, last.value)
  }
  if (!result) return
  const text = describeMeasure(result)
  const expires = Math.min(now, turn.at) + 5 * minute
  if (keep && now < expires) {
    const live = runtime.inbox.current(fence)
    requireThat(live && !ctx.signal.aborted, "cancelled")
    live.payload = { ...live.payload, calculation: { value: result, expires, display: key(text) } }
    runtime.inbox.save(live)
  }
  return { text }
}
