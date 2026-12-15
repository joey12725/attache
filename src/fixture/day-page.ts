import type { FixtureBrief } from "./world.ts"
type PageBrief = Pick<FixtureBrief, "request" | "ownerGoal" | "revision" | "constraints">
import { dateAt, html, instant, key, minute, offsetDate, zoned } from "../core/util.ts"
import { assistantName } from "../core/names.ts"

const zone = "America/Menominee"
const weekdays = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]
const choices = [
  {
    id: "river",
    time: "10:00",
    name: "Walk the river",
    body: "Follow the shaded stretch, then stop for coffee.",
    minutes: 45,
    setting: "Outdoors",
  },
  {
    id: "studio",
    time: "14:00",
    name: "Print studio",
    body: "Pull a two-color poster at the open table.",
    minutes: 90,
    setting: "Indoors",
  },
  {
    id: "courtyard",
    time: "18:30",
    name: "Courtyard supper",
    body: "Share a long table and catch the acoustic set.",
    minutes: 120,
    setting: "Outdoors",
  },
]
type Choice = (typeof choices)[number]
const stamp = (at: number) =>
  new Date(at)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z")
const escaped = (text: string) => text.replace(/([\\;,])/g, "\\$1").replace(/\r\n|\n|\r/g, "\\n")
const fold = (line: string) => {
  const out: string[] = []
  let current = "",
    length = 0
  for (const c of line) {
    const n = Buffer.byteLength(c)
    if (n + length > 75) {
      out.push(current)
      current = " "
      length = 1
    }
    current += c
    length += n
  }
  return [...out, current].join("\r\n")
}
// A file is a local, transparent suggestion. It contains no invitees,
// notification hooks, remote images, user IDs, project IDs or reply URL.
function sampleEvent(choice: Choice, date: string, generated: number) {
  const start = instant(date, choice.time, zone)
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Attache//Local sample day//EN",
    "CALSCALE:GREGORIAN",
    "BEGIN:VEVENT",
    "UID:" + key("example", choice.id, date) + "@example.invalid",
    "DTSTAMP:" + stamp(generated),
    "DTSTART:" + stamp(start),
    "DTEND:" + stamp(start + choice.minutes * minute),
    "STATUS:TENTATIVE",
    "CLASS:PRIVATE",
    "TRANSP:TRANSPARENT",
    "SUMMARY:" + escaped("Sample · " + choice.name),
    "DESCRIPTION:" +
      escaped(
        choice.body + "\nFictional plan for the Attaché demo. No venue or reservation has been confirmed.",
      ),
    "LOCATION:Riverton",
    "END:VEVENT",
    "END:VCALENDAR",
  ]
  return lines.map(fold).join("\r\n") + "\r\n"
}
export function planDay(request: string, at: number) {
  const names = [
    ...new Set(request.toLowerCase().match(/\b(?:mon|tues|wednes|thurs|fri|satur|sun)day\b/g) ?? []),
  ]
  const weekday = weekdays.findIndex((w) => w.toLowerCase() === names.at(-1))
  if (weekday < 0) return { title: "This weekend" }
  const title = weekdays[weekday]
  // A corrected single weekday supports a dated sample. Leave compound
  // requests undated instead of manufacturing a booking date.
  if (
    names.length !== 1 ||
    /\d|\b(?:last|this|today|tomorrow|yesterday|week after|next week|in a week|other|every|following|except|skip|not|january|february|march|april|may|june|july|august|september|october|november|december)\b/i.test(
      request,
    )
  )
    return { title }
  const today = dateAt(at, zone)
  const delta = (weekday + 8 - zoned(at, zone).dayOfWeek) % 7
  const date = offsetDate(
    today,
    delta || (!/\bnext\b/i.test(request) && instant(today, choices[0].time, zone) > at ? 0 : 7),
  )
  const label = new Intl.DateTimeFormat("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: zone,
  }).format(instant(date, "12:00", zone))
  return { title, date, label }
}
const scene = `<svg class="landscape" viewBox="0 0 340 131" aria-hidden="true">
 <defs>
 <clipPath id="sun"><circle cx="210" cy="64" r="54"/></clipPath>
 <pattern id="rays" width="14" height="5" patternUnits="userSpaceOnUse"><rect width="14" height="4" fill="#d05028"/></pattern>
 </defs>
 <circle cx="210" cy="64" r="54" fill="#efa136"/><path fill="url(#rays)" clip-path="url(#sun)" d="M140 44h140v70H140z"/>
 <path fill="#e0ad72" d="M32 94L56 78H85V62H99V51H105V58H111V74H119V68H140V60H158V70H183V62H199V74H234V67H256V57H269V48H277V69H288L310 90Z"/>
 <g fill="#153f37">
 <path d="M126 90l3-47-5-10v-5h6V4h2v24h6v5l-5 10 3 47ZM25 96h16V85H49V66H65v27h7V80H87v5h15v11zm201 0V76h13v-5h20v9h29v16z"/>
 <path id="tree" d="M3 87C3 69 16 59 27 67c-4-16 21-35 35-10 16-3 32 15 25 31l-23 8H12Z"/>
 <use href="#tree" transform="translate(240 -9) scale(1.1)"/>
 <path d="M0 95Q76 95 113 89Q155 81 197 89T340 95V110H269Q241 100 198 104C194 85 116 85 112 104Q40 99 0 111Z"/>
 <path fill="none" stroke="#153f37" stroke-width="2" d="M63 91Q154 65 255 91M76 88v8m16-12v8m16-10v7m16-10v8m16-9v8m16-8v8m16-8v8m16-7v8m16-6v9m16-6v8m16-4v8"/>
 <path d="M119 108h95l17 3H102zm-27 9h94l-9 2H82zm81 8h74l-22 2h-42z"/>
 <path fill="none" stroke="#153f37" stroke-width="2.2" d="M151 24q7-2 12 4 3-8 11-9m-8 17q6-2 9 3 2-6 8-7M83 30q10-4 13 3 3-9 14-9"/>
 </g></svg>`
const style = `
*{box-sizing:border-box}body{margin:0;background:#fcf5e4;color:#143c33;font:17px/1.45 system-ui,sans-serif}
main{max-width:1100px;margin:auto;padding:clamp(18px,5vw,60px)}
header,.title,.chooser,article,footer,.take{display:flex;align-items:center;justify-content:space-between;gap:16px}
header{font-size:14px;font-weight:650;border-bottom:1px solid;min-height:58px}
.mast{display:flex;align-items:center;gap:12px}.wordmark{font:italic bold 31px Georgia,serif;letter-spacing:-.06em}
.wordmark i{color:#b13216}.mast>span+span{border-left:1px solid;padding-left:12px}
.title{margin:38px 0 26px}.calendar{font:600 15px system-ui;color:#9b3419}
h1,h2{font-family:Georgia,serif;font-weight:400;line-height:1;letter-spacing:-.052em;margin:0}
h1{font-size:clamp(57px,10vw,120px);margin-top:5px}h2{font-size:clamp(32px,3.4vw,45px)}
.landscape{width:38%;flex-shrink:0}p{margin:.55em 0 0}
a{color:inherit;text-underline-offset:4px;text-decoration-thickness:1px}
header a{padding:14px 0 14px 12px}button,a[download]{display:inline-flex;justify-content:center;align-items:center;padding:11px 19px;min-height:48px;font:600 15px/1.2 system-ui;cursor:pointer;border-radius:50px;color:inherit;border:1px solid;background:transparent;text-align:center}
button:hover,button[aria-pressed=true]{background:#143c33;color:white}a[download]{border:none;background:#9e361a;color:white;text-decoration:none}
a[download]:hover{background:#7f270f}:focus-visible{outline:3px solid #9e361a;outline-offset:4px}
.chooser{padding:0 0 16px;border-bottom:2px solid;font-size:15px;align-items:baseline}.chooser span:last-child{white-space:nowrap}
article{display:grid;grid-template-columns:auto 1fr auto;padding:25px 0;border-bottom:1px solid #89958a;gap:0 28px;align-items:start}
time{font:600 clamp(18px,2.2vw,25px)/1.15 ui-monospace,monospace;color:#a0381b;width:6em;padding-top:6px;white-space:nowrap}
small{font-size:14px;display:block;color:#476055;margin-top:9px}.actions{align-self:center}
.take{grid-column:2/-1;margin-top:18px;justify-content:flex-start;flex-wrap:wrap}.take small{margin:0;max-width:20em}
footer{padding:18px 0;flex-wrap:wrap;font-size:15px}output{font-weight:bold}footer small{margin:0}
[hidden]{display:none!important}
@media(max-width:680px){
  body{font-size:16px}.title{margin:24px 0 18px;gap:4px}.calendar{font-size:13px}.landscape{width:31%}
  .chooser,header{font-size:13px}.chooser{display:block}.chooser span:last-child{display:block;margin-top:4px}
  article{display:grid;grid-template-columns:1fr auto;gap:8px;padding:17px 0 19px}
  section{grid-column:1/-1;grid-row:2}button{grid-row:1;grid-column:2;font-size:14px;min-height:44px}
  time{align-self:center;padding:0}.mast{gap:8px}.mast>span+span{padding-left:8px}.wordmark{font-size:26px}
  h1{font-size:clamp(34px,11vw,74px)}.take{grid-column:1/-1;margin-top:5px;gap:10px}footer{gap:8px}
}
@media(max-width:370px){.landscape{width:26%}.mast{font-size:12px}}
@media print{main{padding:0}button,a[download],header a,.take{display:none}article{break-inside:avoid}article.chosen{border-left:4px solid;padding-left:16px}footer{break-inside:avoid}}
`
const script = `
const all=Array.from(document.querySelectorAll('article')),status=document.querySelector('output')
const edition=document.body.dataset.edition
const key='attache.day.'+edition
function render(id){
  const chosen=all.find(a=>a.dataset.id===id)
  for(const a of all){
    const button=a.querySelector('button'),active=chosen===a
    a.classList.toggle('chosen',active)
    button.setAttribute('aria-pressed',String(active))
    button.textContent=active?'Picked ✓':'Pick this'
    button.setAttribute('aria-label',(active?'Deselect ':'Pick ')+a.querySelector('h2').textContent)
    a.querySelector('.take').hidden=!active
  }
  status.textContent=chosen?chosen.querySelector('time').textContent+' · '+chosen.querySelector('h2').textContent:'No plan selected yet.'
}
function restore(){
  let id=location.hash.startsWith('#'+edition+'.')?location.hash.slice(edition.length+2):''
  if(!id)try{id=localStorage.getItem(key)}catch{}
  render(id)
}
for(const a of all)a.querySelector('button').addEventListener('click',()=>{
  const id=a.classList.contains('chosen')?'':a.dataset.id
  try{if(id)localStorage.setItem(key,id);else localStorage.removeItem(key)}catch{}
  const fragment=id?'#'+edition+'.'+id:''
  try{history.replaceState(null,'',location.href.split('#')[0]+fragment)}catch{location.hash=fragment}
  render(id)
})
addEventListener('hashchange',restore)
restore()
`
export function samplePage(brief: PageBrief, at: number) {
  const { title, date, label } = planDay(brief.ownerGoal, at)
  const raw = brief.constraints.find((s) => s.startsWith("Link this item"))?.split(" — ")[1]
  const link = raw && /^https:\/\/fixture\.invalid\/lab\/browse\/LAB-\d+\/$/.test(raw) ? raw : undefined
  const edition = key(link, at, brief.revision, date, title)
  const cards = choices
    .map((c) => {
      const [hour, minutes] = c.time.split(":")
      const time = (Number(hour) % 12 || 12) + ":" + minutes + (Number(hour) < 12 ? " AM" : " PM")
      const duration = c.minutes === 120 ? "2 hours" : c.minutes + " min"
      const save = date
        ? `<a download="sample-${date}-${c.id}.ics" href="data:text/calendar;charset=utf-8;base64,${Buffer.from(sampleEvent(c, date, at)).toString("base64")}">Download .ics ↓</a><small>Sample calendar file. Nothing is booked.</small>`
        : "<small>Ask for a single weekday to include a sample calendar file.</small>"
      return `<article data-id="${c.id}"><time datetime="${date ? date + "T" : ""}${c.time}">${time}</time>
      <section><h2>${c.name}</h2><p>${c.body}</p><small>${c.setting} · ${duration}</small></section>
      <button class="actions" type="button" aria-pressed="false" aria-label="Pick ${c.name}">Pick this</button>
      <div class="take" hidden>${save}</div></article>`
    })
    .join("")
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <meta name="referrer" content="no-referrer"><title>${html(title)} · Three ways out</title><style>${style}</style></head>
    <body data-edition="${edition}"><main><header><div class="mast"><span class="wordmark">${html(assistantName())}<i>.</i></span><span>Riverton</span></div>
    ${link ? '<a href="' + html(link) + '">Plane ↗</a>' : "<span>Local edition</span>"}</header>
    <div class="title"><div><div class="calendar">${html(label ?? "A local sample")}</div><h1>${html(title)}.</h1></div>${scene}</div>
    <div class="chooser"><span>Pick one of three sample plans.</span><span>Riverton time</span></div>
    ${cards}<footer><output aria-live="polite">No plan selected yet.</output><small>Illustrative plans · No bookings</small></footer>
    </main><script>${script}</script></body></html>`
}
