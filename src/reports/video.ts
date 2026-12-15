import { readFileSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { spawn } from "node:child_process"
import { recorded, type Narrator } from "./recording.ts"
import { direct } from "./stage.ts"
import { captureStudio, film } from "./film.ts"
import { performanceTrack } from "./performance.ts"
import { captions, narration } from "./presentation.ts"
import { perform, stripTags } from "./expression.ts"
import { showCaptions, showScript, type ShowWriter, type WriterReceipt } from "./script.ts"
import { key, requireThat, sha } from "../core/util.ts"
import { showHTML } from "./show.ts"
import type { Brief } from "../../spec/contracts.ts"
import { ownerName } from "../core/names.ts"

export async function renderVideo(
  brief: Brief,
  options: {
    links: string[]
    demo?: boolean
    owner?: string
    sampleLinks?: Record<string, string>
    offlineSamples?: Record<string, string>
    output: string
    narrator: Narrator
    signal?: AbortSignal
    // Writes the show script with native audio tags. Without one, or when
    // it fails, the fixed pose mapping performs the approved card text.
    writer?: ShowWriter
    character?: string
  },
) {
  const { links, demo = false, sampleLinks, output, narrator, signal } = options
  mkdirSync(output, { recursive: true, mode: 0o700 })
  const file = join(output, "morning.html")
  const run = (exe: string, args: string[], input?: string) =>
    new Promise<string>((resolve, reject) => {
      const proc = spawn(exe, args, {
        cwd: output,
        stdio: ["pipe", "pipe", "inherit"],
        timeout: 240_000,
        signal,
      })
      let response = ""
      proc.stdout.on("data", (d) => {
        response += d
      })
      proc.on("error", reject)
      proc.on("close", (code) => (code !== 0 ? reject(Error(exe + " failed")) : resolve(response)))
      proc.stdin.end(input)
    })

  const direction = direct(brief.items)
  const written = options.writer
    ? await showScript(brief, output, {
        writer: options.writer,
        demo,
        owner: options.owner ?? ownerName(),
        poses: direction.map((d) => d.pose),
        character: options.character,
        signal: signal ?? new AbortController().signal,
      })
    : undefined
  const writerReceipt: WriterReceipt = written?.receipt ?? {
    via: "deterministic",
    reason: "no-writer",
    attempts: 0,
    problems: [],
  }
  const { frames, clips, timings, owners, greeting } = narration(
    brief,
    demo,
    written?.segments?.map(stripTags),
  )
  // Performance cues travel only to a voice that honors them. Captions,
  // screens and transcripts keep the plain words.
  const script =
    written?.segments ??
    perform(
      clips,
      owners.map((i) => ({ pose: direction[i].pose, section: brief.items[i].section })),
      greeting,
    ).script
  const {
    pcm,
    rate,
    times: measured,
    marks,
    digest,
  } = await recorded(clips, output, narrator, signal ?? new AbortController().signal, script)
  const wave = sha(readFileSync(join(output, "morning.wav")))
  const { timeline, pageTimes } = timings(measured)
  const poses = frames.map((f) => direction[f.index].pose)
  const track = performanceTrack(
    pcm,
    rate,
    pageTimes,
    demo,
    !["reassuring", "warning_sign"].includes(poses.at(-1)!),
  )
  const cacheFile = join(output, "audio.json")
  writeFileSync(
    cacheFile,
    JSON.stringify({ hash: digest, wave, timeline, pageTimes, clips: measured, seal: key(wave, measured) }),
  )
  const length = timeline.at(-1)!.end
  writeFileSync(
    join(output, "morning.vtt"),
    written?.segments
      ? showCaptions(brief, clips, owners, measured, marks)
      : captions(clips, measured, marks),
  )
  const bitrate = Math.min(80, Math.max(48, Math.floor(40_000 / length)))
  await run("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-i",
    "morning.wav",
    "-af",
    "loudnorm=I=-17:TP=-2:LRA=10",
    "-ar",
    "44100",
    "-c:a",
    "aac",
    "-b:a",
    bitrate + "k",
    "-ac",
    "1",
    "morning.m4a",
  ])
  const player = {
    demo,
    links,
    sampleLinks,
    audio: readFileSync(join(output, "morning.m4a")),
    owner: options.owner,
    times: pageTimes,
    track,
  }
  writeFileSync(file, await showHTML(brief, player))
  if (options.offlineSamples)
    writeFileSync(
      join(output, "morning-mobile.html"),
      await showHTML(brief, { ...player, compact: true, offlineSamples: options.offlineSamples }),
    )
  signal?.throwIfAborted()

  const plates = await captureStudio(file, frames, signal)
  const quality = await film(plates, poses, pageTimes, track, output, signal)
  const streams = JSON.parse(
    await run("ffprobe", ["-v", "error", "-show_streams", "-of", "json", "morning.mp4"]),
  ).streams as { codec_type: string; duration: string; height: number }[]
  for (const type of ["audio", "video", "subtitle"]) {
    const s = streams.find((x) => x.codec_type === type)
    requireThat(
      s && Math.abs(Number(s.duration) - length) < 0.12 && (type !== "video" || s.height === 1080),
      "partial",
    )
  }
  const path = join(output, "morning.mp4")
  const hash = sha(readFileSync(path))
  writeFileSync(
    join(output, "video.json"),
    JSON.stringify({
      format: 1,
      hash,
      quality,
      frames: track.faces.length,
      fps: track.rate,
      pages: pageTimes.length,
      length,
      script: writerReceipt,
    }) + "\n",
  )
  return { path, length, hash, timeline }
}
