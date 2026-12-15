import { spokenNumber } from "../core/measurements.ts"
import { controlMedia, mediaIdentity, mediaRequest, progressing, type Control } from "./playback.ts"
import type { Busy, Outcome, Run, Turn } from "../core/types.ts"
import { bounded, key, requireThat, minute } from "../core/util.ts"
import { Authority, type Committer, type Operation, type Proof } from "../work/authority.ts"

export type Listening = { music: string; dinner?: string; ceiling: number }
export type LearnedVolume = (scope: string) => { value: string; basis: string[] }
export type Room = {
  mixes?: { name: string; id: string }[]
  listening?: Listening
  name: string
  lights: string[]
  tv?: string
  player?: string
  playlist?: string
  step?: number
  dinner?: string
}
export type DeviceState = {
  on: boolean
  paused?: boolean
  muted?: boolean
  artist?: string
  playing?: boolean
  volume?: number
  title?: string
  position?: number
  playlist?: string
  scene?: string
  at: number
}
export interface HomePort extends Committer {
  rooms: Room[]
  read(id: string, signal: AbortSignal): Promise<DeviceState>
}
export function verifyDevice(
  id: string,
  op: Operation,
  before: DeviceState,
  after: DeviceState,
): Proof | "unknown" {
  let ok = false
  switch (op.action) {
    case "light":
    case "tv":
      ok = after.on === op.args.on
      break
    case "volume":
      ok = after.volume !== undefined && Math.abs(after.volume - Number(op.args.volume)) < 0.005
      break
    case "pause":
      ok =
        after.on &&
        after.paused === true &&
        after.playing === false &&
        (!op.args.item || op.args.item === mediaIdentity(after))
      break
    case "resume":
      ok = !!op.args.item && mediaIdentity(after) === op.args.item && progressing(before, after)
      break
    case "mute":
    case "unmute":
      ok = after.on && after.muted === (op.action === "mute")
      break
    case "skip":
    case "previous":
      ok =
        !!op.args.item &&
        !!mediaIdentity(after) &&
        mediaIdentity(after) !== op.args.item &&
        progressing(before, after)
      break
    case "scene":
      ok = after.scene === op.args.scene
      break
    case "play":
      ok = progressing(before, after) && !!op.args.playlist && after.playlist === op.args.playlist
      break
  }
  return ok
    ? { key: id, target: op.target, state: "applied", ref: key(op.target, after), at: after.at }
    : "unknown"
}
function spokenLevel(text: string) {
  if (text.length > 200 || !/(?:percent|%)$/.test(text)) return text
  const last = /^(.*(?:\bat |\bto |\bvolume ))?([a-z-]+(?: [a-z-]+)?)( ?(?:percent|%))$/.exec(text)
  if (!last) return text
  const n = spokenNumber(last[2])
  return /^\d{1,3}$/.test(n) ? (last[1] ?? "") + n + last[3] : text
}
const normalize = (s: string) =>
  s
    .trim()
    .toLowerCase()
    .replace(/[.!?]+$/, "")
    .replace(/^(?:(?:hey|ok),? )?(?:(?:please|can you|could you) )+/, "")
    .replace(/ please$/, "")
    .replace(/\s+/g, " ")
type Choice = {
  request: string
  revision: number
  at: number
  session: string
  room: string
  command?: string
  action: Control | "room" | "lower" | "raise" | "level" | "play"
}
function clarification(run: Run, turn: Turn, auth: Authority, text: string) {
  const store = auth.inbox.store
  const prior = store.get<Choice>("room-choice", run.focus)
  if (
    !prior ||
    prior.session !== run.session ||
    prior.at > turn.at ||
    store.clock.now() - prior.at > 2 * minute
  )
    return
  const last = store.rows<{ request: string }>("inbox", { group: run.focus, newest: true, limit: 2 })
  const asked = auth.inbox.get(prior.request)
  const original = asked && auth.inbox.source(asked)
  if (
    !original ||
    original.device !== turn.device ||
    original.room !== turn.room ||
    original.actor !== turn.actor
  )
    return
  if (
    !asked?.proof ||
    asked.revision !== prior.revision ||
    last[0]?.data.request !== run.id ||
    last[1]?.data.request !== prior.request
  )
    return
  if (
    turn.reply &&
    store.get(
      "sent-message",
      key(turn.actor, turn.source, turn.reply.venue, turn.reply.thread, turn.reply.message),
    ) !== prior.request
  )
    return
  if (prior.action === "room" && prior.command)
    return { name: text.replace(/^(?:in )?(?:the )?/, ""), text: prior.command }
  if (turn.room && turn.room !== prior.room) return
  if (prior.action === "level" || prior.action === "play") {
    const value = spokenLevel(text).match(/^(\d{1,3})\s*(?:percent|%)$/)
    if (value)
      return {
        room: prior.room,
        text: (prior.action === "level" ? "set volume to " : "play music at ") + value[1] + "%",
      }
    return
  }
  const choice = text.match(/^(?:the )?(tv|television|music|speaker)$/)
  if (!choice) return
  const player = /^(tv|television)$/.test(choice[1]) ? "tv" : "music"
  const reply =
    prior.action === "playing"
      ? "what is playing on the " + (player === "music" ? "speaker" : "tv")
      : prior.action === "raise" || prior.action === "lower"
        ? "turn the " + player + " " + (prior.action === "raise" ? "up" : "down")
        : prior.action + " the " + player
  return { room: prior.room, text: reply }
}
function identify(text: string, home: HomePort, current?: string, name?: string) {
  const named = home.rooms
    .filter((room) => (" " + text + " ").includes(" " + room.name.toLowerCase() + " "))
    .sort((a, b) => b.name.length - a.name.length)
    .filter(
      (r, i, all) =>
        !all
          .slice(0, i)
          .some((a) => (" " + a.name.toLowerCase() + " ").includes(" " + r.name.toLowerCase() + " ")),
    )
  if (named.length > 1) return
  const room = named[0] ?? home.rooms.find((r) => (name ? r.name.toLowerCase() === name : r.name === current))
  if (named[0]) {
    const tag = named[0].name.toLowerCase()
    text = text
      .replace("in the " + tag + " at ", "at ")
      .replace("in " + tag + " at ", "at ")
      .replace(tag, "")
      .replace(/\s+/g, " ")
      .trim()
  }
  text = text
    .replace(/\b(?:in |for )?(?:the )?here\b/g, "")
    .replace(/ (?:in|for)(?: the)?$/, "")
    .replace(/\s+/g, " ")
    .trim()
  text = text
    .replace(/^turn (down|up) (?:the )?(music|tv)$/, "turn the $2 $1")
    .replace(/^(?:lower|reduce) (?:the )?music volume$/, "turn the music down")
    .replace(/^(?:lower|reduce) (?:the )?volume$/, "volume down")
    .replace(/^make (?:the )?(music|tv) (?:a little |a bit )?quieter$/, "turn the $1 down")
    .replace(/^shut off /, "turn off ")
  text = spokenLevel(text)
  const change = text.match(
    /^(?:turn |switch )?(?:(on|off) )?(?:the )?(lights?|tv|television)(?: (on|off))?$/,
  )
  const status = /^is (?:the )?(?:tv|television) (?:still )?on$/.test(text)
  const watching = /^what (?:am i|are we) watching$/.test(text)
  const volume = text.match(
    /^(?:a (?:little|bit) )?(quieter|louder|volume down|volume up|turn (?:it|the music|the tv) (?:down|up)|quiet the music)$/,
  )
  const transport = mediaRequest(text)
  const mix = text.match(
    /^(?:play|start) (?:my |the )?(.{1,75}?) playlist(?: at (\d{1,3})\s*(?:percent|%))?$/,
  )
  const selectedMix = mix && mix[1] !== "usual" ? mix : undefined
  const exact = text.match(
    /^(?:set |change |turn )?(?:the )?(?:music |speaker )?volume (?:to |at )?(?:(\d{1,3})\s*(?:percent|%)|(?:my |the )?usual(?: level)?)$/,
  )
  const play = text.match(
    /^(?:play |start )(?:my |the )?(usual )?(?:music|playlist)(?: at (?:(\d{1,3})\s*(?:percent|%)|(?:the |my )?(usual) volume))?$/,
  )
  const dinner = /^dinner lights(?: and (?:my |the )?(?:music|playlist))?$/.test(text)
  if (
    !(change && (change[1] || change[3])) &&
    !status &&
    !watching &&
    !volume &&
    !exact &&
    !transport &&
    !selectedMix &&
    !play &&
    !dinner
  )
    return

  const lighting = !!change?.[2].startsWith("light") || dinner
  const sound = !!(volume || exact || play || transport || selectedMix || (dinner && text.includes(" and ")))
  const screen = !!(status || watching || (change && !lighting))
  const domains = [...(lighting ? ["lights"] : []), ...(screen || sound ? ["media"] : [])]
  return {
    room,
    text,
    change,
    status,
    watching,
    volume,
    transport,
    selectedMix,
    exact,
    play,
    dinner,
    domains,
  }
}
export function homeCommand(text: string, home: HomePort, current?: string) {
  return identify(normalize(text), home, current)
}
export async function homeTurn(
  run: Run,
  turn: Turn,
  fence: Busy,
  home: HomePort,
  auth: Authority,
  signal: AbortSignal,
  learned?: LearnedVolume,
  part = "",
): Promise<Outcome | undefined> {
  let text = normalize(run.text)
  const clarified = clarification(run, turn, auth, text)
  if (clarified?.name && !home.rooms.some((r) => r.name.toLowerCase() === clarified.name)) return
  text = clarified?.text ?? text
  const request = identify(text, home, clarified?.room ?? turn.room, clarified?.name)
  if (!request) return
  const { room, change, status, watching, volume, transport, selectedMix, exact, play, dinner } = request
  text = request.text
  if (!room) {
    const now = auth.inbox.store.clock.now()
    auth.inbox.store.put(
      "room-choice",
      run.focus,
      {
        request: run.id,
        revision: run.revision,
        at: now,
        session: run.session,
        room: "",
        action: "room",
        command: text,
      },
      { due: now + 2 * minute },
    )
    return { text: "Which room?", failed: true }
  }
  const ask = (action: Choice["action"], text: string) => {
    const { store } = auth.inbox,
      at = store.clock.now()
    store.put(
      "room-choice",
      run.focus,
      { request: run.id, revision: run.revision, at, session: run.session, room: room.name, action },
      { due: at + 2 * minute },
    )
    return { text, failed: true }
  }
  const read = (id: string) => bounded(1500, (s) => home.read(id, s), signal)
  if (transport) return controlMedia(transport, room, read, run, turn, fence, auth, home, signal, ask, part)
  const mixItem = selectedMix && room.mixes?.find((m) => m.name.toLowerCase() === selectedMix[1])
  if (selectedMix && !mixItem)
    return { text: "I don’t have that playlist mapped in the " + room.name.toLowerCase() + ".", failed: true }
  if (status || watching) {
    if (!room.tv) return { text: "I don’t have a TV mapped in that room.", failed: true }
    const current = await read(room.tv)
    if (status) return { text: current.on ? "Yes, it’s on." : "No, it’s off." }
    return current.on && current.title
      ? { text: current.title, private: true }
      : { text: "I can’t see an active title on that screen.", failed: true }
  }
  const ops: Operation[] = []
  const add = (action: string, target: string | undefined, args: Record<string, unknown>) => {
    requireThat(target, "missing-capability")
    ops.push({ capability: "device", action, target, args })
  }
  let response = ""
  if (change) {
    const on = (change[1] ?? change[3]) === "on"
    requireThat(!change[1] || !change[3] || change[1] === change[3], "conflict")
    const lights = change[2].startsWith("light")
    if (lights) for (const light of room.lights) add("light", light, { on })
    else add("tv", room.tv, { on })
    response = room.name + " " + (lights ? "lights" : "TV") + " " + (on ? "on." : "off.")
  }
  const profile = room.listening
  const context = dinner ? profile?.dinner : profile?.music
  const explicit = exact?.[1] ?? play?.[2] ?? selectedMix?.[2]
  const requested = !!(exact || play?.[3])
  const seeking = explicit === undefined && (requested || !!play?.[1] || (dinner && text.includes(" and ")))
  if (explicit !== undefined || seeking) {
    requireThat(room.player, "missing-capability")
    const store = auth.inbox.store
    const ref = key(fence.request, fence.revision, "listening" + part)
    let selected = store.get<{ level?: number; basis: string[] }>("device-target", ref)
    if (!selected) {
      const suggested = seeking && context && learned ? learned(context) : undefined
      const pct = suggested?.value.match(/^([1-9]\d?|100)%$/)
      const level =
        explicit !== undefined
          ? Number(explicit) / 100
          : pct && profile && suggested?.basis.length && Number(pct[1]) / 100 <= profile.ceiling
            ? Number(pct[1]) / 100
            : undefined
      requireThat(level === undefined || (level >= 0 && level <= 1 && (!(play || selectedMix) || level > 0)))
      selected = { level, basis: explicit === undefined && level !== undefined ? suggested!.basis : [] }
      store.add("device-target", ref, selected, { group: run.id })
    }
    if (selected.level === undefined && requested)
      return ask(
        play ? "play" : "level",
        "I don’t have a verified usual volume for that room yet. What percentage?",
      )
    if (selected.level !== undefined) {
      add("volume", room.player, { volume: selected.level })
      response = room.name + " volume at " + Math.round(selected.level * 100) + "%."
    }
  }
  if (volume) {
    const onTV = text.includes("the tv"),
      player = onTV ? room.tv : room.player
    requireThat(player, "missing-capability")
    // Compute a relative adjustment once. On restart reuse the exact absolute
    // target, even if the level has since changed.
    const id = key(fence.request, fence.revision, "volume" + part)
    const store = auth.inbox.store
    let target = store.get<number>("device-target", id)
    if (target === undefined) {
      const [speaker, tv] = await Promise.all([
        read(player),
        !onTV && room.tv && !text.includes("music") ? read(room.tv) : undefined,
      ])
      if (tv?.playing && speaker.playing)
        return ask(/up|louder/.test(volume[1]) ? "raise" : "lower", "The TV or the music?")
      const active = tv?.playing ? room.tv! : player
      const { volume: level } = tv?.playing ? tv : speaker
      requireThat(level !== undefined && level >= 0 && level <= 1, "unavailable")
      store.add("device-player", id, active, { group: run.id })
      const up = /up|louder/.test(volume[1])
      target = Math.min(1, Math.max(0, Math.round((level + (room.step ?? 0.05) * (up ? 1 : -1)) * 100) / 100))
      store.add("device-target", id, target, { group: run.id })
    }
    add("volume", store.get<string>("device-player", id) ?? player, { volume: target })
    response = room.name + " volume at " + Math.round(target * 100) + "%."
  }
  if (dinner) {
    add("scene", room.dinner, { scene: "dinner" })
    response = "Dinner lights on."
  }
  if (play || mixItem || (dinner && text.includes(" and "))) {
    const playlist = mixItem?.id ?? room.playlist
    requireThat(playlist, "missing-capability")
    add("play", room.player, { playlist })
    response = dinner
      ? "Dinner lights on and music playing."
      : "Music’s playing in the " + room.name.toLowerCase() + "."
  }
  requireThat(ops.length, "missing-capability")
  const apply = async (op: Operation, i: number) => {
    const grant = auth.issue(run, op, "standing", run.current)
    return auth.execute(fence, op, grant, home, signal, "device-" + i)
  }
  // Confirm a requested listening level before starting audio. Lighting and
  // unrelated controls stay independent. Never race two writes to one player.
  const level = ops.find((op) => op.action === "volume")
  const effects = await Promise.all(ops.filter((op) => !level || op.action !== "play").map(apply))
  if (level && ops.at(-1)?.action === "play") {
    if (effects.find((e) => e.scope.action === "volume")?.state !== "verified")
      return { text: "I couldn’t verify the volume, so I held the music.", failed: true }
    effects.push(await apply(ops.at(-1)!, ops.length - 1))
  }
  const verified = effects.filter((e) => e.state === "verified")
  if (verified.length !== effects.length) {
    const missing = effects
      .filter((e) => e.state !== "verified")
      .map((e) => e.scope.action)
      .join(", ")
    return {
      text:
        (verified.length ? verified.length + " of " + effects.length + " changes confirmed. " : "") +
        "I couldn’t verify " +
        missing +
        " in the " +
        room.name.toLowerCase() +
        ".",
      failed: true,
    }
  }
  return { text: response, evidence: verified.map((e) => e.proof!.ref) }
}
