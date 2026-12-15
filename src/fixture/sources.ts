import { join } from "node:path"
import type { Brief } from "../../spec/contracts.ts"
import { html, requireThat } from "../core/util.ts"
import { atomic } from "../reports/output.ts"
import type { Endpoint } from "../core/server.ts"

const samples: Record<string, [string, string]> = {
  rail: [
    "Winter services",
    "The overnight transfer stays on the timetable. For the early train, check the revised departure before arranging a pickup. This illustrative notice applies to the winter schedule only.",
  ],
  calendar: [
    "Recurring events",
    "Export includes the originating time zone for each recurrence, even across a daylight saving change. To test the importer, export a sample series spanning March, import it into a scratch calendar and compare local start times.",
  ],
  footbridge: [
    "Riverside path",
    "From the studio gate, turn toward the water and cross at the reopened bridge. Keep left along the path to reach the market’s south entrance. Allow about ten minutes.",
  ],
  print: [
    "Courtyard Press",
    "The table fee covers ink, paper and one print. Bring a sketch on a single sheet. Water-based inks wash out easily. Drying time is included at the end of the session.",
  ],
  jazz: [
    "Eastside Listening Room",
    "Doors open thirty minutes before the set. Seating is first come, first served. The venue asks guests to silence phones and leave the aisle seats clear until the room fills.",
  ],
  garden: [
    "Garden Pavilion",
    "Meet under the pavilion roof before the walk. The path is level, with a short gravel section at the end. Bring a light layer for the telescope stop.",
  ],
  cards: [
    "Place cards",
    "Choose a name to edit it, then print. Cut on the thin borders and fold along the dotted lines. Leave the final pair blank for last-minute changes.",
  ],
  tour: [
    "Two colors, one print",
    "Tape an L-shaped stop to the table. Keep the same two edges against the stop for each pass. Slide the second layer below until the two registration marks coincide.",
  ],
}
export function localSource(url: string) {
  const match = /^http:\/\/127\.0\.0\.1:7437\/sample\/(\d{4}-\d\d-\d\d)\/([a-z]+)$/.exec(url)
  return match && Object.hasOwn(samples, match[2]) ? match[2] : undefined
}
export function sourcePage(name: string, card: string, returnTo?: number) {
  requireThat(Object.hasOwn(samples, name))
  const [title, body] = samples[name]
  const cards =
    name === "cards"
      ? `<button onclick="print()">Print cards</button><div class="cards">${["Quinn", "Kai", "Avery", "Rae", "Jo", "Alex", "", ""].map((label, i) => '<div><span contenteditable="plaintext-only" role="textbox" aria-label="Name ' + (i + 1) + '">' + label + "</span></div>").join("")}</div>`
      : ""
  const practice =
    name === "tour"
      ? `<figure><svg viewBox="0 0 360 180" aria-label="Two offset printing layers"><g fill="#19433e"><circle cx="180" cy="90" r="72"/><path d="M32 60v60M2 90h60" stroke="#19433e" stroke-width="3"/></g>
    <g id="ink" transform="translate(22 0)" fill="#e36640" style="mix-blend-mode:multiply"><circle cx="225" cy="75" r="42"/><path d="M32 60v60M2 90h60" stroke="#e36640" stroke-width="3"/></g></svg>
    <label>Second pass <input min="-22" max="22" value="22" type="range" oninput="document.getElementById('ink').setAttribute('transform','translate('+this.value+' 0)');document.querySelector('output').value=this.value==='0'?'Aligned':this.value+' mm'"></label> <output>22 mm</output></figure>`
      : ""
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${html(title)} · Sample</title>
  <style>*{box-sizing:border-box}body{margin:0 auto;max-width:47rem;background:#faf4e4;color:#173b37;padding:8vh 6vw;font:18px/1.55 system-ui}h1{font:normal clamp(2.4rem,7vw,4rem)/1.04 Georgia,serif;letter-spacing:-.045em}small{color:#a63818;font-weight:650}
  main>p:first-of-type{font:normal 1.38rem/1.28 Georgia,serif}a,button{display:inline-block;min-height:48px;padding:12px 16px;margin:.75em 0;background:#153b37;color:white;font:600 16px system-ui;border:0;border-radius:5px;cursor:pointer}
  .cards{display:grid;grid-template-columns:repeat(2,1fr);gap:.25em}.cards>div{border:1px solid #918475;min-width:0}.cards>div:before{content:"";display:block;height:5vh;border-bottom:1px dotted #887c6d}
  .cards span{display:grid;place-items:center;min-height:6vh;font:italic 1.6rem Georgia,serif;text-align:center;overflow-wrap:anywhere;padding:.2em}figure{margin:1.5rem 0;border:1px solid #aaa;padding:1.25rem}svg{width:100%}input{vertical-align:middle;height:44px;accent-color:#a83a20}
  @media print{body{background:white;padding:0}.cards{grid-template-columns:repeat(2,3.5in);gap:0}body main>:not(.cards){display:none}.cards>div:before,.cards span{height:1.14in}.cards>div{break-inside:avoid}}</style></head><body>
  <main><small>FICTIONAL SAMPLE &nbsp; / &nbsp; ATTACHÉ</small><h1>${html(title)}</h1><p>${html(card)}</p><p>${html(body)}</p>${cards}${practice}
  ${returnTo ? '<a href="morning.html#note-' + returnTo + '">← Morning edition</a>' : ""}</main></body></html>`
}
export function exportSources(brief: Brief, archive: string, output: string) {
  for (const item of brief.items)
    for (const url of item.links) {
      const name = localSource(url)
      requireThat(name, "bad-input")
      const file = "sample-" + name + ".html"
      atomic(join(output, file), sourcePage(name, item.card, item.n))
      archive = archive.replaceAll(url, file)
    }
  return "# Illustrative edition\n\nFictional plans, news and listings for local testing.\n\n" + archive
}
export function samplePages(
  find: (date: string) => Brief | undefined,
  listing?: (url: string) => string | undefined,
): NonNullable<Endpoint["page"]> {
  return async (req, res) => {
    const url = "http://127.0.0.1:7437" + req.url
    const name = localSource(url)
    if (!name) return false
    const brief = find(new URL(url).pathname.split("/")[2])
    const item = brief?.items.find((i) => i.links.includes(url))
    const card = item?.card ?? listing?.(url)
    if (!card) return false
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "private, no-store",
      "referrer-policy": "no-referrer",
      "content-security-policy":
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'",
    })
    res.end(sourcePage(name, card))
    return true
  }
}
