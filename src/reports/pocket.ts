import { readFileSync } from "node:fs"
import type { BriefItem } from "../../spec/contracts.ts"
import { html, safeURL } from "../core/util.ts"
import { signature, star, topic } from "./graphics.ts"
import { direct, sprite, typefaces } from "./stage.ts"
import { assistantName } from "../core/names.ts"

// The unauthenticated frame is identical for every private story. Only
// render a topic, number, pose, link or excerpt after access is established.
type Content =
  | { title: string; detail: string; login: boolean }
  | { item: BriefItem; signout: boolean; prev?: string; next?: string; date?: string; total?: number }
let css: string | undefined
function styles() {
  return (css ??=
    typefaces() +
    ["brand", "pocket"]
      .map((f) => readFileSync(new URL("./" + f + ".css", import.meta.url), "utf8"))
      .join("\n"))
}
const vista = `<svg viewBox="0 0 520 290" aria-hidden="true" preserveAspectRatio="xMidYMax slice">
 <defs><linearGradient id="dusk" x2="0" y2="1"><stop stop-color="#2d2b80"/><stop offset=".34" stop-color="#875bcc"/><stop offset=".64" stop-color="#ed829d"/><stop offset=".8" stop-color="#ffbe88"/><stop offset="1" stop-color="#ef8b71"/></linearGradient>
 <pattern id="lights" x="0" y="2" width="17" height="19" patternUnits="userSpaceOnUse"><path stroke="#ffd992" stroke-width="3" d="M0 2h6M11 9h3M3 15h4"/></pattern></defs>
 <path fill="url(#dusk)" d="M0 0h520v290H0z"/>
 <circle fill="#fff5a8" cx="389" cy="227" r="45"/><circle cx="389" cy="227" r="53" fill="none" stroke="#fff5a87d" stroke-width="2"/>
 <path fill="#ffcec0" opacity=".5" d="m218 167 87-8 24-8 34 5 34-1 23 6zm137 10 58-4 28-9 29 3 60-9v12zM0 93l40-6 38 8 76 5L0 102z"/>
 <path d="M0 225h28v-16h25v-12h16v21h21v-40h29v53h42v-29h29v9h24v-24h25v35h33v-19h23v-17h25v41h42v-23h31v19h60v-36h31v-11h36v120H0" fill="#7a5490"/>
 <g fill="#372763"><path d="M424 242v-73h-5l-5-6v-8h5v-4h14v4h5v8l-5 6h-5v73zm1-91v-21h2v21z"/><path d="M0 196h32v30h33v-11h18v-9h14v9h8v12h46v14h33v-17h24v-28h22v33h47v-23h7v-9l9-17 11 17v9h7v25h31v-8h18v15h24v-24h18v17h38v-22h15v-10h22v26h16v-38h27v120H0z"/></g>
 <path d="M276 236v-26h35v26zm167-14v-10h34v10zm54-4v-26h26v26zM201 245v-10h24v10z" fill="url(#lights)"/>
 <path d="M414 159h24" stroke="#ffe3a8" stroke-width="3"/>
 </svg>`
export function pocket(content: Content) {
  const item = "item" in content ? content.item : undefined
  const scene = item ? direct([item])[0] : undefined
  const pose = scene?.pose ?? ("login" in content && content.login ? "wave_hello" : "reassuring")
  const links =
    item?.links
      .filter((link) => safeURL(link, true))
      .map(
        (link, i) =>
          '<a href="' +
          html(link) +
          '" rel="noreferrer">' +
          html((i ? "More from " : "Open ") + new URL(link).hostname) +
          '<span aria-hidden="true">↗</span></a>',
      )
      .join("") ?? ""
  let navigation = ""
  if ("item" in content && content.signout && content.date && content.total) {
    const date = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long", day: "numeric" }).format(
      new Date(content.date + "T12:00:00Z"),
    )
    const turn = (path: string | undefined, label: string) =>
      path ? '<a rel="noreferrer" href="' + html(path) + '">' + label + "</a>" : "<span></span>"
    navigation =
      '<nav aria-label="Edition items">' +
      turn(content.prev, "← Prev") +
      "<span>" +
      html(date) +
      "<br>" +
      content.item.n +
      " of " +
      content.total +
      "</span>" +
      turn(content.next, "Next →") +
      "</nav>"
  }
  const controls =
    "login" in content
      ? content.login
        ? '<form method="post"><button type="submit">Sign in with Discord</button></form>'
        : ""
      : content.signout
        ? '<form method="post" action="/m/sign-out"><button class="out" type="submit">Sign out</button></form>'
        : ""
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
 <meta name="theme-color" content="#171230"><title>Morning with ${html(assistantName())}${item ? " · " + item.n : ""}</title>
 <style>${styles()}</style></head><body><main style="--accent:${scene?.accent ?? "#ff9dd6"}">
 <header>${vista}<div class="spark">${star}</div><div class="spark">${star}</div>
 <img width="320" height="480" alt="" src="data:image/webp;base64,${sprite(pose, "a", "web").toString("base64")}">
 ${signature()}</header><section>
 ${item && scene ? `<div class="tag"><em>${String(item.n).padStart(2, "0")}</em> ${html(scene.heading)} ${topic(item.section, scene.pose)}</div>` : ""}
 <h1>${html("title" in content ? content.title : content.item.card)}</h1>
 ${"detail" in content ? "<p>" + html(content.detail) + "</p>" : ""}${links}${navigation}${controls}
 </section></main></body></html>`
}
