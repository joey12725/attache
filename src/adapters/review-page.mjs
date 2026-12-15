// The only browser process for automatic worker acceptance. This program
// runs in an empty Linux namespace, with Chromium's own sandbox enabled.
import { chromium } from "playwright-core"
import { readFile } from "node:fs/promises"
import { sensitive, sha } from "../core/util.ts"

class Check extends Error {}
function check(ok, reason) {
  if (!ok) throw new Check(reason)
}
const maxHeight = 3200
const controls = 'button:visible, [role="button"]:visible'
async function examine(browser, input, width, height) {
  const context = await browser.newContext({
    offline: true,
    viewport: { width, height },
    hasTouch: width < 800,
    isMobile: width < 800,
    serviceWorkers: "block",
    acceptDownloads: true,
    locale: "en-US",
    timeZone: input.zone,
  })
  const page = await context.newPage()
  page.setDefaultTimeout(1500)
  let initial = true,
    blocked = false,
    broken = false,
    extra = false,
    checkingLink = false,
    followed = false
  context.on("page", () => {
    extra = true
  })
  page.on("pageerror", () => {
    broken = true
  })
  page.on("dialog", (d) => {
    extra = true
    void d.dismiss()
  })
  await context.route("**/*", async (route) => {
    const r = route.request()
    if (initial && r.method() === "GET" && r.url() === input.url && r.resourceType() === "document") {
      initial = false
      return route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        headers: input.headers,
        body: input.html,
      })
    }
    if (checkingLink && r.method() === "GET" && r.isNavigationRequest() && r.url() === input.plane) {
      followed = true
      return route.fulfill({ status: 200, contentType: "text/plain", body: "Local navigation check" })
    }
    blocked = true
    await route.abort("blockedbyclient")
  })
  await page.goto(input.url, { waitUntil: "load", timeout: 3000 })
  await page.evaluate(() => document.fonts.ready)
  const buttons = page.locator(controls)
  const total = await buttons.count()
  check(total <= 6, "unsupported")
  const files = new Set()
  const links = new Set()
  const state = async () => {
    await page.waitForTimeout(65)
    check(!initial && !blocked && !extra, "unsupported")
    check(!broken, "script")
    const data = await page.evaluate(() => {
      const active = (e) => {
        const r = e.getBoundingClientRect(),
          s = getComputedStyle(e)
        return (
          r.width > 0 &&
          r.height > 0 &&
          s.display !== "none" &&
          s.visibility !== "hidden" &&
          s.opacity !== "0"
        )
      }
      const main = document.querySelector("main")
      const all = (q) => Array.from(document.querySelectorAll(q)).filter(active)
      const anchors = all("a")
      const buttons = all("button,[role=button]")
      return {
        width: document.documentElement.scrollWidth,
        viewport: innerWidth,
        height: document.documentElement.scrollHeight,
        language: document.documentElement.lang,
        main: main && active(main) && main.innerText.trim().length >= 12,
        title: document.title,
        headings: all("h1").map((h) => h.innerText.trim()),
        text: document.body.innerText,
        labels: all("[aria-label],[alt]").map(
          (e) => e.getAttribute("aria-label") || e.getAttribute("alt") || "",
        ),
        missingImage: all("img").some((i) => !i.complete || !i.naturalWidth),
        unknown:
          all(
            "audio,video,canvas,iframe,object,embed,input,select,textarea,form,[contenteditable],summary,[role=link]:not(a),[tabindex]:not(a,button,[role=button])",
          ).length > 0,
        actions: buttons.map((b) => [
          b.getAttribute("aria-pressed"),
          b.getAttribute("aria-expanded"),
          b.disabled,
        ]),
        small: buttons.some((b) => {
          const r = b.getBoundingClientRect()
          return r.width < 24 || r.height < 24
        }),
        clipped: all("h1,h2,button,p,[role=button]").some((e) => {
          const s = getComputedStyle(e)
          return (
            (e.scrollWidth > e.clientWidth + 2 && e.clientWidth > 0 && s.overflowX !== "visible") ||
            (e.scrollHeight > e.clientHeight + 2 && e.clientHeight > 0 && s.overflowY === "hidden")
          )
        }),
        anchors: anchors.map((e) => {
          const href = e.getAttribute("href") || ""
          return {
            url: e.href,
            header: !!e.closest("header"),
            image: !!e.querySelector("img[alt]"),
            label: (e.innerText || e.getAttribute("aria-label") || "").trim(),
            download: e.getAttribute("download"),
            internal:
              href.startsWith("#") &&
              href.length > 1 &&
              !!document.getElementById(decodeURIComponent(href.slice(1))),
            hash: href.startsWith("#"),
          }
        }),
      }
    })
    check(!sensitive(JSON.stringify(data)), "private")
    check(data.viewport === width && data.width <= width + 1 && !data.clipped, "overflow")
    check(!data.unknown && data.height <= maxHeight, "unsupported")
    check(data.main && data.title.trim() && data.headings.some(Boolean) && data.language, "semantics")
    check(!data.missingImage, "media")
    check(!data.small, "target")
    check((await page.getByRole("button", { name: /\S/ }).count()) === data.actions.length, "semantics")
    check(
      data.anchors.some((a) => a.header && a.url === input.plane),
      "work",
    )
    for (const [i, a] of data.anchors.entries()) {
      check(a.label || a.image, "semantics")
      links.add(a.url)
      if (a.url === input.plane && !a.download) continue
      if (a.hash) {
        check(a.internal, "link")
        continue
      }
      if (
        a.download &&
        /^data:(?:text\/(?:plain|calendar|csv)|application\/json)(?:;charset=utf-8)?;base64,[\w+/=]+$/i.test(
          a.url,
        )
      ) {
        if (files.has(a.url)) continue
        const expected = Buffer.from(a.url.split(",")[1], "base64")
        check(
          expected.length > 0 && expected.length <= 256000 && !sensitive(expected.toString("utf8")),
          "private",
        )
        const anchor = page.locator("a:visible").nth(i)
        check((await anchor.evaluate((e) => e.href)) === a.url, "link")
        const [d] = await Promise.all([page.waitForEvent("download"), anchor.click()])
        check(sha(await readFile(await d.path())) === sha(expected), "link")
        await d.delete()
        files.add(a.url)
        continue
      }
      check(/^https:/.test(a.url) && a.url !== input.url, "link")
      throw new Check("unsupported")
    }
    return sha(JSON.stringify([data.text, data.actions, data.anchors]))
  }
  const image = async () =>
    width === 390 || width === 1440
      ? (
          await page.screenshot({ type: "jpeg", quality: 84, animations: "disabled", fullPage: true })
        ).toString("base64")
      : undefined
  try {
    let last = await state()
    const before = await image()
    let after
    for (let i = 0; i < total; i++) {
      check((await buttons.count()) === total, "unsupported")
      const button = buttons.nth(i)
      check(await button.isEnabled(), "unsupported")
      if (width < 800) await button.tap()
      else await button.press("Enter")
      const updated = await state()
      check(last !== updated, "action")
      last = updated
      if (i === 0) after = await image()
    }
    check(!blocked && !extra, "unsupported")
    check(!broken, "script")
    const work = page.locator("header a:visible")
    let anchor
    for (let i = 0; i < (await work.count()); i++) {
      if ((await work.nth(i).evaluate((e) => e.href)) === input.plane) {
        anchor = work.nth(i)
        break
      }
    }
    check(anchor, "work")
    checkingLink = true
    await anchor.click().catch(() => {
      throw new Check("work")
    })
    for (let i = 0; i < 12 && !followed; ++i) await new Promise((r) => setTimeout(r, 35))
    check(followed && !blocked && !broken, "work")
    return { width, height, buttons: total, downloads: files.size, links: links.size, before, after }
  } finally {
    await context.close()
  }
}
async function run() {
  // Refuse direct execution without the expected namespace and read-only inputs.
  check(
    process.cwd() === "/work" && process.env.ATTACHE_REVIEW === "isolated" && process.getuid() !== 0,
    "unavailable",
  )
  const parts = []
  for await (const chunk of process.stdin) parts.push(chunk)
  const input = JSON.parse(Buffer.concat(parts).toString("utf8"))
  check(!sensitive(input.html), "private")
  const browser = await chromium.launch({
    executablePath: input.browser,
    headless: true,
    chromiumSandbox: true,
    timeout: 4500,
    args: ["--disable-extensions", "--disable-background-networking", "--disable-sync", "--disable-gpu"],
  })
  try {
    const views = []
    for (const [width, height] of [
      [390, 844],
      [1440, 1000],
      [320, 760],
      [820, 1024],
    ])
      views.push(await examine(browser, input, width, height))
    return { status: "checked", digest: sha(input.html), views }
  } finally {
    await browser.close()
  }
}
try {
  process.stdout.write(JSON.stringify(await run()))
} catch (error) {
  process.stdout.write(JSON.stringify({ status: error instanceof Check ? error.message : "unavailable" }))
}
