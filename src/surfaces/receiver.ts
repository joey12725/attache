import type { Page } from "playwright-core"
import { html, requireThat } from "../core/util.ts"
import { delivery, rendered } from "./display.ts"
import { assistantName } from "../core/names.ts"

export async function showCard(page: Page, raw: unknown, now = Date.now) {
  const p = delivery.parse(raw)
  requireThat(p.expires > now(), "expired")
  const u = new URL(p.card.url)
  const markup = `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="referrer" content="no-referrer">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
    <title>From ${html(assistantName())}</title>
    <style>
    *{box-sizing:border-box}body{margin:0;color:#ebe7dc;background:#132628;
      font:1rem/1.45 system-ui;display:grid;place-items:center;min-height:100svh}
    main{width:min(42rem,100%);padding:clamp(1.5rem,7vw,4rem)}
    header,footer{display:flex;align-items:center;gap:.7rem}
    header{color:#f2bc79}header span{display:block;width:1.05rem;height:1.05rem;border-radius:50%;background:#f2bc79;box-shadow:0 0 2rem #ffa93788}
    h1{font:normal clamp(2rem,6vw,3rem)/1.14 Georgia,serif;margin:1.3rem 0;letter-spacing:-.025em;overflow-wrap:anywhere;white-space:pre-wrap}
    footer{justify-content:space-between;flex-wrap:wrap;margin-top:2rem;border-top:1px solid #47625c;padding-top:1rem;color:#a6c5bd}
    bdi{overflow-wrap:anywhere}a{display:inline-block;padding:.7em 1.1em;background:#ffe4bf;color:#102426;border-radius:5em;text-decoration:none;font-weight:600}
    a:hover,a:focus-visible{background:#fff;outline:2px solid #f2bc79;outline-offset:.22em}
    </style></head><body>
    <main><header><span></span> From ${html(assistantName())}</header><h1 dir="auto">${html(p.card.label)}</h1><footer>
    <bdi>${html(u.hostname)}</bdi><a href="${html(p.card.url)}" target="_blank" rel="noopener noreferrer">Open link ↗</a>
    </footer></main></body></html>`
  await page.setContent(markup, { waitUntil: "domcontentloaded", timeout: 1800 })
  await page.bringToFront()
  const label = page.locator("h1"),
    link = page.locator("a")
  const [text, href, titleVisible, linkVisible, active] = await Promise.all([
    label.innerText({ timeout: 900 }),
    link.getAttribute("href", { timeout: 900 }),
    label.isVisible(),
    link.isVisible(),
    page.evaluate(
      () =>
        document.visibilityState === "visible" &&
        document.querySelectorAll("a").length === 1 &&
        document.querySelectorAll("h1").length === 1,
    ),
  ])
  requireThat(
    titleVisible && linkVisible && active && text === p.card.label && href === p.card.url,
    "partial",
  )
  requireThat(p.expires > now(), "expired")
  return rendered(p, { label: text, url: href })
}
