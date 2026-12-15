import { durationMs, durationText, timing } from "../core/spoken-time.ts"
import { key, minute, requireThat } from "../core/util.ts"
import type { Wake } from "../core/time-request.ts"
import { isVoice, revisionOf } from "../core/inbox.ts"
import { pendingNotice, type Notice } from "./pending-reminders.ts"
import { previousAnswer } from "../core/previous.ts"
import type { Context } from "../core/runtime.ts"
import type { Store } from "../core/store.ts"
import type { Run, Outcome } from "../core/types.ts"

const act =
  /^(?:please )?(?:(cancel|clear|stop|remove|turn off)|(?:how (?:much time|long)(?: is|’s|'s)? (?:left|remaining)(?: on| for)?|how long (?:until|till)|when (?:does|is))) (?:my |that |the )?(?:(.{1,70}) )?(timer|reminder)(?: (?:go off|up|done))?$/i
const many =
  /^(?:what (?:timers|reminders) (?:are running|do i have(?: set)?)|(?:show|list)(?: me)? (?:my |the )?(?:active |running )?(?:timers|reminders))$/i
function left(ms: number) {
  const secs = Math.ceil(ms / 1000)
  const values = [Math.floor(secs / 3600), Math.floor((secs % 3600) / 60), secs % 60]
  return values
    .map((n, i) => (n ? n + " " + ["hour", "minute", "second"][i] + (n === 1 ? "" : "s") : ""))
    .filter(Boolean)
    .slice(0, 2)
    .join(" ")
}

type Countdown = {
  kind: "reminder" | "timer"
  until: number
  keys: string[]
  runs?: string[]
  stamps?: string[]
  view?: string
}
function remaining(store: Store, read: Countdown) {
  return read.keys.flatMap((id, i) => {
    // Pre-upgrade timed reads kept just the wake key.
    const ref = read.runs?.[i] ?? store.get<Wake>("wake", id)?.run
    const r = ref && store.get<Run>("run", ref)
    const item = r && pendingNotice(store, r)
    return item && item.id === id && item.kind === read.kind ? [item] : []
  })
}
export function countdownCurrent(store: Store, r: Run) {
  const read = r.payload?.countdown as Countdown | undefined
  if (!read) return true
  if (store.clock.now() >= read.until) return false
  const active = remaining(store, read)
  return (
    active.length === read.keys.length &&
    active.every((item, i) => !read.stamps || read.stamps[i] === item.revision)
  )
}
function describe(r: Run, kind: Countdown["kind"], active: Notice[], now: number) {
  const visible = active.slice(0, 8),
    privateOnly = kind === "reminder"
  const lines = visible.map(({ when, label, subject }, i) => {
    const prefix = privateOnly && active.length > 1 ? i + 1 + ". " : ""
    if (when === undefined) return prefix + "Watching · " + label
    if (subject === "timed" || subject === "timer")
      return prefix + left(when - now) + " left" + (privateOnly ? " · " + label : ".")
    return prefix + (when <= now ? "Rechecking now" : "Planned in " + left(when - now)) + " · " + label
  })
  if (visible.length < active.length) lines.push("And " + (active.length - visible.length) + " more.")
  const countdown: Countdown = {
    kind,
    until: active.reduce((end, n) => (n.when && n.when > now ? Math.min(end, n.when) : end), now + 1000),
    keys: active.map((a) => a.id),
    runs: active.map((a) => a.run),
    stamps: active.map((a) => a.revision),
  }
  const text = lines.join("\n")
  countdown.view = key(revisionOf(r), r.current, text, countdown.keys, countdown.stamps)
  r.payload = { ...r.payload, countdown }
  return { text, private: privateOnly, evidence: visible.map((row) => row.id) }
}
export function refreshCountdown(store: Store, r: Run, attempt: number): Outcome | undefined {
  const read = r.payload?.countdown as Countdown | undefined
  if (!read) return
  const active = remaining(store, read)
  r.payload = { ...r.payload, countdown: undefined }
  if (!active.length)
    return { text: "I no longer see that " + read.kind + " running here.", private: read.kind === "reminder" }
  if (attempt >= 3)
    return {
      text: "The countdown changed before I could get the time to you.",
      private: read.kind === "reminder",
      failed: true,
    }
  return describe(r, read.kind, active, store.clock.now())
}

// A timer request is narrower than stopping the current job. It cannot
// cancel a build, an event watch, an obligation or a different room's timer.
export function timerControl(ctx: Context): Outcome | undefined {
  const { turn, run, runtime } = ctx,
    store = runtime.store,
    now = store.clock.now()
  const text = run.text.trim().replace(/[.!?]+$/, "")
  if (text.length > 170 || turn.media.length) return
  const numbered =
    /^(?:please )?(?:cancel|remove|stop|clear) (?:the )?(?:reminder (?:number |#)?([1-8]|one|two|three|four|five|six|seven|eight)|(first|second|third|fourth|fifth|sixth|seventh|eighth) reminder)$/i.exec(
      text,
    )
  const match = !numbered ? act.exec(text) : null,
    all = many.test(text)
  if (!match && !all && !numbered) return
  const kind = /\btimers?\b/i.test(text) ? "timer" : "reminder"
  const cancel = !!numbered || !!match?.[1],
    amount = match?.[2]?.trim()
  const privateOnly = kind === "reminder"
  const error = (text: string): Outcome => ({ text, failed: true, private: privateOnly })
  if (
    !turn.direct ||
    turn.actor !== runtime.settings.profile.principalRef ||
    turn.attachmentCount ||
    run.media.length
  )
    return error("I need a direct request for that " + kind + ".")
  // A restart between committing a cancellation and publishing its answer
  // must not resolve the old words against a different set of reminders.
  const request = key(revisionOf(run), run.current, run.text)
  const stopped = run.payload?.stoppedNotice as { request: string; outcome: Outcome } | undefined
  if (stopped)
    return cancel && stopped.request === request
      ? stopped.outcome
      : error("The earlier cancellation doesn't match this request. I left the other reminders alone.")
  if (cancel && (turn.at > now || now - turn.at > 2 * minute || turn.text.trim() !== run.text.trim()))
    return error("I need a current request to cancel that " + kind + ".")
  let length: number | undefined
  const subject =
    kind === "reminder" &&
    amount &&
    /^(?:departure|calendar|list|outing|library|event|timed|reply)$/i.test(amount)
      ? amount.toLowerCase()
      : undefined
  if (amount && !subject) {
    try {
      if (durationText(amount)) length = durationMs(amount)
    } catch {}
    if (!length) return error("I couldn’t identify that " + kind + ". Reply to its confirmation.")
  }
  let exact: string | undefined
  if (numbered) {
    const prior = previousAnswer(ctx)
    const list = prior?.payload?.countdown as Countdown | undefined
    const i = numbered[2]
      ? "first second third fourth fifth sixth seventh eighth".split(" ").indexOf(numbered[2].toLowerCase())
      : /^\d$/.test(numbered[1])
        ? Number(numbered[1]) - 1
        : "one two three four five six seven eight".split(" ").indexOf(numbered[1].toLowerCase())
    if (
      turn.audience !== "owner" ||
      (isVoice(turn.source) && !turn.consent) ||
      !prior ||
      prior.updated + 5 * minute <= now ||
      list?.kind !== "reminder" ||
      list.keys.length < 2 ||
      !list.keys[i] ||
      prior.outcome?.evidence?.[i] !== list.keys[i] ||
      list.view !== key(revisionOf(prior), prior.current, prior.outcome?.text, list.keys, list.stamps)
    )
      return error(
        "I need the current numbered reminders in this conversation. I haven’t cancelled anything.",
      )
    exact = list.keys[i]
  } else if (turn.reply) {
    const q = turn.reply,
      ref = key(turn.actor, turn.source, q.venue, q.thread, q.message)
    const sent = store.get<{ run: string; revision: number; kind: string }>("sent-detail", ref)
    const original = store.get<{ request: string; event: string }>("message", ref)
    const target = sent?.run ?? original?.request
    const selected = target && runtime.inbox.get(target)
    if (
      !selected ||
      q.venue !== turn.venue ||
      q.thread !== turn.thread ||
      (sent && (sent.kind !== "ack" || selected.revision !== sent.revision)) ||
      (original && selected.current !== original.event) ||
      (q.revision !== undefined && selected.revision !== q.revision)
    )
      return error("That confirmation is no longer current. I left the " + kind + " alone.")
    exact = revisionOf(selected)
  }
  const active = store
    .rows<Run>("run", { status: "waiting", group: run.focus })
    .flatMap(({ data: r }) => {
      if (
        r.session !== run.session ||
        r.focus !== run.focus ||
        r.intent !== "reminder" ||
        r.updated > turn.at ||
        (exact && exact !== revisionOf(r))
      )
        return []
      const source = runtime.inbox.source(r)
      if (
        !source ||
        source.actor !== turn.actor ||
        source.room !== turn.room ||
        source.device !== turn.device ||
        source.audience !== turn.audience
      )
        return []
      const item = pendingNotice(store, r)
      if (!item || item.kind !== kind || (subject && item.subject !== subject)) return []
      if (length) {
        if (item.subject !== "timer" && item.subject !== "timed") return []
        const part = timing(r.text)?.length
        if (!part || durationMs(part.value) !== length) return []
      }
      return [item]
    })
    .sort((a, b) => (a.when ?? Infinity) - (b.when ?? Infinity))
  const title = kind === "timer" ? "Timer" : "Reminder"
  if (!active.length)
    return { text: "I don’t see a matching " + kind + " running here.", private: privateOnly, failed: cancel }
  if (cancel) {
    if (active.length !== 1)
      return error(
        "There are " + active.length + " matching " + kind + "s. Reply to the one you want to cancel.",
      )
    const row = active[0]
    if (!runtime.inbox.current(ctx.fence) || ctx.signal.aborted) return
    if (
      row.subject !== "timer" &&
      row.subject !== "timed" &&
      (turn.audience !== "owner" || (isVoice(turn.source) && !turn.consent))
    )
      return error("I left that alert running. Use a private conversation to manage it.")
    const message =
      row.subject === "library"
        ? "Reminder cancelled. The library request is unchanged."
        : row.subject === "departure" || row.subject === "calendar" || row.subject === "list"
          ? "Reminder cancelled. The calendar entry is unchanged."
          : title + " cancelled."
    return store.tx(() => {
      const live = runtime.inbox.current(ctx.fence)
      requireThat(live && !ctx.signal.aborted, "cancelled")
      runtime.stop(row.run)
      const result = runtime.inbox.get(row.run)
      requireThat(
        result?.state === "cancelled" &&
          revisionOf(result) === row.id &&
          !store.get("wake", row.id) &&
          !store.get("event-watch", row.id) &&
          !store.get("outing-wait", row.id),
        "conflict",
      )
      const outcome = { text: message, evidence: [row.id], private: privateOnly }
      live.payload = { ...live.payload, stoppedNotice: { request, outcome } }
      runtime.inbox.save(live)
      return outcome
    })
  }
  const current = runtime.inbox.current(ctx.fence)
  if (!current || ctx.signal.aborted) return
  const outcome = describe(current, kind, active, now)
  runtime.inbox.save(current)
  return outcome
}
