import { z } from "zod"
import { setTimeout as delay } from "node:timers/promises"
import type { Grant } from "../core/types.ts"
import type { Operation } from "../work/authority.ts"
import type { Store } from "../core/store.ts"
import { requireThat } from "../core/util.ts"
import { matchesControl, mediaIdentity } from "../surfaces/playback.ts"
import { verifyDevice, type DeviceState, type HomePort, type Room } from "../surfaces/home.ts"
import { Http } from "./http.ts"

const entity = /^(?:light|media_player|switch|scene)\.[a-z0-9_]+$/
const state = z.object({
  entity_id: z.string(),
  state: z.string(),
  last_updated: z.string(),
  attributes: z.object({
    volume_level: z.number().min(0).max(1).nullish(),
    media_title: z.string().nullish(),
    media_artist: z.string().nullish(),
    media_content_id: z.string().nullish(),
    media_position: z.number().nonnegative().nullish(),
    media_position_updated_at: z.string().nullish(),
    is_volume_muted: z.boolean().nullish(),
  }),
})
export class HomeAssistant implements HomePort {
  api: Http
  store: Store
  rooms: Room[]
  whitelist: Set<string>
  constructor(api: Http, store: Store, rooms: Room[]) {
    this.api = api
    this.store = store
    this.rooms = rooms
    const entities = rooms
      .flatMap((r) => [...r.lights, r.tv, r.player, r.dinner])
      .filter((x): x is string => !!x)
    this.whitelist = new Set(entities)
    requireThat(
      entities.every((x) => entity.test(x)) &&
        entities.length === this.whitelist.size &&
        new Set(rooms.map((r) => r.name.toLowerCase())).size === rooms.length,
      "bad-input",
    )
  }
  async read(id: string, signal: AbortSignal): Promise<DeviceState> {
    requireThat(this.whitelist.has(id), "auth")
    const r = await this.api.json("api/states/" + id, { signal }, state)
    requireThat(r.entity_id === id && !["unknown", "unavailable"].includes(r.state), "unavailable")
    const a = r.attributes
    requireThat(Number.isFinite(Date.parse(r.last_updated)), "partial")
    return {
      paused: r.state === "paused",
      artist: a.media_artist ?? undefined,
      muted: a.is_volume_muted ?? undefined,
      on: !["off", "standby"].includes(r.state),
      playing: r.state === "playing",
      title: a.media_title ?? undefined,
      position: a.media_position ?? undefined,
      volume: a.is_volume_muted ? 0 : (a.volume_level ?? undefined),
      playlist: a.media_content_id ?? undefined,
      at: Date.parse(r.last_updated),
      scene: id.startsWith("scene.") ? "dinner" : undefined,
    }
  }
  async commit(id: string, op: Operation, grant: Grant, signal: AbortSignal, eligible?: () => boolean) {
    const domain = op.target.split(".")[0]
    requireThat(this.whitelist.has(op.target) && op.capability === "device", "auth")
    if (op.action === "tv") {
      const known = await this.read(op.target, signal)
      if (known.on === op.args.on) return
    }
    const body: Record<string, unknown> = { entity_id: op.target }
    let action
    if (["light", "tv"].includes(op.action)) action = op.args.on ? "turn_on" : "turn_off"
    if (op.action === "volume") {
      action = "volume_set"
      body.volume_level = op.args.volume
    }
    if (["pause", "resume", "previous", "skip", "mute", "unmute"].includes(op.action)) {
      requireThat(
        domain === "media_player" && matchesControl(op, await this.read(op.target, signal)),
        "conflict",
      )
      if (op.action === "mute" || op.action === "unmute") {
        action = "volume_mute"
        body.is_volume_muted = op.action === "mute"
      } else
        action =
          op.action === "pause"
            ? "media_pause"
            : op.action === "resume"
              ? "media_play"
              : op.action === "skip"
                ? "media_next_track"
                : "media_previous_track"
    }
    if (op.action === "scene") action = "turn_on"
    if (op.action === "play") {
      const room = this.rooms.find((r) => r.player === op.target)
      requireThat(
        room &&
          op.args.playlist &&
          (room.playlist === op.args.playlist || room.mixes?.some((m) => m.id === op.args.playlist)),
        "auth",
      )
      action = "play_media"
      body.media_content_type = "playlist"
      body.media_content_id = op.args.playlist
    }
    requireThat(action, "missing-capability")
    signal.throwIfAborted()
    const r = await this.api.request("api/services/" + domain + "/" + action, {
      signal,
      body,
      eligible: () => {
        const at = this.store.clock.now()
        requireThat(
          eligible?.() !== false &&
            !grant.revokedAt &&
            (!grant.expiresAt || Date.parse(grant.expiresAt) > at),
          "expired",
        )
        requireThat(this.store.add("ha-submit", id, { at }), "unknown")
        return true
      },
    })
    await r.body?.cancel()
  }
  async reconcile(id: string, op: Operation, signal: AbortSignal) {
    const attempt = this.store.get<{ at: number }>("ha-submit", id)
    if (!attempt && op.action !== "tv") return "absent" as const
    let first = await this.read(op.target, signal)
    let after = first
    const movement = ["play", "resume", "skip", "previous"].includes(op.action)
    for (let n = 0; n <= 7; n++) {
      if (movement && mediaIdentity(first) !== mediaIdentity(after)) first = after
      const proof = verifyDevice(id, op, first, after)
      if (proof !== "unknown" && (op.action !== "scene" || (attempt && after.at >= attempt.at))) return proof
      if (n === 7) break
      await delay(movement ? 250 : 50, undefined, { signal })
      after = await this.read(op.target, signal)
    }
    return "unknown" as const
  }
}
