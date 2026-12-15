import { createCanvas, loadImage, type SKRSContext2D } from "@napi-rs/canvas"
import { spawn } from "node:child_process"
import { chromium } from "playwright-core"
import { pathToFileURL } from "node:url"
import { join } from "node:path"
import { statSync, renameSync, rmSync } from "node:fs"
import { requireThat, Fault, token } from "../core/util.ts"
import type { Screen, Timings } from "./presentation.ts"
import { expressions, sprite, type Pose } from "./stage.ts"
import { fps, type Animation } from "./performance.ts"

const width = 1920,
  height = 1080
export async function captureStudio(file: string, frames: Screen[], signal?: AbortSignal) {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH ?? "/usr/bin/chromium",
  })
  const close = () => {
    void browser.close().catch(() => {})
  }
  signal?.addEventListener("abort", close, { once: true })
  try {
    signal?.throwIfAborted()
    const page = await browser.newPage({
      viewport: { width, height },
      offline: true,
      reducedMotion: "reduce",
    })
    await page.goto(pathToFileURL(file).href)
    await page.evaluate(async () => {
      await document.fonts.ready
      document.body.className = "still back"
    })
    const shot = () => page.screenshot({ animations: "disabled", omitBackground: true })
    const set = await shot()
    await page.evaluate(() => {
      document.body.className = "still front"
    })
    const logo = await shot()
    await page.evaluate(() => {
      document.body.className = "still front intro"
    })
    const title = await shot()
    await page.evaluate(() => {
      document.body.className = "still plate"
    })
    const cards: Buffer[] = []
    for (const [i, frame] of frames.entries()) {
      signal?.throwIfAborted()
      if (i) await page.locator("#forward").evaluate((el: HTMLElement) => el.click())
      const panel = page.locator("article:visible")
      requireThat(
        (await panel.count()) === 1 &&
          (await panel.getAttribute("id")) === frame.id &&
          (await panel.locator("section p").textContent()) === frame.text,
        "partial",
        "Wrong screen " + (i + 1),
      )
      const fits = await panel.evaluate((el) => {
        const rect = (q: string) => el.querySelector(q)!.getBoundingClientRect()
        const box = rect(".text"),
          foot = rect("footer")
        return (
          rect("section").bottom <= foot.top + 1 &&
          foot.bottom <= box.bottom + 1 &&
          box.bottom <= el.clientHeight &&
          el.scrollWidth <= el.clientWidth &&
          el.querySelector<HTMLElement>(".text")!.scrollWidth <= box.width + 1
        )
      })
      requireThat(fits, "partial", "Story overflow on screen " + (i + 1))
      cards.push(await shot())
    }
    return { set, logo, title, cards }
  } finally {
    signal?.removeEventListener("abort", close)
    await browser.close()
  }
}
type Plates = Awaited<ReturnType<typeof captureStudio>>
const ease = (n: number) => 1 - (1 - Math.min(1, Math.max(0, n))) ** 3
async function cast(pose: Pose, intro: boolean) {
  const w = intro ? 980 : 884,
    h = w * 1.5
  return Promise.all(
    expressions.map(async (id) => {
      const img = await loadImage(sprite(pose, id, "tv"))
      const canvas = createCanvas(w, h),
        context = canvas.getContext("2d")
      context.imageSmoothingQuality = "high"
      context.drawImage(img, 0, 0, w, h)
      return canvas
    }),
  )
}
function glints(context: SKRSContext2D, time: number, intro: boolean) {
  context.save()
  for (let i = 0; i < 11; i++) {
    const phase = time * (0.8 + (i % 3) * 0.16) + i * 3.43
    const fade = Math.max(0, Math.sin(phase)) ** 4
    if (fade < 0.05) continue
    const x = Math.round((intro ? 194 : 65) + ((i * 349) % (intro ? 1490 : 733)))
    const y = Math.round(98 + ((i * 163) % 737) + 7 * Math.cos(phase))
    if (!intro && x > 250 && x < 691 && y < 535) continue
    if (intro && x > 690 && x < 1250) continue
    const size = ((i % 3) + 1) * 3.7 * (0.5 + fade)
    context.globalAlpha = fade * 0.85
    context.fillStyle = ["#fff5c0", "#c1ffff", "#ffe6ff"][i % 3]
    context.beginPath()
    context.moveTo(x, y - size)
    context.quadraticCurveTo(x + 0.9, y - 1, x + size * 0.83, y)
    context.quadraticCurveTo(x + 0.9, y + 1, x, y + size)
    context.quadraticCurveTo(x - 0.9, y + 1, x - size * 0.83, y)
    context.quadraticCurveTo(x - 0.9, y - 1, x, y - size)
    context.fill()
  }
  context.restore()
}

// The screen and glow are transparent Chromium plates. The four original
// drawings are decoded once per shot and composited on a shared frame.
// Wait for each pipe write to finish before reusing its memory.
async function* program(
  plates: Plates,
  poses: Pose[],
  times: Timings[],
  show: Animation,
  signal?: AbortSignal,
) {
  const canvas = createCanvas(width, height),
    ctx = canvas.getContext("2d")
  const [set, logo, title] = await Promise.all(
    [plates.set, plates.logo, plates.title].map((p) => loadImage(p)),
  )
  let card = await loadImage(plates.cards[0])
  let index = 0,
    current = "",
    sprites: Awaited<ReturnType<typeof cast>> = []
  for (let i = 0; i < show.faces.length; i++) {
    signal?.throwIfAborted()
    const t = i / fps
    while (index + 1 < times.length && t >= times[index + 1].start)
      card = await loadImage(plates.cards[++index])
    const opening = t < show.intro
    const pose = opening ? "wave_hello" : t >= show.signoff ? "sign_off_wink" : poses[index]
    if (current !== pose + opening) {
      sprites = await cast(pose, opening)
      current = pose + opening
    }
    ctx.drawImage(set, 0, 0)
    const move = show.offsets[i]
    ctx.drawImage(sprites[Number(show.faces[i])], opening ? 470 : 19, (opening ? 43 : 65) + move)
    glints(ctx, t, opening)
    if (opening) {
      ctx.drawImage(title, 0, Math.round(125 * (1 - ease(t / 0.34))))
    } else {
      const age = t - (index === 0 ? show.intro : times[index].start)
      const shift = Math.round((1 - ease(age / 0.25)) * (index === 0 ? 66 : 17))
      ctx.drawImage(card, shift, 0)
      ctx.drawImage(logo, 0, index === 0 ? shift : 0)
    }
    yield canvas.data()
  }
}

// The receiver has a strict byte ceiling. Estimate from duration, the
// number of expensive scene changes and the measured audio size. Bound
// corrections using the actual video size. Never cut the last story.
const limit = 10_000_000
export function videoBudget(seconds: number, pages: number, audioBytes: number) {
  requireThat(
    seconds > 0 &&
      Number.isFinite(seconds) &&
      Number.isInteger(pages) &&
      pages > 0 &&
      audioBytes >= 0 &&
      audioBytes < limit * 0.9,
    "partial",
  )
  const available = limit * 0.95 - audioBytes
  const estimated = pages * 149_000 + seconds * 25_500
  const start = Math.min(34, Math.max(21, Math.round(28 + 6 * Math.log2(estimated / available))))
  const retry = (quality: number, bytes: number) =>
    Math.min(38, quality + Math.max(2, Math.ceil(6 * Math.log2((bytes - audioBytes) / available))))
  return { start, retry }
}
export async function film(
  plates: Plates,
  poses: Pose[],
  times: Timings[],
  show: Animation,
  output: string,
  signal?: AbortSignal,
) {
  const length = times.at(-1)!.end,
    partial = token() + ".mp4",
    movie = join(output, partial)
  requireThat(
    times.length === poses.length && poses.length === plates.cards.length && fps === show.rate,
    "partial",
  )
  try {
    const budget = videoBudget(length, plates.cards.length, statSync(join(output, "morning.m4a")).size)
    let quality = budget.start
    for (let attempt = 0; attempt < 3; attempt++) {
      signal?.throwIfAborted()
      const encoder = spawn(
        "ffmpeg",
        [
          "-hide_banner",
          "-loglevel",
          "error",
          "-nostdin",
          "-y",
          "-f",
          "rawvideo",
          "-pixel_format",
          "rgba",
          "-video_size",
          width + "x" + height,
          "-framerate",
          String(fps),
          "-i",
          "pipe:0",
          "-i",
          "morning.m4a",
          "-i",
          "morning.vtt",
          "-map",
          "0:v",
          "-map",
          "1:a",
          "-map",
          "2:s",
          "-vf",
          "format=yuv420p",
          "-c:v",
          "libx264",
          "-preset",
          "veryfast",
          "-tune",
          "animation",
          "-threads",
          "6",
          "-crf",
          String(quality),
          "-g",
          "720",
          "-force_key_frames",
          times.map((t) => t.start.toFixed(5)).join(","),
          "-c:a",
          "copy",
          "-c:s",
          "mov_text",
          "-metadata:s:s:0",
          "language=eng",
          "-t",
          length.toFixed(4),
          "-movflags",
          "+faststart",
          partial,
        ],
        { cwd: output, signal, stdio: ["pipe", "ignore", "ignore"], timeout: 230_000 },
      )
      const ended = new Promise<boolean>((resolve) => {
        encoder.once("error", () => resolve(false))
        encoder.once("close", (code) => resolve(code === 0))
      })
      encoder.stdin.on("error", () => {})
      try {
        for await (const frame of program(plates, poses, times, show, signal)) {
          await new Promise<void>((resolve, reject) =>
            encoder.stdin.write(frame, (error) => (error ? reject(new Fault("partial")) : resolve())),
          )
        }
        encoder.stdin.end()
        requireThat(await ended, "partial", "The TV encoder stopped.")
      } finally {
        if (encoder.exitCode === null) encoder.kill("SIGKILL")
        await ended
      }
      const bytes = statSync(movie).size
      if (bytes < limit) {
        renameSync(movie, join(output, "morning.mp4"))
        return quality
      }
      const next = budget.retry(quality, bytes)
      if (next <= quality) break
      quality = next
    }
    throw new Fault("partial", "The encoded report exceeded the TV upload limit.")
  } finally {
    rmSync(movie, { force: true })
  }
}
