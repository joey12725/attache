import { execFile } from "node:child_process"
import { readFileSync, existsSync } from "node:fs"
import { join } from "node:path"
import { promisify } from "node:util"
import { fileURLToPath } from "node:url"
import { z } from "zod"
import { atomic } from "../core/files.ts"
import { key, requireThat, sensitive, sha } from "../core/util.ts"
import type { Timings } from "./presentation.ts"
import { stripTags, untagged } from "./expression.ts"

const exec = promisify(execFile)
// Which service actually voiced an edition, with any chain links it skipped.
export const narrationReceipt = z
  .object({
    provider: z.enum(["elevenlabs", "cli-proxy", "recorded"]),
    voice: z.string().max(80).optional(),
    model: z.string().max(80).optional(),
    tags: z.boolean(),
    // A voice steered by written delivery notes instead of tags.
    directed: z.boolean().optional(),
    fallback: z.array(z.object({ via: z.string().max(20), reason: z.string().max(40) })).max(4),
  })
  .strict()
export type NarrationReceipt = z.infer<typeof narrationReceipt>
export type Take = {
  pcm: Buffer
  rate: number
  times: Timings[]
  receipt?: NarrationReceipt
  // Measured onset of each UTF-16 unit of the approved clip, when known.
  marks?: (number[] | null)[]
}
// script, when supplied, is clips with performance cues. Only a voice that
// honors cues may receive it. Everything else uses the approved clips.
export type Narrator = {
  identity: string
  record: (clips: readonly string[], signal: AbortSignal, script?: readonly string[]) => Promise<Take>
}
const manifest = z.object({
  format: z.literal(1),
  rate: z.int().min(8000).max(48000),
  pcm: z.string().length(64),
  script: z.string().length(64),
  times: z.array(z.object({ start: z.number().nonnegative(), end: z.number().positive() })).nonempty(),
  narrator: narrationReceipt.optional(),
  marks: z.array(z.array(z.number().nonnegative()).nullable()).optional(),
})
export function approvedTake(take: Take, n: number) {
  const { pcm, rate, times, marks } = take
  requireThat(
    Buffer.isBuffer(pcm) &&
      Number.isSafeInteger(rate) &&
      rate >= 8000 &&
      rate <= 48000 &&
      pcm.length > rate &&
      pcm.length <= rate * 2 * 900 &&
      pcm.length % 2 === 0 &&
      times.length === n &&
      times.every(
        ({ start, end }, i) => start === (times[i - 1]?.end ?? 0) && Number.isFinite(end) && end > start,
      ) &&
      Math.abs(pcm.length / 2 / rate - times.at(-1)!.end) < 1 / rate &&
      (!marks ||
        (marks.length === n &&
          marks.every(
            (m, i) =>
              !m || m.every((t, k) => t >= times[i].start && t <= times[i].end && t >= (m[k - 1] ?? 0)),
          ))),
    "partial",
  )
  return take
}
export function recording(file: URL): Narrator {
  const data = manifest.parse(JSON.parse(readFileSync(new URL(file.href + ".json"), "utf8")))
  return {
    identity: key("recorded", data),
    record: async (clips, signal) => {
      requireThat(
        data.script === sha(JSON.stringify(clips)),
        "conflict",
        "The recording does not match this script.",
      )
      const path = fileURLToPath(new URL(file.href + ".flac"))
      const { stdout } = await exec(
        "ffmpeg",
        [
          "-nostdin",
          "-v",
          "error",
          "-protocol_whitelist",
          "file",
          "-f",
          "flac",
          "-i",
          path,
          "-ar",
          String(data.rate),
          "-ac",
          "1",
          "-f",
          "s16le",
          "pipe:1",
        ],
        { encoding: "buffer", timeout: 15_000, maxBuffer: 32_000_000, signal },
      )
      requireThat(sha(stdout) === data.pcm, "partial")
      return approvedTake(
        {
          pcm: stdout,
          rate: data.rate,
          times: data.times,
          receipt: { provider: "recorded", tags: false, fallback: [] },
        },
        clips.length,
      )
    },
  }
}
// Recordings are optional and none ship with the repository. A deployment may
// place an approved take at config/assistant/recordings/edition.{json,flac}.
export function sampleRecording(): Narrator | undefined {
  const file = new URL("../../config/assistant/recordings/edition", import.meta.url)
  return existsSync(new URL(file.href + ".json")) ? recording(file) : undefined
}

// A synthesized take that stands in for a recorded voice: a quiet tone per
// clip, about 30 ms per character with a two-second floor. It needs no keys,
// so demos and checks run offline.
export function toneNarrator(): Narrator {
  return {
    identity: "synthetic-tones",
    record: async (clips) => {
      const rate = 22050
      const lengths = clips.map((c) => Math.round(rate * Math.max(2, [...c].length * 0.03)))
      const pcm = Buffer.alloc(lengths.reduce((a, b) => a + b, 0) * 2)
      const times: Timings[] = []
      let at = 0
      for (const [i, length] of lengths.entries()) {
        const hz = 180 + 40 * (i % 4)
        for (let k = 0; k < length; k++)
          pcm.writeInt16LE(Math.round(1500 * Math.sin((2 * Math.PI * hz * k) / rate)), (at + k) * 2)
        times.push({ start: at / rate, end: (at + length) / rate })
        at += length
      }
      return approvedTake(
        { pcm, rate, times, receipt: { provider: "recorded", tags: false, fallback: [] } },
        clips.length,
      )
    },
  }
}

export function wav({ pcm, rate }: Take) {
  const header = Buffer.alloc(44)
  header.write("RIFF", 0)
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write("WAVEfmt ", 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(rate, 24)
  header.writeUInt32LE(rate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write("data", 36)
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

export async function recorded(
  clips: string[],
  output: string,
  voice: Narrator,
  signal: AbortSignal,
  script?: string[],
) {
  signal.throwIfAborted()
  requireThat(clips.length > 0 && clips.every((t) => t.trim() && !sensitive(untagged(t))), "auth")
  requireThat(
    !script || (script.length === clips.length && script.every((t, i) => stripTags(t) === clips[i])),
  )
  const digest = sha(JSON.stringify(script ? [clips, voice.identity, script] : [clips, voice.identity]))
  const path = join(output, "morning.wav"),
    meta = join(output, "recording.json")
  if (existsSync(path) && existsSync(meta)) {
    try {
      const stamp = manifest.parse(JSON.parse(readFileSync(meta, "utf8")))
      const bytes = readFileSync(path)
      const take = {
        pcm: bytes.subarray(44),
        rate: stamp.rate,
        times: stamp.times,
        receipt: stamp.narrator,
        marks: stamp.marks,
      }
      if (stamp.script === digest && stamp.pcm === sha(take.pcm) && wav(take).equals(bytes))
        return { ...approvedTake(take, clips.length), digest }
    } catch {
      /* A truncated write is not a receipt. */
    }
  }
  const take = approvedTake(await voice.record(clips, signal, script), clips.length)
  signal.throwIfAborted()
  atomic(path, wav(take))
  atomic(
    meta,
    JSON.stringify({
      format: 1,
      rate: take.rate,
      pcm: sha(take.pcm),
      script: digest,
      times: take.times,
      ...(take.receipt ? { narrator: narrationReceipt.parse(take.receipt) } : {}),
      ...(take.marks ? { marks: take.marks } : {}),
    }),
  )
  return { ...take, digest }
}
