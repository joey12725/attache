// Generates the neutral placeholder studio art that ships with the repository:
// a small geometric briefcase character in every pose the stage knows, with
// the four expressions (a: eyes open, t: talking, b: blink, tb: talking blink)
// at web (320x480) and TV (1024x1536) sizes, plus a gradient backdrop.
// Output is deterministic and goes to config/assistant/studio/ unless
// ATTACHE_STUDIO_ART names another directory. Replace it with your own art by
// pointing ATTACHE_STUDIO_ART at a directory with the same layout.
//
//   node tools/placeholder-art.ts
import { mkdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { createCanvas, type SKRSContext2D } from "@napi-rs/canvas"
import { expressions, type Expression, type Pose } from "../src/reports/stage.ts"

// Every pose stage.ts casts. Kept here in stage order; a missing pose fails
// the studio tests, so the list cannot silently drift.
export const poses: Pose[] = [
  "wave_hello",
  "coffee_mug",
  "sunny_shades",
  "umbrella",
  "alarm_clock",
  "calendar_page",
  "tapping_watch",
  "clipboard_check",
  "envelope_mail",
  "phone_reading",
  "maker_goggles",
  "reading_newspaper",
  "tiny_server",
  "concert_tickets",
  "headphones_vibe",
  "heart_hands",
  "book_stack",
  "gift_box",
  "sign_off_wink",
  "present_side",
  "thinking_chin",
  "reassuring",
  "plate_fork",
  "warning_sign",
  "suitcase_pass",
  "tablet_chart",
  "counting_cash",
  "cozy_blanket",
  "big_laugh",
  "popcorn_remote",
]

const sizes = { web: [320, 480], tv: [1024, 1536] } as const
type Shape = "circle" | "square" | "triangle" | "diamond" | "ring" | "bar"
const shapes: Shape[] = ["circle", "square", "triangle", "diamond", "ring", "bar"]

// Drawn on a 320x480 grid and scaled, so both sizes are the same picture.
function character(ctx: SKRSContext2D, index: number, expression: Expression) {
  const hue = Math.round((index * 137.5) % 360)
  const talking = expression === "t" || expression === "tb"
  const blinking = expression === "b" || expression === "tb"
  // Soft floor shadow.
  ctx.fillStyle = "rgba(0, 0, 0, 0.12)"
  ctx.beginPath()
  ctx.ellipse(160, 440, 92, 14, 0, 0, Math.PI * 2)
  ctx.fill()
  // Arms: the angle varies by pose so poses read differently at a glance.
  const lift = ((index % 5) - 2) * 0.22
  ctx.strokeStyle = "#3c3f4a"
  ctx.lineWidth = 12
  ctx.lineCap = "round"
  ctx.beginPath()
  ctx.moveTo(72, 280)
  ctx.lineTo(36, 330 - 60 * Math.max(0, -lift))
  ctx.moveTo(248, 280)
  ctx.lineTo(282, 250 - 80 * lift)
  ctx.stroke()
  // Legs.
  ctx.beginPath()
  ctx.moveTo(122, 380)
  ctx.lineTo(118, 432)
  ctx.moveTo(198, 380)
  ctx.lineTo(202, 432)
  ctx.stroke()
  // Handle.
  ctx.strokeStyle = "#5b4636"
  ctx.lineWidth = 14
  ctx.beginPath()
  ctx.moveTo(126, 176)
  ctx.lineTo(126, 150)
  ctx.quadraticCurveTo(126, 134, 142, 134)
  ctx.lineTo(178, 134)
  ctx.quadraticCurveTo(194, 134, 194, 150)
  ctx.lineTo(194, 176)
  ctx.stroke()
  // Body: a rounded briefcase.
  ctx.fillStyle = "#8a6a50"
  ctx.strokeStyle = "#5b4636"
  ctx.lineWidth = 6
  ctx.beginPath()
  ctx.roundRect(60, 172, 200, 214, 28)
  ctx.fill()
  ctx.stroke()
  // Clasp band in the pose's accent color.
  ctx.fillStyle = `hsl(${hue}, 55%, 58%)`
  ctx.fillRect(63, 330, 194, 18)
  ctx.fillStyle = "#e8d6a8"
  ctx.fillRect(148, 326, 24, 26)
  // Eyes.
  ctx.fillStyle = "#1f2128"
  ctx.strokeStyle = "#1f2128"
  ctx.lineWidth = 6
  for (const x of [124, 196]) {
    if (blinking) {
      ctx.beginPath()
      ctx.moveTo(x - 13, 246)
      ctx.quadraticCurveTo(x, 254, x + 13, 246)
      ctx.stroke()
    } else {
      ctx.beginPath()
      ctx.ellipse(x, 244, 11, 14, 0, 0, Math.PI * 2)
      ctx.fill()
      ctx.fillStyle = "#ffffff"
      ctx.beginPath()
      ctx.arc(x + 4, 239, 4, 0, Math.PI * 2)
      ctx.fill()
      ctx.fillStyle = "#1f2128"
    }
  }
  // Mouth.
  if (talking) {
    ctx.fillStyle = "#5a1f2a"
    ctx.beginPath()
    ctx.ellipse(160, 292, 20, 15, 0, 0, Math.PI * 2)
    ctx.fill()
  } else {
    ctx.beginPath()
    ctx.moveTo(136, 284)
    ctx.quadraticCurveTo(160, 304, 184, 284)
    ctx.stroke()
  }
  // The pose's prop: a simple shape held in the raised hand.
  prop(ctx, shapes[index % shapes.length], 284, 236 - 80 * lift, `hsl(${hue}, 65%, 52%)`)
}

function prop(ctx: SKRSContext2D, shape: Shape, x: number, y: number, color: string) {
  ctx.fillStyle = color
  ctx.strokeStyle = color
  ctx.lineWidth = 8
  ctx.beginPath()
  if (shape === "circle") ctx.arc(x, y, 20, 0, Math.PI * 2)
  else if (shape === "square") ctx.rect(x - 18, y - 18, 36, 36)
  else if (shape === "triangle") {
    ctx.moveTo(x, y - 22)
    ctx.lineTo(x + 21, y + 16)
    ctx.lineTo(x - 21, y + 16)
    ctx.closePath()
  } else if (shape === "diamond") {
    ctx.moveTo(x, y - 24)
    ctx.lineTo(x + 18, y)
    ctx.lineTo(x, y + 24)
    ctx.lineTo(x - 18, y)
    ctx.closePath()
  } else if (shape === "bar") ctx.roundRect(x - 9, y - 26, 18, 52, 6)
  if (shape === "ring") {
    ctx.arc(x, y, 17, 0, Math.PI * 2)
    ctx.stroke()
  } else ctx.fill()
}

export async function sprite(index: number, expression: Expression, size: keyof typeof sizes) {
  const [w, h] = sizes[size]
  const canvas = createCanvas(w, h)
  const ctx = canvas.getContext("2d")
  ctx.scale(w / 320, h / 480)
  character(ctx, index, expression)
  return canvas.encode("webp", size === "tv" ? 82 : 86)
}

export async function sunrise() {
  const w = 1600,
    h = 900
  const canvas = createCanvas(w, h)
  const ctx = canvas.getContext("2d")
  const sky = ctx.createLinearGradient(0, 0, 0, h)
  sky.addColorStop(0, "#26315c")
  sky.addColorStop(0.55, "#8d6aa8")
  sky.addColorStop(0.85, "#f2a56b")
  sky.addColorStop(1, "#f7d08a")
  ctx.fillStyle = sky
  ctx.fillRect(0, 0, w, h)
  const sun = ctx.createRadialGradient(w * 0.68, h * 0.86, 0, w * 0.68, h * 0.86, 260)
  sun.addColorStop(0, "rgba(255, 236, 180, 0.95)")
  sun.addColorStop(0.35, "rgba(255, 214, 140, 0.55)")
  sun.addColorStop(1, "rgba(255, 214, 140, 0)")
  ctx.fillStyle = sun
  ctx.fillRect(0, 0, w, h)
  ctx.fillStyle = "rgba(30, 34, 60, 0.35)"
  ctx.beginPath()
  ctx.moveTo(0, h)
  ctx.lineTo(0, h * 0.82)
  ctx.quadraticCurveTo(w * 0.3, h * 0.74, w * 0.55, h * 0.84)
  ctx.quadraticCurveTo(w * 0.8, h * 0.92, w, h * 0.8)
  ctx.lineTo(w, h)
  ctx.closePath()
  ctx.fill()
  return canvas.encode("png")
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = resolve(
    process.env.ATTACHE_STUDIO_ART?.trim() ||
      fileURLToPath(new URL("../config/assistant/studio/", import.meta.url)),
  )
  let files = 0
  for (const [index, pose] of poses.entries()) {
    for (const size of ["web", "tv"] as const) {
      const dir = join(out, size, pose)
      mkdirSync(dir, { recursive: true })
      for (const expression of expressions) {
        writeFileSync(join(dir, expression + ".webp"), await sprite(index, expression, size))
        files++
      }
    }
  }
  writeFileSync(join(out, "sunrise.png"), await sunrise())
  console.log("Wrote", files + 1, "placeholder files to", out)
}
