import { mkdirSync } from "node:fs"
import { chromium } from "playwright-core"
import { phoneLab } from "../src/fixture/phone.ts"
import { requireThat } from "../src/core/util.ts"

// Route every browser request to the local HTTP fixture. No provider, CDN,
// navigation or cookie is sent over the network. Preserve browser redirects,
// cookies and form semantics. Never print a credential or its callback URL.
process.umask(0o077)
mkdirSync("output/playwright", { recursive: true, mode: 0o700 })
const rig = await phoneLab()
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH ?? "/usr/bin/chromium",
  headless: true,
  args: ["--host-resolver-rules=MAP * ~NOTFOUND"],
})
let stage = "start"
try {
  for (const width of [320, 390, 820]) {
    const page = await browser.newPage({
      viewport: { width, height: 844 },
      hasTouch: true,
      isMobile: true,
      offline: true,
      serviceWorkers: "block",
    })
    page.setDefaultTimeout(3500)
    rig.identity.account = "123"
    const statuses: number[] = []
    const surprises: string[] = []
    page.on("pageerror", () => surprises.push("page"))
    page.on("console", (message) => {
      if (message.type() === "error" && !(stage === "denied" && message.text().includes("403")))
        surprises.push("console")
    })
    // Browser route handlers need not run again for redirects. Intercept every
    // request at the network layer, including both sides of the provider hop.
    const cdp = await page.context().newCDPSession(page)
    cdp.on("Fetch.requestPaused", async ({ requestId, request: req }) => {
      try {
        const url = new URL(req.url),
          headers = Object.fromEntries(
            Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), String(v)]),
          )
        if (url.origin === "https://discord.com") {
          requireThat(!headers.cookie && !headers.referer)
          const dest = rig.callback(url.href)
          await cdp.send("Fetch.fulfillRequest", {
            requestId,
            responseCode: 302,
            responseHeaders: [
              { name: "Location", value: rig.origin + dest },
              { name: "Cache-Control", value: "no-store" },
              { name: "Referrer-Policy", value: "no-referrer" },
            ],
          })
          return
        }
        requireThat(url.origin === rig.origin && !headers.referer?.includes("auth/discord?"))
        const input: Record<string, string> = {}
        for (const k of ["cookie", "origin", "content-length", "content-type"])
          if (headers[k]) input[k] = headers[k]
        const result = await rig.visit(url.pathname + url.search, { method: req.method, headers: input })
        statuses.push(result.status)
        const responseHeaders = Object.entries(result.headers).flatMap(([name, value]) =>
          !value || ["content-length", "transfer-encoding", "connection", "keep-alive"].includes(name)
            ? []
            : (Array.isArray(value) ? value : [value]).map((s) => ({ name, value: s })),
        )
        await cdp.send("Fetch.fulfillRequest", {
          requestId,
          responseCode: result.status,
          responseHeaders,
          body: Buffer.from(result.body).toString("base64"),
        })
      } catch {
        surprises.push("unexpected request")
        await cdp.send("Fetch.failRequest", { requestId, errorReason: "Aborted" }).catch(() => {})
      }
    })
    await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] })
    const assertFit = async () => {
      requireThat(
        await page.evaluate(async () => {
          await document.fonts.ready
          await Promise.all([...document.images].map((i) => i.decode()))
          return (
            document.documentElement.scrollWidth <= innerWidth &&
            document.cookie === "" &&
            document.fonts.check("18px Outfit") &&
            document.images.length === 1 &&
            [...document.querySelectorAll("a,button")].every((n) => n.getBoundingClientRect().height >= 44) &&
            document.querySelector("header img")!.getBoundingClientRect().top >= 0
          )
        }),
      )
      await page.screenshot({
        path: "output/playwright/phone-" + width + "-" + stage.replaceAll(" ", "-") + ".png",
        fullPage: true,
      })
    }
    try {
      stage = "sign-in page"
      const target = rig.origin + rig.item(3)
      await page.goto(target)
      const enter = page.getByRole("button", { name: "Sign in with Discord" })
      await enter.waitFor()
      requireThat(!(await page.content()).includes(rig.report.items[2].card))
      await assertFit()
      stage = "redirects"
      await enter.tap()
      const exit = page.getByRole("button", { name: "Sign out" })
      await exit.waitFor()
      stage = "authenticated item"
      requireThat(page.url() === target)
      requireThat((await page.getByRole("heading").innerText()) === rig.report.items[2].card)
      await assertFit()
      stage = "edition navigation"
      await page.getByRole("link", { name: /Next/ }).tap()
      await page.getByRole("heading", { name: rig.report.items[3].card }).waitFor()
      await page.getByRole("link", { name: /Prev/ }).tap()
      await page.getByRole("heading", { name: rig.report.items[2].card }).waitFor()
      stage = "sign out"
      await exit.tap()
      await page.getByRole("heading", { name: "Signed out" }).waitFor()
      await page.goto(target)
      await enter.waitFor()
      requireThat(!surprises.length)
      stage = "denied"
      rig.identity.account = "456"
      await enter.tap()
      await page.getByRole("heading", { name: "Couldn’t open this item" }).waitFor()
      requireThat(page.url() === rig.origin + "/m/auth/unavailable" && statuses.at(-1) === 403)
      await assertFit()
      requireThat(!surprises.length)
      console.log(
        "Phone width",
        width,
        "verified owner sign-in, item, touch controls, sign-out and clean refusal",
      )
    } catch {
      console.error(
        "Phone check stopped during",
        stage,
        "at width",
        width,
        "with HTTP statuses",
        statuses,
        "and",
        surprises.length,
        "browser errors",
      )
      process.exitCode = 1
      break
    } finally {
      await page.close()
    }
  }
} finally {
  await browser.close()
  rig.close()
}
