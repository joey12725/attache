import { z } from "zod"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { atomic } from "../core/files.ts"
import type { Store } from "../core/store.ts"
import { bounded, dateAt, Fault, failure, key, requireThat, sensitive, sha } from "../core/util.ts"
import { liveNarration } from "./gpt-live.ts"
import { type Narrator, type NarrationReceipt, type Take, approvedTake } from "../reports/recording.ts"
import { alignToClip, stripTags, submission, untagged } from "../reports/expression.ts"
import { delivery, instructions } from "../reports/delivery.ts"
import type { Timings } from "../reports/presentation.ts"
import { Http, readBytes } from "./http.ts"

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/)
// The proxy's GPT-Live voices take direction in words. With direct on (the
// default) each segment's audio tags become delivery notes in the session
// instructions; the spoken words stay the approved clip.
const proxyLink = z
  .object({ via: z.literal("cli-proxy"), voice: id, direct: z.boolean().default(true) })
  .strict()
// By default the paid voice names a model family and the release comes from
// the account's own model list at run time. An owner profile may instead pin
// the model it chose; then the list is never read. Code and generic defaults
// never name a release.
const licensedLink = z
  .object({
    via: z.literal("elevenlabs"),
    voice: id,
    family: z.enum(["expressive", "general"]).default("expressive"),
    model: z
      .string()
      .regex(/^eleven_[a-z0-9_]{1,60}$/)
      .optional(),
    settings: z
      .object({ stability: z.number().min(0).max(1), similarity: z.number().min(0).max(1) })
      .strict()
      .optional(),
    // Send neighbouring segments as previous_text and next_text.
    context: z.boolean().default(true),
    tags: z.boolean().default(true),
    licensed: z.literal(true),
    maxDailyCharacters: z.int().min(1).max(50_000),
  })
  .strict()
const link = z.discriminatedUnion("via", [proxyLink, licensedLink])
export type VoiceLink = z.infer<typeof link>
// Either one link or an ordered chain. The first usable link voices the
// whole edition. A later link is a fallback, never a second voice.
export const studioVoice = z
  .union([z.object({ chain: z.array(link).min(1).max(2) }).strict(), link.transform((x) => ({ chain: [x] }))])
  .refine(
    (n) => new Set(n.chain.map((x) => x.via)).size === n.chain.length,
    "Each voice service appears once.",
  )
export type StudioVoice = z.infer<typeof studioVoice>
export const paidNarration = (n: StudioVoice) => n.chain.some((x) => x.via === "elevenlabs")
export const proxyNarration = (n: StudioVoice) => n.chain.some((x) => x.via === "cli-proxy")

type Config = {
  root: string
  zone: string
  date: string
  store: Store
  choice: StudioVoice
  realtime?: {
    base: string
    model?: string
    transcription?: string
    credential: (signal: AbortSignal) => Promise<string>
    fetcher?: typeof fetch
    stun?: boolean
  }
  licensed?: Http
  eligible: (via: VoiceLink["via"]) => void
  // Delay before the single retry of a rejected paid request.
  pause?: (ms: number, signal: AbortSignal) => Promise<void>
}
// units: characters submitted, reserved against the daily budget. billed:
// the service's own reported cost, when it states one.
type TakeReceipt = { units: number; billed?: number; hash?: string; marks?: number[]; failed?: boolean }
const rate = 24000

// ---- Model discovery -------------------------------------------------------

const listing = z
  .object({
    model_id: z.string().max(80),
    can_do_text_to_speech: z.boolean().optional(),
    requires_alpha_access: z.boolean().optional(),
    maximum_text_length_per_request: z.number().int().positive().nullish(),
    languages: z.array(z.object({ language_id: z.string() }).loose()).nullish(),
  })
  .loose()
export type VoiceModel = {
  model: string
  versions: number[]
  // The prefix-free flagship line is the one documented for bracketed
  // audio tags. Prefixed lines (speed or language variants) are general.
  expressive: boolean
  realtime: boolean
  limit?: number
}
const shape = /^eleven_((?:[a-z]+_)*)v(0|[1-9]\d{0,3})((?:_(?:0|[1-9]\d{0,3}))*)((?:_[a-z]+)*)$/
const unstable = /(?:preview|alpha|beta|test|experimental|latest|snapshot|deprecated|legacy|internal|sts|ttv)/
const quick = /(?:^|_)(?:flash|turbo|conversational|realtime)(?:_|$)/
export function parseVoiceModel(row: z.infer<typeof listing>): VoiceModel | undefined {
  const m = shape.exec(row.model_id)
  if (!m || unstable.test(row.model_id) || row.can_do_text_to_speech === false || row.requires_alpha_access)
    return
  if (row.languages?.length && !row.languages.some((l) => l.language_id.toLowerCase() === "en")) return
  return {
    model: row.model_id,
    versions: [Number(m[2]), ...m[3].split("_").filter(Boolean).map(Number)],
    expressive: m[1] === "",
    realtime: quick.test(m[1] + m[4]),
    limit: row.maximum_text_length_per_request ?? undefined,
  }
}
const newer = (a: VoiceModel, b: VoiceModel) => {
  for (let i = 0; i < Math.max(a.versions.length, b.versions.length); i++) {
    const n = (a.versions[i] ?? 0) - (b.versions[i] ?? 0)
    if (n) return n
  }
  return 0
}
// Prefer the newest expressive release. Among equals, prefer a studio
// rendering over a realtime variant, then the plainest name. With no
// expressive release, take the newest general text-to-speech model.
export function chooseVoiceModel(rows: unknown, family: "expressive" | "general") {
  const parsed = z.array(listing).max(500).safeParse(rows)
  requireThat(parsed.success, "partial", "Invalid voice model list.")
  const models = parsed.data.map(parseVoiceModel).filter((x): x is VoiceModel => !!x)
  const order = (a: VoiceModel, b: VoiceModel) =>
    newer(b, a) ||
    Number(a.realtime) - Number(b.realtime) ||
    Number(b.expressive) - Number(a.expressive) ||
    a.model.length - b.model.length ||
    a.model.localeCompare(b.model)
  const expressive = models.filter((x) => x.expressive).sort(order)
  const best = (family === "expressive" && expressive[0]) || models.sort(order)[0]
  requireThat(best, "missing-capability", "No text-to-speech model is available.")
  return best
}
// Remember the best release seen per family. A reboot, cache loss or a
// shortened list can never silently select something older.
export function rememberVoiceModel(store: Store, family: string, current: VoiceModel) {
  store.tx(() => {
    type Seen = { model: string; versions: number[]; expressive: boolean; realtime?: boolean }
    const prior = store.get<Seen>("voice-release", family)
    if (prior) {
      const order = newer(current, { ...prior, realtime: !!prior.realtime })
      // Older, no longer expressive, or a realtime variant standing in for
      // the studio release of the same version: all are downgrades.
      requireThat(
        order > 0 ||
          prior.model === current.model ||
          (order === 0 &&
            (current.expressive || !prior.expressive) &&
            (!current.realtime || !!prior.realtime)),
        "model-changed",
        "The voice model list lost a newer release. Refusing to downgrade.",
      )
      requireThat(current.expressive || !prior.expressive, "model-changed", "Refusing to downgrade.")
      if (prior.model === current.model) return
    }
    store.put("voice-release", family, {
      model: current.model,
      versions: current.versions,
      expressive: current.expressive,
      realtime: current.realtime,
    })
  })
}

// ---- Licensed speech -------------------------------------------------------

const timestamps = z.object({
  audio_base64: z.string().min(100),
  alignment: z.object({
    characters: z.array(z.string()),
    character_start_times_seconds: z.array(z.number().nonnegative()),
    character_end_times_seconds: z.array(z.number().nonnegative()),
  }),
})
type SpeechOptions = {
  settings?: { stability: number; similarity: number }
  previous?: string
  next?: string
}
async function licensedSpeech(
  http: Http,
  voice: string,
  model: string,
  clip: string,
  sent: ReturnType<typeof submission>,
  signal: AbortSignal,
  reserve: () => void,
  o: SpeechOptions = {},
) {
  const response = await http.request(
    "v1/text-to-speech/" + voice + "/with-timestamps?output_format=pcm_24000",
    {
      method: "POST",
      signal,
      body: {
        text: sent.text,
        model_id: model,
        apply_text_normalization: "auto",
        ...(o.settings
          ? { voice_settings: { stability: o.settings.stability, similarity_boost: o.settings.similarity } }
          : {}),
        ...(o.previous ? { previous_text: o.previous } : {}),
        ...(o.next ? { next_text: o.next } : {}),
      },
      beforeDispatch: async () => reserve(),
    },
  )
  // From here the request was accepted and billed. Any failure is final.
  const cost = Number(response.headers.get("character-cost"))
  const billed = Number.isSafeInteger(cost) && cost >= 0 ? cost : undefined
  const result = timestamps.safeParse(JSON.parse((await readBytes(response, 10_000_000)).toString("utf8")))
  requireThat(result.success, "partial")
  const { alignment, audio_base64 } = result.data
  const pcm = Buffer.from(audio_base64, "base64")
  const { characters, character_start_times_seconds: starts, character_end_times_seconds: ends } = alignment
  requireThat(
    audio_base64 === pcm.toString("base64") &&
      characters.length === starts.length &&
      starts.length === ends.length &&
      starts.every(
        (n, i) => n >= (starts[i - 1] ?? 0) && n <= ends[i] && ends[i] <= pcm.length / 2 / rate + 0.1,
      ),
    "partial",
  )
  // The alignment is the service's own account of the words it spoke. It
  // must map back to the approved words; a mismatch is a billed rejection.
  return { pcm, marks: alignToClip(clip, sent, characters, starts), billed }
}

function usable(pcm: Buffer) {
  requireThat(pcm.length % 2 === 0 && pcm.length >= rate * 0.2 && pcm.length <= rate * 2 * 95, "partial")
  let energy = 0
  for (let i = 0; i < pcm.length; i += 2) if (Math.abs(pcm.readInt16LE(i)) > 220) energy++
  requireThat(energy > rate * 0.025, "partial")
  return pcm
}
class Rejected extends Fault {}
const transient = (e: unknown) => e instanceof Rejected && ["quota", "unavailable"].includes(e.code)
// Never retry or reroute work that belongs to an aborted or expired run.
const final = (e: unknown, signal: AbortSignal) => signal.aborted || failure(e, "unknown") === "expired"

// A preparation never sends audio to a device. Realtime must return the
// approved words. Licensed takes must align to the original characters.
// Save the receipt before any re-render can submit another paid request.
//
// One edition, one voice. The first usable link in the chain voices every
// clip. If it fails part way, the whole edition moves to the next link and the
// edition receipt remembers that, so a rerender never returns to the first
// voice and never repeats a request whose result was lost.
export function studioNarrator(c: Config): Narrator {
  const { choice, store, date } = c
  const pause = c.pause ?? ((ms: number, signal: AbortSignal) => sleep(ms, undefined, { signal }))
  const linkIdentity = (l: VoiceLink) =>
    l.via === "cli-proxy"
      ? key("studio-live-v2", l.via, l.voice, l.direct, [c.realtime?.model, c.realtime?.base])
      : key(
          "studio-v3",
          l.via,
          l.voice,
          l.model ?? l.family,
          l.settings ?? null,
          l.tags,
          c.licensed?.base.href,
        )
  const identity = key("studio-chain", choice.chain.map(linkIdentity))
  const folder = join(c.root, "reports", "takes", date)
  const current = (signal: AbortSignal, via: VoiceLink["via"]) => {
    signal.throwIfAborted()
    requireThat(dateAt(store.clock.now(), c.zone) === date, "expired")
    c.eligible(via)
  }
  const cached = (id: string) => {
    const receipt = store.get<TakeReceipt>("studio-take", id)
    if (!receipt) return
    requireThat(!receipt.failed, "partial", "A paid narration request was rejected after billing.")
    requireThat(receipt.hash, "unknown", "A narration request is still unconfirmed.")
    const data = readFileSync(join(folder, id + ".pcm"))
    requireThat(sha(data) === receipt.hash, "conflict")
    return { pcm: usable(data), marks: receipt.marks }
  }
  const save = (id: string, units: number, pcm: Buffer, marks?: number[], billed?: number) => {
    const hash = atomic(join(folder, id + ".pcm"), usable(pcm))
    store.put(
      "studio-take",
      id,
      { units, hash, ...(billed !== undefined ? { billed } : {}), ...(marks ? { marks } : {}) },
      { group: date },
    )
  }

  // One GPT-Live call per segment. A reading that strays from the approved
  // words is discarded and tried again on a fresh call, at most three times.
  async function viaProxy(
    l: z.infer<typeof proxyLink>,
    clips: readonly string[],
    script: readonly string[] | undefined,
    signal: AbortSignal,
  ) {
    requireThat(c.realtime, "missing-capability", "No realtime voice is configured.")
    const realtime = c.realtime
    const directed = l.direct && !!script
    const out: { pcm: Buffer; marks?: number[] }[] = []
    for (let i = 0; i < clips.length; i++) {
      const text = clips[i]
      const direction = instructions(directed ? delivery(script![i]) : undefined)
      const id = key(linkIdentity(l), date, text, direction)
      let attempt = 0
      for (;;) {
        try {
          out.push(
            await bounded(
              60_000,
              async (s) => {
                current(s, l.via)
                const hit = cached(id)
                if (hit) return hit
                const take = await liveNarration({ ...realtime, voice: l.voice }, text, direction, s)
                current(s, l.via)
                save(id, 0, take.pcm)
                return { pcm: take.pcm }
              },
              signal,
            ),
          )
          break
        } catch (e) {
          if (
            final(e, signal) ||
            ++attempt >= 3 ||
            !["partial", "unavailable"].includes(failure(e, "unknown"))
          )
            throw e
        }
      }
    }
    return { takes: out, receipt: { provider: l.via, voice: l.voice, tags: false, directed } as const }
  }

  async function viaLicensed(
    l: z.infer<typeof licensedLink>,
    clips: readonly string[],
    script: readonly string[] | undefined,
    known: string | undefined,
    chosen: (model: string) => void,
    signal: AbortSignal,
  ) {
    requireThat(c.licensed, "missing-capability", "The licensed voice is not configured.")
    const http = c.licensed
    current(signal, l.via)
    // Reuse the release an edition already started with. Otherwise read the
    // account's current list and refuse anything older than seen before.
    let model: VoiceModel
    if (known) model = { model: known, versions: [], expressive: false, realtime: false }
    else if (l.model) {
      // The owner chose this model. Use it as is and pin it to the edition.
      model = { model: l.model, versions: [], expressive: l.tags, realtime: false }
      chosen(model.model)
    } else {
      const rows = await bounded(
        15_000,
        async (s) =>
          JSON.parse(
            (await readBytes(await http.request("v1/models", { signal: s }), 4_000_000)).toString("utf8"),
          ),
        signal,
      )
      model = chooseVoiceModel(rows, l.family)
      rememberVoiceModel(store, l.family, model)
      // Pin the release to this edition before the first paid request.
      chosen(model.model)
    }
    const remembered = store.get<{ model: string; expressive: boolean }>("voice-release", l.family)
    const expressive =
      l.tags &&
      !!script &&
      (!!l.model || model.expressive || (remembered?.model === model.model && remembered.expressive))
    const sent = clips.map((clip, i) => submission(clip, script?.[i], expressive))
    const ids = sent.map((s) => key(linkIdentity(l), model.model, date, s.text))
    // Audio tags are submitted text. Count them as billed characters.
    const units = sent.map((s) => [...s.text].length)
    requireThat(!model.limit || sent.every((s) => s.text.length <= model.limit!), "bad-input")
    // Check the whole edition fits before the first paid request. A show
    // must not run out of budget half way and switch voices.
    const spent = () =>
      store.rows<TakeReceipt>("studio-take", { group: date }).reduce((sum, row) => sum + row.data.units, 0)
    const pending = units.reduce((sum, n, i) => sum + (store.get("studio-take", ids[i]) ? 0 : n), 0)
    requireThat(
      spent() + pending <= l.maxDailyCharacters,
      "quota",
      "The daily narration budget is exhausted.",
    )
    const out: { pcm: Buffer; marks?: number[] }[] = []
    // Segments whose context was refused as invalid. They retry once without it.
    const plainRetry = new Set<number>()
    for (let i = 0; i < clips.length; i++) {
      const id = ids[i]
      const take = async (s: AbortSignal) => {
        current(s, l.via)
        const hit = cached(id)
        if (hit) return hit
        let reserved = false
        const reserve = () =>
          store.tx(() => {
            current(s, l.via)
            requireThat(spent() + units[i] <= l.maxDailyCharacters, "quota")
            requireThat(store.add("studio-take", id, { units: units[i] }, { group: date }), "conflict")
            reserved = true
          })
        let result: Awaited<ReturnType<typeof licensedSpeech>>
        // Neighbouring segments keep the delivery continuous across requests.
        const context = l.context && expressive && !plainRetry.has(i)
        try {
          result = await licensedSpeech(http, l.voice, model.model, clips[i], sent[i], s, () => reserve(), {
            settings: l.settings,
            previous: context && i ? sent[i - 1].text.slice(-300) : undefined,
            next: context && i + 1 < sent.length ? sent[i + 1].text.slice(0, 300) : undefined,
          })
        } catch (e) {
          // An HTTP rejection or a refusal before dispatch produced nothing
          // billable. Release that reservation. A lost connection stays held.
          if (reserved && e instanceof Fault && !(e instanceof Rejected) && rejectedStatus(e)) {
            store.remove("studio-take", id)
            throw new Rejected(e.code, e.message)
          }
          if (reserved && e instanceof Fault)
            store.put("studio-take", id, { units: units[i], failed: true }, { group: date })
          throw e
        }
        current(s, l.via)
        save(id, units[i], result.pcm, result.marks, result.billed)
        return result
      }
      try {
        out.push(await bounded(60_000, take, signal))
      } catch (e) {
        if (final(e, signal)) throw e
        const refusedContext =
          e instanceof Rejected && e.code === "bad-input" && l.context && !plainRetry.has(i)
        if (!transient(e) && !refusedContext) throw e
        if (refusedContext) plainRetry.add(i)
        else await pause(1500, signal)
        out.push(await bounded(60_000, take, signal))
      }
    }
    return {
      takes: out,
      receipt: { provider: l.via, voice: l.voice, model: model.model, tags: expressive },
    }
  }

  return {
    identity,
    record: async (clips, signal, script) => {
      requireThat(
        clips.length &&
          clips.length <= 120 &&
          clips.every((t) => t.trim() && t.length <= 5000 && !sensitive(untagged(t))),
        "auth",
      )
      requireThat(
        !script || (script.length === clips.length && script.every((t, i) => stripTags(t) === clips[i])),
        "bad-input",
      )
      const edition = key(identity, date, clips, script ?? null)
      const prior = store.get<NarrationReceipt>("studio-edition", edition)
      const fallback = [...(prior?.fallback ?? [])]
      let start = prior ? choice.chain.findIndex((l) => l.via === prior.provider) : 0
      requireThat(start >= 0, "conflict", "This edition was voiced by a service no longer configured.")
      for (let n = start; n < choice.chain.length; n++) {
        const l = choice.chain[n]
        const known = prior?.provider === l.via ? prior.model : undefined
        store.put(
          "studio-edition",
          edition,
          {
            ...(prior?.provider === l.via ? prior : { provider: l.via, voice: l.voice, tags: false }),
            fallback,
          },
          { group: date },
        )
        try {
          const done =
            l.via === "elevenlabs"
              ? await viaLicensed(
                  l,
                  clips,
                  script,
                  known,
                  (model) =>
                    store.put(
                      "studio-edition",
                      edition,
                      { provider: l.via, voice: l.voice, model, tags: false, fallback },
                      { group: date },
                    ),
                  signal,
                )
              : await viaProxy(l, clips, script, signal)
          const receipt: NarrationReceipt = { ...done.receipt, fallback }
          store.put("studio-edition", edition, receipt, { group: date })
          return assemble(done.takes, receipt, clips.length)
        } catch (e) {
          if (final(e, signal) || n === choice.chain.length - 1) throw e
          fallback.push({ via: l.via, reason: failure(e, "unknown") })
          start = n + 1
          store.put(
            "studio-edition",
            edition,
            { provider: choice.chain[start].via, voice: choice.chain[start].voice, tags: false, fallback },
            { group: date },
          )
        }
      }
      throw new Fault("missing-capability", "No narration voice is configured.")
    },
  }
}
function rejectedStatus(e: Fault) {
  return ["auth", "quota", "unavailable", "missing-capability", "bad-input", "conflict", "expired"].includes(
    e.code,
  )
}

function assemble(takes: { pcm: Buffer; marks?: number[] }[], receipt: NarrationReceipt, n: number): Take {
  const times: Timings[] = [],
    parts: Buffer[] = [],
    marks: (number[] | null)[] = []
  let samples = 0
  for (const { pcm, marks: m } of takes) {
    const before = Math.round(rate * 0.28),
      after = Math.max(Math.round(rate * 0.7), rate * 5 - before - pcm.length / 2)
    parts.push(Buffer.alloc(before * 2), pcm, Buffer.alloc(after * 2))
    const start = samples / rate
    samples += before + pcm.length / 2 + after
    requireThat(samples <= rate * 900, "partial")
    times.push({ start, end: samples / rate })
    marks.push(m ? m.map((t) => start + before / rate + t) : null)
  }
  return approvedTake(
    { pcm: Buffer.concat(parts), rate, times, receipt, ...(marks.some(Boolean) ? { marks } : {}) },
    n,
  )
}
