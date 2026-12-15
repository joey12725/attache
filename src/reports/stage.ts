import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"
import type { BriefItem } from "../../spec/contracts.ts"
import { html, requireThat } from "../core/util.ts"
import { sections } from "./compiler.ts"

const cast = [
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
] as const
export type Pose = (typeof cast)[number]
export const expressions = ["a", "t", "b", "tb"] as const
export type Expression = (typeof expressions)[number]
// Studio art: one directory of {web,tv}/<pose>/<expression>.webp plus sunrise.png.
// The repository ships neutral placeholder art from tools/placeholder-art.ts;
// ATTACHE_STUDIO_ART points at a deployment's own set.
function art() {
  const dir = process.env.ATTACHE_STUDIO_ART?.trim()
  return dir
    ? pathToFileURL(dir.endsWith("/") ? dir : dir + "/")
    : new URL("../../config/assistant/studio/", import.meta.url)
}
export function sprite(pose: Pose, expression: Expression, quality: "web" | "tv") {
  requireThat(cast.includes(pose) && expressions.includes(expression) && ["web", "tv"].includes(quality))
  return readFileSync(new URL(quality + "/" + pose + "/" + expression + ".webp", art()))
}
export function backdrop() {
  return readFileSync(new URL("sunrise.png", art()))
}
export function typefaces() {
  return [
    ["Outfit", "@fontsource-variable/outfit/files/outfit-latin-wght-normal.woff2", "100 900"],
    ["Nunito", "@fontsource-variable/nunito/files/nunito-latin-wght-normal.woff2", "200 1000"],
    ["Pacifico", "@fontsource/pacifico/files/pacifico-latin-400-normal.woff2", "400"],
  ]
    .map(
      ([family, path, weight]) =>
        "@font-face{font-family:" +
        family +
        ";font-weight:" +
        weight +
        ";font-style:normal;font-display:swap;src:url(data:font/woff2;base64," +
        readFileSync(new URL(import.meta.resolve(path))).toString("base64") +
        ") format('woff2')}",
    )
    .join("\n")
}
const cues: [RegExp, Pose][] = [
  [/\b(?:urgent|outage|severe|danger|fraud|tornado|warning|evacuat\w*)\b/i, "warning_sign"],
  [
    /\b(?:grief|sympathy|condolences|passed away|funeral|surgery|hospital|illness|cancer|bereave\w*)\b/i,
    "reassuring",
  ],
  [/\b(?:rain\w*|umbrella|wet roads?|storms?|lightning|downpour|showers?)\b/i, "umbrella"],
  [/\b(?:cold snap|freeze|snow\w*|frost\w*|icy|blizzard)\b/i, "cozy_blanket"],
  [
    /\b(?:high of \d{1,3}|wind gusts?|forecast|clear and cool|weather|sunny|degrees)\b|°[FC]/i,
    "sunny_shades",
  ],
  [/\b(?:alarm|wake.?up|snooze)\b/i, "alarm_clock"],
  [/\b(?:leave by|drive time|drive by|depart by|running late|due (?:today|by))\b/i, "tapping_watch"],
  [/\b(?:flight|layover|airport|train|rail|boarding|luggage|trip to)\b/i, "suitcase_pass"],
  [/\b(?:audiobook|book club|library|novels?|reading list|bookshop)\b/i, "book_stack"],
  [/\b(?:tickets?|concerts?|tour dates?|headliner)\b/i, "concert_tickets"],
  [/\b(?:album|acoustic|listening|playlist|jazz|song|mixtape|musician|music)\b/i, "headphones_vibe"],
  [/\b(?:film|episode|theater|movie|season finale|cinema)\b/i, "popcorn_remote"],
  [
    /\b(?:scheduled|calendar|rescheduled|appointment|time zones?|recurring|moved to|booked for)\b/i,
    "calendar_page",
  ],
  [/\b(?:inbox|mail|email|letter|invitation)\b/i, "envelope_mail"],
  [/\b(?:budget|balance|income|rent|refund|paycheck|spent|charge|price drop)\b/i, "counting_cash"],
  [/\b(?:chart|revenue|metrics|weekly total|miles per)\b/i, "tablet_chart"],
  [
    /\b(?:maker\w*|3d print\w*|block print\w*|cutting mat|final drawing|printer|prototype|linocut\w*|registration|two-color|workshop)\b/i,
    "maker_goggles",
  ],
  [/\b(?:dinner|recipe|breakfast|ingredient|baker\w*|lunch|meal|restaurant|brunch|supper)\b/i, "plate_fork"],
  [/\b(?:funny|comedy|comedians?)\b/i, "big_laugh"],
  [/\b(?:text|phone|message|call|reply|chat)\b/i, "phone_reading"],
]
const roles: Record<BriefItem["section"], Pose[]> = {
  headline: ["coffee_mug", "wave_hello"],
  today: ["calendar_page", "tapping_watch"],
  "loose-ends": ["clipboard_check", "thinking_chin"],
  news: ["reading_newspaper", "present_side"],
  events: ["concert_tickets", "calendar_page"],
  "reach-out": ["heart_hands", "phone_reading"],
  made: ["gift_box", "present_side"],
  odds: ["thinking_chin", "present_side"],
  skipped: ["reassuring", "clipboard_check"],
  jobs: ["tiny_server", "tablet_chart"],
}
const tint: Record<BriefItem["section"], string> = {
  headline: "#ff9ada",
  today: "#ffda8f",
  "loose-ends": "#ffbb85",
  news: "#72effc",
  events: "#ffc0e6",
  "reach-out": "#ff9aca",
  made: "#87f3cd",
  odds: "#c7b1ff",
  skipped: "#ffc7a4",
  jobs: "#91e9fb",
}
// Poses and graphics can react to a story. Neither may rewrite its facts,
// numbers or destination. One story keeps the same pose across page turns.
export function direct(items: BriefItem[]) {
  let prior: Pose | undefined
  return items.map((item) => {
    const [lead, alternate] = roles[item.section]
    const best = cues.find(([test]) => test.test(item.card))?.[1]
    const priority = best === "reassuring" || best === "warning_sign"
    const locked = ["headline", "reach-out", "made", "jobs", "skipped"].includes(item.section)
    const pose: Pose = priority
      ? best
      : ([locked ? lead : best, lead, alternate].find((p): p is Pose => !!p && p !== prior) ?? alternate)
    prior = pose
    const accent = priority ? (pose === "warning_sign" ? "#ff8b9e" : "#cfbbff") : tint[item.section]
    return { pose, accent, heading: sections[item.section] }
  })
}
export function actors(poses: Pose[], spoken: boolean, size: "web" | "tv" = "tv") {
  const unique = new Set(poses)
  if (spoken) {
    unique.add("wave_hello")
    unique.add("sign_off_wink")
  }
  return Array.from(unique)
    .map((pose) =>
      expressions
        .filter((face) => spoken || face === "a" || face === "b")
        .map(
          (face) =>
            "<img " +
            (size === "web" ? 'width="320" height="480"' : 'width="1024" height="1536"') +
            ' alt="" loading="' +
            (pose === poses[0] || (spoken && pose === "wave_hello") ? "eager" : "lazy") +
            '" draggable="false" data-actor="' +
            pose +
            '" data-face="' +
            face +
            '" ' +
            (face === "a" && pose === poses[0] ? "" : "hidden ") +
            'src="data:image/webp;base64,' +
            sprite(pose, face, size).toString("base64") +
            '">',
        )
        .join(""),
    )
    .join("")
}
export function highlight(text: string) {
  const match = /^(.*?(?:[.!?](?=\s|$)|(?= · )))([\s\S]*)$/.exec(text)
  const emphasize = (part: string) =>
    part
      .split(
        /(\b(?:\d{1,2}:\d\d(?:\s?[ap]m)?|\d{1,2} [ap]m|noon|midnight|today|tomorrow|free)\b|\$\d+(?:\.\d{1,2})?|\b\d{1,3}°[CF]?)/gi,
      )
      .map((s, i) => (i % 2 ? "<mark>" + html(s) + "</mark>" : html(s)))
      .join("")
  if (!match || match[1].length > 126 || !match[2].trim()) return emphasize(text)
  return "<strong>" + emphasize(match[1]) + "</strong>" + emphasize(match[2])
}
