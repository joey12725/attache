import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as pause } from "node:timers/promises"
import { z } from "zod"
import type { Brief } from "../../spec/contracts.ts"
import type { Store } from "../core/store.ts"
import { dateAt, failure, iso, key, minute, Mutex, requireThat, sha, zoned } from "../core/util.ts"
import type { AlarmPort, AlarmRequest } from "../ops/wakes.ts"
import type { TV } from "../reports/output.ts"
import type { Narrator } from "../reports/recording.ts"
import type { ShowWriter } from "../reports/script.ts"
import { renderVideo } from "../reports/video.ts"
import { Http, readBytes } from "./http.ts"

const state = z.object({
  entity_id: z.string(),
  state: z.string(),
  last_updated: z.string(),
  attributes: z.record(z.string(), z.unknown()),
})
async function read(api: Http, entity: string, signal: AbortSignal) {
  const value = await api.json("api/states/" + entity, { signal }, state)
  requireThat(
    value.entity_id === entity &&
      !["unknown", "unavailable"].includes(value.state) &&
      Number.isFinite(Date.parse(value.last_updated)),
    "unavailable",
  )
  return value
}
async function service(
  api: Http,
  name: string,
  body: object,
  signal: AbortSignal,
  beforeDispatch?: (s: AbortSignal) => Promise<void>,
) {
  const r = await api.request("api/services/" + name, { body, signal, beforeDispatch })
  await r.body?.cancel()
}

// The Home Assistant entities and scripts the alarm uses. The defaults are
// examples; an installation names its own in its site config. A slot helper
// `input_boolean.<name>` stands for the pair input_boolean.<name>_enabled and
// input_datetime.<name>_at.
export type AlarmEntities = {
  // Gentle or normal wake mode.
  modeEntity: string
  // Sets the one-off wake: called with { alarm_at } as an ISO instant.
  applyScript: string
  // Sets the separate sound-alarm slot: called with { alarm_at } as local time.
  soundSetScript: string
  // Plays the sound alarm now, the fallback when the morning video fails.
  soundPlayScript: string
  // The file name the sound alarm plays, to recognise it on the player.
  soundFile: string
  oneOffHelper: string
  soundHelper: string
  // On while an alarm is ringing; a stopped or snoozed alarm turns it off.
  activeHelper: string
}
export const defaultAlarmEntities: AlarmEntities = {
  modeEntity: "select.assistant_alarm_mode",
  applyScript: "script.assistant_apply_alarm",
  soundSetScript: "script.alarm_sound_set",
  soundPlayScript: "script.alarm_sound_play",
  soundFile: "alarm.mp3",
  oneOffHelper: "input_boolean.morning_alarm_one_off",
  soundHelper: "input_boolean.alarm_sound",
  activeHelper: "input_boolean.assistant_alarm_active",
}
const entity = (domain: string) => new RegExp("^" + domain + "\\.[a-z0-9_]{1,80}$")
const serviceOf = (script: string) => script.replace(/^script\./, "script/")
const helperBase = (helper: string) => helper.replace(/^input_boolean\./, "")

// The HA package has one one-off wake and a separate sound-alarm slot. Never
// cancel or silently overwrite a different wake. No direct writes to date markers.
export class HomeAssistantAlarm implements AlarmPort {
  api: Http
  store: Store
  zone: string
  player: string
  entities: AlarmEntities
  lock = new Mutex()
  constructor(api: Http, store: Store, zone: string, player: string, entities: Partial<AlarmEntities> = {}) {
    requireThat(/^media_player\.[\w]+$/.test(player))
    const e = { ...defaultAlarmEntities, ...entities }
    requireThat(
      entity("select").test(e.modeEntity) &&
        [e.applyScript, e.soundSetScript, e.soundPlayScript].every((s) => entity("script").test(s)) &&
        [e.oneOffHelper, e.soundHelper, e.activeHelper].every((h) => entity("input_boolean").test(h)) &&
        /^[\w.-]{1,120}$/.test(e.soundFile),
      "bad-input",
    )
    this.api = api
    this.store = store
    this.zone = zone
    this.player = player
    this.entities = e
  }
  async slot(second: boolean, signal: AbortSignal) {
    const base = helperBase(second ? this.entities.soundHelper : this.entities.oneOffHelper)
    const [enabled, instant] = await Promise.all([
      read(this.api, "input_boolean." + base + "_enabled", signal),
      read(this.api, "input_datetime." + base + "_at", signal),
    ])
    const at = Number(instant.attributes.timestamp) * 1000
    requireThat(["on", "off"].includes(enabled.state) && Number.isSafeInteger(at), "partial")
    return { enabled: enabled.state === "on", at, base }
  }
  async inspectTime(id: string, signal: AbortSignal) {
    const a = this.store.get<AlarmRequest>("alarm-submitted", id)
    if (!a) return
    const status = await this.slot(a.second, signal)
    if (!status.enabled || a.at !== status.at) return
    return a
  }
  async inspect(id: string, signal: AbortSignal) {
    const a = await this.inspectTime(id, signal)
    if (a?.gentle && (await read(this.api, this.entities.modeEntity, signal)).state !== "Gentle") return
    return a
  }
  async schedule(a: AlarmRequest, signal: AbortSignal, replace?: AlarmRequest) {
    return this.lock.with("clock", async () => {
      const now = this.store.clock.now()
      requireThat(
        a.zone === this.zone &&
          a.at > now + minute &&
          a.device === "clock" &&
          a.at % 1000 === 0 &&
          !(a.second && a.gentle),
        "bad-input",
      )
      const old = this.store.get<AlarmRequest>("alarm-submitted", a.id)
      requireThat(!old || key(old) === key(a), "conflict")
      const slot = await this.slot(a.second, signal)
      if (replace)
        requireThat(
          !a.second &&
            !replace.second &&
            replace.zone === a.zone &&
            replace.device === a.device &&
            replace.at > now &&
            key(replace) === key(this.store.get("alarm-submitted", replace.id)) &&
            slot.enabled &&
            (slot.at === replace.at || (!!old && slot.at === a.at)),
          "conflict",
        )
      else requireThat(!slot.enabled || slot.at <= now || slot.at === a.at, "conflict")
      if (!old) {
        const mark = () =>
          requireThat(
            this.store.add("alarm-submitted", a.id, a, { due: a.at + 24 * 60 * minute }),
            "conflict",
          )
        if (!slot.enabled || slot.at !== a.at) {
          const time = zoned(a.at, this.zone)
          const alarm_at = a.second
            ? time.toPlainDateTime().toString({ smallestUnit: "second" }).replace("T", " ")
            : iso(a.at)
          try {
            await service(
              this.api,
              serviceOf(a.second ? this.entities.soundSetScript : this.entities.applyScript),
              { alarm_at },
              signal,
              async (s) => {
                // Login and any prior reads may have taken time. Never clear the
                // first wake to make room for its correction.
                const live = await this.slot(a.second, s)
                requireThat(
                  key(live) === key(slot) &&
                    a.at > this.store.clock.now() + minute &&
                    (!replace || replace.at > this.store.clock.now()),
                  "conflict",
                )
                s.throwIfAborted()
                mark()
              },
            )
          } catch (error) {
            // A lost response can leave the clock set but the requested
            // mode unfinished. Continue only after a matching submission.
            if (!a.gentle || signal.aborted || key(this.store.get("alarm-submitted", a.id)) !== key(a))
              throw error
          }
        } else mark()
      }
      const applied = await this.slot(a.second, signal)
      requireThat(applied.enabled && applied.at === a.at, "unknown")
      const mode = a.gentle ? await read(this.api, this.entities.modeEntity, signal) : undefined
      if (mode && mode.state !== "Gentle" && !this.store.get("alarm-mode", a.id))
        await service(
          this.api,
          "select/select_option",
          { entity_id: this.entities.modeEntity, option: "Gentle" },
          signal,
          async (s) => {
            requireThat(
              key(await read(this.api, this.entities.modeEntity, s)) === key(mode) &&
                key(await this.slot(a.second, s)) === key(applied) &&
                a.at > this.store.clock.now(),
              "conflict",
            )
            s.throwIfAborted()
            requireThat(
              this.store.add("alarm-mode", a.id, a.at, { due: a.at + 24 * 60 * minute }),
              "conflict",
            )
          },
        )
      requireThat(await this.inspect(a.id, signal), "unknown")
    })
  }
  async cancel(id: string, signal: AbortSignal) {
    return this.lock.with("clock", async () => {
      const a = this.store.get<AlarmRequest>("alarm-submitted", id)
      requireThat(a, "auth")
      const state = await this.slot(a.second, signal)
      if (!state.enabled) return
      requireThat(state.at === a.at && a.at > this.store.clock.now(), "conflict")
      try {
        await service(
          this.api,
          "input_boolean/turn_off",
          { entity_id: "input_boolean." + state.base + "_enabled" },
          signal,
          async (s) => {
            requireThat(
              key(await this.slot(a.second, s)) === key(state) && a.at > this.store.clock.now(),
              "conflict",
            )
          },
        )
      } catch (error) {
        if (signal.aborted || (await this.slot(a.second, signal)).enabled) throw error
      }
      requireThat(!(await this.slot(a.second, signal)).enabled, "unknown")
    })
  }
  async fallback(date: string, signal: AbortSignal) {
    const now = this.store.clock.now()
    requireThat(date === dateAt(now, this.zone), "expired")
    const alarm = key("alarm-sound", date)
    // A stopped or snoozed alarm must not be restarted by a failed video.
    const active = await read(this.api, this.entities.activeHelper, signal)
    requireThat(active.state === "on", "cancelled")
    const isPlaying = async () => {
      const r = await read(this.api, this.player, signal)
      return (
        r.state === "playing" &&
        String(r.attributes.media_content_id).endsWith("/" + this.entities.soundFile) &&
        Number(r.attributes.volume_level) > 0 &&
        r.attributes.is_volume_muted !== true
      )
    }
    if (!(await isPlaying()) && this.store.add("clock-fallback", alarm, { at: now }))
      await service(this.api, serviceOf(this.entities.soundPlayScript), {}, signal)
    for (let i = 0; i < 8; i++) {
      if (await isPlaying()) return { date, alarm, ringing: true }
      await pause(150, undefined, { signal })
    }
    return { date, alarm, ringing: false }
  }
}
type Stage = {
  id: string
  file: string
  size: number
  sha: string
  digest: string
  seconds: number
  target: string
  audience: "owner"
  cards: number
  title: string
  at: number
}
const local = "media-source://media_source/local"
export type TVSettings = {
  owner?: string
  target: string
  root: string
  narrator: (date: string) => Narrator
  // Writes the show script with native audio tags. Optional: without it the
  // fixed pose mapping performs the approved card text.
  writer?: ShowWriter
  character?: string
  render?: typeof renderVideo
  armed: (signal: AbortSignal) => Promise<boolean>
  // The Home Assistant script that plays a staged video on a TV.
  playScript?: string
}
export class Launcher implements TV {
  api: Http
  store: Store
  clock: HomeAssistantAlarm
  config: TVSettings
  constructor(api: Http, store: Store, clock: HomeAssistantAlarm, config: TVSettings) {
    requireThat(/^[a-z][a-z0-9_]{0,60}$/.test(config.target))
    requireThat(!config.playScript || entity("script").test(config.playScript), "bad-input")
    this.api = api
    this.store = store
    this.clock = clock
    this.config = config
  }
  async prepare(brief: Brief, links: string[], signal: AbortSignal) {
    requireThat(
      /^[a-f0-9]{32}$/.test(brief.id) &&
        links.length === brief.items.length &&
        brief.date === dateAt(this.store.clock.now(), this.clock.zone),
      "bad-input",
    )
    const digest = sha(JSON.stringify(brief)),
      output = join(this.config.root, "reports", "show", brief.date, digest)
    const rendered = await (this.config.render ?? renderVideo)(brief, {
      links,
      output,
      narrator: this.config.narrator(brief.date),
      writer: this.config.writer,
      character: this.config.character,
      owner: this.config.owner,
      signal,
    })
    const bytes = await readFile(rendered.path, { signal })
    requireThat(
      rendered.hash === sha(bytes) &&
        bytes.length > 64 &&
        bytes.length < 10_000_000 &&
        rendered.timeline.length === links.length,
      "partial",
    )
    const at = this.store.clock.now()
    const file = "tvl-" + Math.floor(at / 1000) + "-morning-" + rendered.hash.slice(0, 16) + ".mp4"
    const stage: Stage = {
      id: brief.id,
      digest,
      file,
      size: bytes.length,
      sha: rendered.hash,
      at,
      seconds: rendered.length,
      target: this.config.target,
      audience: "owner",
      cards: links.length,
      title: "Morning · " + brief.date + " · " + digest.slice(0, 10),
    }
    const data = new FormData()
    data.append("media_content_id", local + "/.")
    data.append("file", new Blob([new Uint8Array(bytes)], { type: "video/mp4" }), file)
    this.store.put("tv-stage", stage.id, stage, { due: at + 24 * 60 * minute })
    const r = await this.api.json(
      "api/media_source/local_source/upload",
      { body: data, signal },
      z.object({ media_content_id: z.string() }),
    )
    requireThat(r.media_content_id.replace("/./", "/") === local + "/" + file, "partial")
  }
  async inspect(id: string, signal: AbortSignal) {
    const s = this.store.get<Stage>("tv-stage", id)
    if (!s || s.target !== this.config.target) return
    const response = await this.api.request("media/local/" + s.file, { signal }).catch((e) => {
      if (failure(e) === "missing-capability") return
      throw e
    })
    if (!response) return
    const bytes = await readBytes(response, s.size)
    if (bytes.length !== s.size || sha(bytes) !== s.sha) return
    return {
      id,
      digest: s.digest,
      cards: s.cards,
      target: s.target,
      audience: s.audience,
      video: true,
      audio: true,
    }
  }
  async play(id: string, request: string, signal: AbortSignal) {
    const stage = this.store.get<Stage>("tv-stage", id)
    requireThat(stage && stage.target === this.config.target && (await this.config.armed(signal)), "auth")
    const previous = this.store.get<string>("tv-submitted", request)
    if (previous) {
      requireThat(previous === stage.sha, "conflict")
      return
    }
    this.store.add("tv-submitted", request, stage.sha)
    await service(
      this.api,
      serviceOf(this.config.playScript ?? "script.tv_launcher_play_media"),
      {
        room: stage.target,
        media: { media_content_id: local + "/" + stage.file },
        title: stage.title,
        cleanup: true,
      },
      signal,
    )
  }
  async observe(target: string, signal: AbortSignal) {
    requireThat(target === this.config.target, "auth")
    const r = await read(this.api, "sensor.tv_launcher_" + target, signal),
      a = r.attributes
    const stage = this.store
      .rows<Stage>("tv-stage", { newest: true, limit: 3 })
      .find((x) => x.data.title === a.media_title && x.data.target === target)?.data
    const position = Number(a.media_position)
    const moving =
      r.state === "media" &&
      a.media_state === "playing" &&
      a.media_kind === "video" &&
      Number(a.media_video_frames) > 0 &&
      !!stage &&
      Math.abs(Number(a.media_duration) - stage.seconds) < 3 &&
      Number.isFinite(position) &&
      position >= 0
    return {
      target,
      id: stage?.id ?? "",
      state: moving
        ? ("playing" as const)
        : a.media_state === "error"
          ? ("stopped" as const)
          : ("unknown" as const),
      at: Date.parse(r.last_updated),
      position,
      frames: Number(a.media_video_frames),
    }
  }
  async progress(id: string, signal: AbortSignal) {
    let first: Awaited<ReturnType<Launcher["observe"]>> | undefined
    for (;;) {
      requireThat(await this.config.armed(signal), "cancelled")
      const r = await this.observe(this.config.target, signal)
      if (r.id === id && r.state === "stopped") throw Error("Playback failed")
      if (
        r.id === id &&
        r.state === "playing" &&
        r.at <= this.store.clock.now() + 5000 &&
        r.at >= this.store.clock.now() - 20000
      ) {
        if (!first) first = r
        else if (r.at > first.at && r.position > first.position && r.frames > first.frames)
          return [first, r] as const
      }
      await pause(1250, undefined, { signal })
    }
  }
  fallback(date: string, signal: AbortSignal) {
    return this.clock.fallback(date, signal)
  }
}
