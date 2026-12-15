import type { Busy, Outcome, Run, Turn } from "../core/types.ts"
import { day, key, requireThat, sensitive } from "../core/util.ts"
import type { Authority, Operation } from "../work/authority.ts"
import type { DeviceState, HomePort, Room } from "./home.ts"

export type Control = "pause" | "resume" | "skip" | "previous" | "playing" | "mute" | "unmute"
export type MediaRequest = { action: Control; kind?: "tv" | "music" }
export function mediaRequest(s: string): MediaRequest | undefined {
  const kind = /\b(?:tv|television)\b/.test(s)
    ? "tv"
    : /\b(?:music|speaker|track|song|audio)\b/.test(s)
      ? "music"
      : undefined
  const verb = s.match(
    /^(pause|resume|mute|unmute)(?: (?:it|this|(?:the )?(?:music|tv|television|speaker|song|track|audio)))?$/,
  )
  if (verb) return { action: verb[1] as Control, kind }
  if (
    /^(?:skip (?:it|this|that|(?:this |that |the )?(?:song|track))|(?:play )?(?:the )?next (?:track|song))$/.test(
      s,
    )
  )
    return { action: "skip", kind: "music" }
  if (/^(?:play )?(?:the )?previous (?:track|song)$/.test(s)) return { action: "previous", kind: "music" }
  if (
    /^(?:what(?:'s|’s| is) (?:currently |now )?playing(?: (?:now|right now|on (?:the )?(?:tv|speaker)))?|what (?:track|song) is (?:this|that|playing)|what (?:am i|are we) listening to)$/.test(
      s,
    )
  )
    return { action: "playing", kind: s.includes("listening") ? "music" : kind }
}
export function mediaIdentity(s: DeviceState) {
  return s.title || s.playlist ? key(s.title, s.artist, s.playlist) : undefined
}
export function progressing(before: DeviceState, after: DeviceState) {
  return (
    after.playing === true &&
    after.on &&
    after.muted !== true &&
    (after.volume ?? 0) > 0 &&
    after.position !== undefined &&
    before.position !== undefined &&
    after.position > before.position &&
    before.at <= after.at
  )
}
export function matchesControl(op: Operation, state: DeviceState) {
  if (!state.on) return false
  if (op.args.item && mediaIdentity(state) !== op.args.item) return false
  switch (op.action) {
    case "pause":
      return state.playing === true
    case "resume":
      return state.paused === true && !!op.args.item
    case "skip":
    case "previous":
      return state.playing === true && !!op.args.item
    case "mute":
    case "unmute":
      return state.muted === (op.action === "mute" ? false : true)
  }
  return false
}
function candidate(action: Control, d: DeviceState) {
  if (!d.on) return false
  if (action === "resume") return d.paused === true
  if (action === "unmute") return d.muted === true
  return d.playing === true
}
const failures: Record<Control, string> = {
  pause: "I can’t find anything playing here.",
  resume: "I can’t confirm anything is paused here.",
  skip: "I couldn’t identify a playing track to skip.",
  previous: "I couldn’t identify the current track.",
  mute: "I couldn’t identify an active player to mute.",
  unmute: "I can’t confirm that player is muted.",
  playing: "I can’t identify anything playing here.",
}
const delivered: Record<Exclude<Control, "playing">, string> = {
  pause: "Paused.",
  resume: "Playing again.",
  skip: "Skipped.",
  previous: "Playing the previous track.",
  mute: "Muted.",
  unmute: "Unmuted.",
}
export async function controlMedia(
  request: MediaRequest,
  room: Room,
  read: (id: string) => Promise<DeviceState>,
  run: Run,
  turn: Turn,
  fence: Busy,
  auth: Authority,
  home: HomePort,
  signal: AbortSignal,
  ask: (a: Control, text: string) => Outcome,
  part = "",
): Promise<Outcome> {
  const { action, kind } = request
  const { store } = auth.inbox
  const replay = key(fence.request, fence.revision, "player-control" + part)
  let op = store.get<Operation>("device-transport", replay)
  if (!op) {
    const ids = (
      kind === "tv" ? [room.tv] : kind === "music" ? [room.player] : [room.player, room.tv]
    ).filter((id): id is string => !!id)
    if (!ids.length)
      return { failed: true, text: "I don’t have that player mapped in the " + room.name.toLowerCase() + "." }
    const states = await Promise.all(ids.map(async (id) => ({ id, state: await read(id) })))
    const possible = states.filter((r) => candidate(action, r.state))
    if (possible.length > 1) return ask(action, "The TV or the music?")
    const selected = possible[0]
    if (!selected) return { failed: true, text: failures[action] }
    const { id, state } = selected
    const item = mediaIdentity(state)
    if (action === "playing") {
      const title = [state.title, state.artist].filter(Boolean).join(" by ")
      if (
        !state.title ||
        sensitive(title) ||
        /[\p{Cc}\p{Cf}]|https?:|@everyone|@here|<[@#]/iu.test(title) ||
        title.length > 220
      )
        return { failed: true, text: failures.playing }
      return { text: title, private: true, evidence: [key(id, item, state.at)] }
    }
    if (
      (action === "resume" || action === "skip" || action === "previous") &&
      ((state.volume ?? 0) <= 0 || state.muted)
    )
      return { failed: true, text: "The player is silent. Set an audible volume first." }
    op = { target: id, capability: "device", action, args: { ...(item ? { item } : {}) } }
    if (!matchesControl(op, state)) return { failed: true, text: failures[action] }
    requireThat(!signal.aborted && auth.inbox.current(fence) && turn.direct, "cancelled")
    requireThat(
      store.add("device-transport", replay, op, { group: run.id, due: store.clock.now() + 14 * day }),
      "conflict",
    )
  }
  requireThat(
    op.action === action && action !== "playing" && [room.player, room.tv].includes(op.target),
    "conflict",
  )
  const grant = auth.issue(run, op, "standing", run.current)
  const result = await auth.execute(fence, op, grant, home, signal, "device-transport")
  if (result.state !== "verified" || !result.proof)
    return {
      failed: true,
      text: "I couldn’t verify the player change in the " + room.name.toLowerCase() + ".",
    }
  return { text: delivered[action], evidence: [result.proof.ref] }
}
