import QRCode from "qrcode"
import type { Brief, BriefItem } from "../../spec/contracts.ts"
import { html, requireThat, safeURL } from "../core/util.ts"
import { sections } from "./compiler.ts"
import { screens, units, type Timings } from "./presentation.ts"
export type { Timings } from "./presentation.ts"

import { readFileSync } from "node:fs"
import { actors, backdrop, direct, highlight, typefaces } from "./stage.ts"
import { meter, signature, star, topic } from "./graphics.ts"
import type { Animation } from "./performance.ts"
import { assistantName } from "../core/names.ts"

export type ShowSettings = {
  demo?: boolean
  links: string[]
  owner?: string
  audio?: string | Buffer
  track?: Animation
  times?: Timings[]
  sampleLinks?: Record<string, string>
  compact?: boolean
  offlineSamples?: Record<string, string>
}
// Keep the same artwork and aspect ratio at a smaller transfer size.
async function portableBackdrop() {
  const { createCanvas, loadImage } = await import("@napi-rs/canvas")
  const source = await loadImage(backdrop())
  const canvas = createCanvas(source.width, source.height)
  canvas.getContext("2d").drawImage(source, 0, 0)
  const encoded = await canvas.encode("webp", 90)
  return "webp;base64," + encoded.toString("base64")
}
async function qr(item: BriefItem, link: string, demo: boolean) {
  requireThat(demo || safeURL(link, true), "auth")
  const payload = demo ? item.card : link
  const svg = await QRCode.toString(payload, {
    type: "svg",
    errorCorrectionLevel: "M",
    margin: 4,
    color: { dark: "#17152b", light: "#ffffff" },
  })
  return '<div role="img" aria-label="QR for item ' + item.n + '">' + svg + "</div>"
}
export async function showHTML(brief: Brief, settings: ShowSettings) {
  const { items } = brief,
    { demo = false, links, times, audio } = settings
  const frames = screens(brief)
  const { offlineSamples, compact } = settings
  if (offlineSamples)
    requireThat(
      demo && compact && Object.keys(offlineSamples).every((path) => /^sample-[a-z]+\.html$/.test(path)),
      "auth",
    )
  requireThat(
    items.length &&
      items.length === links.length &&
      items.every((item, i) => item.n === i + 1) &&
      (!times ||
        (times.length === frames.length &&
          times.every(
            (t, i) => Number.isFinite(t.end) && t.start === (times[i - 1]?.end ?? 0) && t.end > t.start,
          ))) &&
      (!audio ||
        (typeof audio === "string"
          ? /^[\w.-]+$/.test(audio)
          : audio.length >= 32 && audio.length <= 12_000_000 && audio.toString("ascii", 4, 8) === "ftyp")),
  )
  const name = settings.owner?.normalize("NFC").trim()
  const greeting =
    name && /^[\p{L}][\p{L}\p{M}’\x27-]{0,12}$/u.test(name) ? ", <span>" + html(name) + "!</span>" : "!"
  const audioURL = Buffer.isBuffer(audio) ? "data:audio/mp4;base64," + audio.toString("base64") : audio
  const date = new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    weekday: "long",
    month: "long",
    day: "numeric",
  }).format(Date.parse(brief.date + "T12:00:00Z"))
  const qrCodes = await Promise.all(items.map((item, i) => qr(item, links[i], demo)))

  const direction = direct(items),
    track = settings.track
  if (track)
    requireThat(
      audio &&
        times &&
        track.rate === 24 &&
        /^[0123]+$/.test(track.faces) &&
        track.faces.length === track.offsets.length &&
        track.offsets.every(Number.isFinite) &&
        Number.isFinite(track.intro) &&
        Number.isFinite(track.signoff),
    )
  const cues = JSON.stringify({
    times: times?.map(({ start, end }) => ({ start, end })) ?? [],
    track,
  }).replaceAll("<", "\\u003c")
  const panels = frames
    .map(({ index: i, id, page, text, total }, position) => {
      const item = items[i],
        { heading, pose, accent } = direction[i]
      const path = demo ? "#note-" + item.n : links[i]
      const number = String(item.n).padStart(2, "0"),
        length = units(text)
      const display = length < 70 ? "large short" : length < 110 ? "large" : length < 202 ? "medium" : "small"
      const scan = demo
        ? "Scan to copy this note"
        : item.sensitivity === "owner"
          ? "Scan and sign in to open"
          : "Scan to open on your phone"
      return `<article id="${id}" tabindex="-1" data-item="${item.n}" data-pose="${pose}" style="--cue:${accent}" ${position ? "hidden" : ""} aria-labelledby="heading-${id}" class="${display}">
     <div class="text">
       <header><em>${number}</em><h2 id="heading-${id}">${html(heading)}</h2>${total > 1 ? "<small>" + (page + 1) + " / " + total + "</small>" : ""}${topic(item.section, pose)}</header>
       <section><p>${highlight(text)}</p></section>
       <footer><div class="strip"><time datetime="${html(brief.date)}">${html(date)}</time><small>${demo ? "Sample edition" : "Morning edition"} &nbsp;·&nbsp; ${item.n} of ${items.length}</small>${meter(items.length, item.n)}</div>
       <div class="jump"><a href="${html(path)}" rel="noreferrer">${demo ? "Read note" : "Open item"} ↗</a><small>${scan}</small></div><aside>${qrCodes[i]}</aside></footer>
     </div></article>`
    })
    .join("")
  const notes = items
    .map(
      (item) =>
        `<li style="--cue:${direction[item.n - 1].accent}" id="note-${item.n}"><button data-n="${item.n}" aria-label="Show item ${item.n}">${String(item.n).padStart(2, "0")}</button><div><b>${html(sections[item.section])}</b><p>${html(item.card)}</p>${
          demo
            ? item.links
                .map((link) => {
                  const href = settings.sampleLinks?.[link]
                  return href && /^sample-[a-z]+\.html$/.test(href)
                    ? offlineSamples && Object.hasOwn(offlineSamples, href)
                      ? '<a href="#source" aria-haspopup="dialog" data-sample="' +
                        href +
                        '">Open sample ↗</a>'
                      : '<a href="' + href + '">Open sample ↗</a>'
                    : ""
                })
                .join(" ")
            : item.links
                .filter((link) => safeURL(link, true))
                .map(
                  (link) =>
                    '<a rel="noreferrer" href="' +
                    html(link) +
                    '">Open ' +
                    html(new URL(link).hostname) +
                    " ↗</a>",
                )
                .join(" ")
        }</div></li>`,
    )
    .join("")

  const host = actors(
    direction.map((d) => d.pose),
    !!track,
    compact ? "web" : "tv",
  )
  const picture = compact ? await portableBackdrop() : "png;base64," + backdrop().toString("base64")
  const sources = offlineSamples
    ? '<dialog id="source" aria-label="Sample source"><button type="button" autofocus>← Back to the show</button></dialog><script type="application/json" id="samples">' +
      JSON.stringify(offlineSamples).replaceAll("<", "\\u003c") +
      "</script>"
    : ""
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer">
   <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; media-src ${Buffer.isBuffer(audio) ? "data:" : "'self' file:"}; base-uri 'none'; form-action 'none'${offlineSamples ? "; frame-src 'self'" : ""}">
   <title>Morning with ${html(assistantName())} · ${html(date)}</title>
   <style>${typefaces()}
   ${readFileSync(new URL("./brand.css", import.meta.url), "utf8")}
   .set{background-image:url(data:image/${picture})}
   ${readFileSync(new URL("./studio.css", import.meta.url), "utf8")}</style></head>
   <body><main><div class="stage" aria-live="polite"><div class="set" aria-hidden="true"></div>
   <div class="cast" aria-hidden="true">${host}</div>${signature()}
   <div class="opening" aria-hidden="true"><div class="greeting"><b>Good morning${greeting}</b>
   <time>${html(date)}</time><div class="star s1">${star}</div><div class="star s2">${star}</div></div></div>${panels}</div>
   <nav aria-label="Card navigation"><button id="back">← Prev</button><button id="forward">Next →</button><button id="all">All notes</button>
   ${audioURL ? '<audio controls preload="metadata" aria-label="Play the narrated edition" src="' + html(audioURL) + '"></audio>' : ""}</nav>
   <div id="notes"><h1>${html(date)}</h1>${demo ? "<p>Sample edition with fictional plans, news and listings. Nothing has been booked or sent.</p>" : ""}<ol>${notes}</ol></div></main>
   ${sources}<script type="application/json" id="cues">${cues}</script>
   <script>${readFileSync(new URL("./player.js", import.meta.url), "utf8")}</script>
   </body></html>`
}
