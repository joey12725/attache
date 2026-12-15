import { existsSync, mkdirSync } from "node:fs"
import { isIP } from "node:net"
import { homedir } from "node:os"
import { join } from "node:path"
import { chromium, type BrowserContext, type Page } from "playwright-core"
import { Fault, requireThat, sha } from "../core/util.ts"

// The assistant's own browser: a persistent Chromium profile owned by Attaché,
// separate from any browser the owner uses. Sites signed into here stay signed in.
// Pages are public web only: loopback, LAN, link-local and non-HTTP addresses
// are refused for navigation and for every subrequest, so a page cannot reach
// local services such as Home Assistant or the lab forwards. Interactive elements get
// short refs (e1, e2, ...) on each read; click and fill use those refs.
export const browserProfile = () =>
  process.env.ATTACHE_BROWSER_PROFILE ?? join(homedir(), ".local/share/attache/browser/profile")
export const browserExecutable = () =>
  process.env.ATTACHE_BROWSER ??
  ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"].find(existsSync)

const privateV4 = (h: string) => {
  const p = h.split(".").map(Number)
  return (
    p[0] === 10 ||
    p[0] === 127 ||
    p[0] === 0 ||
    (p[0] === 169 && p[1] === 254) ||
    (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
    (p[0] === 192 && p[1] === 168) ||
    (p[0] === 100 && p[1] >= 64 && p[1] <= 127) ||
    p[0] >= 224
  )
}
export function publicWeb(raw: string) {
  try {
    const u = new URL(raw)
    if (!["https:", "http:"].includes(u.protocol) || u.username || u.password) return false
    const h = u.hostname.replace(/^\[|\]$/g, "").toLowerCase()
    if (
      !h ||
      h === "localhost" ||
      h.endsWith(".localhost") ||
      h.endsWith(".local") ||
      h.endsWith(".internal")
    )
      return false
    if (h.endsWith(".ts.net") || h.endsWith(".lan") || h.endsWith(".home.arpa")) return false
    const v = isIP(h)
    if (v === 4) return !privateV4(h)
    if (v === 6) return !/^(?:::1?$|fe[89ab]|f[cd]|::ffff:)/i.test(h)
    return h.includes(".")
  } catch {
    return false
  }
}
// Pages that only fetch data, plus same-page assets.
const passive = new Set(["data:", "blob:", "about:"])
export type Element = {
  ref: string
  tag: string
  role: string
  name: string
  type?: string
  href?: string
  value?: string
}
export type PageRead = { url: string; title: string; text: string; elements: Element[]; truncated: boolean }

// What a click or fill on this element would do, from its own words and form.
// "CP" when it would send, post, invite or share; "$" when it would pay or order.
const spends =
  /\b(?:buy|pay|purchase|checkout|check out|(?:place|submit|complete|confirm) (?:the |my |your )?order|order now|pay now|subscribe|donate|add to cart|book (?:now|it)|reserve|rent|bid|confirm (?:purchase|payment|booking|order))\b/i
const contacts =
  /\b(?:send|post|publish|tweet|reply|comment|share|invite|message|submit|email|text|dm|follow|connect|rsvp|apply|sign up|register|upload|save changes|delete|remove|unsubscribe|report|vote|like|retweet|repost)\b/i
export function clickClass(e: { name: string; type?: string; tag: string; formAction?: string }) {
  const words = [e.name, e.formAction ?? ""].join(" ")
  if (spends.test(words)) return "$" as const
  if (contacts.test(words) || e.type === "submit") return "CP" as const
  return "RIW" as const
}
export function fillClass(e: { type?: string; name: string; autocomplete?: string }) {
  if (/^cc-|card|cvc|cvv|iban|routing|account.?number/i.test((e.autocomplete ?? "") + " " + e.name))
    return "$" as const
  return "RIW" as const
}

export class Browser {
  profile: string
  executable?: string
  headless: boolean
  context?: BrowserContext
  page?: Page
  blocked = 0
  constructor(options: { profile?: string; executable?: string; headless?: boolean } = {}) {
    this.profile = options.profile ?? browserProfile()
    this.executable = options.executable ?? browserExecutable()
    this.headless = options.headless ?? true
  }
  async open() {
    if (this.page && !this.page.isClosed()) return this.page
    requireThat(this.executable, "missing-capability", "No Chromium on this machine")
    mkdirSync(this.profile, { recursive: true, mode: 0o700 })
    this.context ??= await chromium.launchPersistentContext(this.profile, {
      executablePath: this.executable,
      headless: this.headless,
      viewport: { width: 1280, height: 900 },
      acceptDownloads: false,
      args: ["--disable-features=Translate,MediaRouter", "--no-first-run", "--no-default-browser-check"],
    })
    await this.context.route("**/*", (route) => {
      const url = route.request().url()
      if (passive.has(new URL(url).protocol) || publicWeb(url)) return route.continue()
      this.blocked++
      return route.abort("blockedbyclient")
    })
    this.page = this.context.pages()[0] ?? (await this.context.newPage())
    return this.page
  }
  async goto(url: string, signal: AbortSignal) {
    requireThat(publicWeb(url), "auth", "Only public http(s) pages")
    const page = await this.open()
    signal.throwIfAborted()
    const r = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 })
    await page.waitForLoadState("networkidle", { timeout: 4000 }).catch(() => {})
    return { status: r?.status() ?? 0, ...(await this.read()) }
  }
  // Visible text and the interactive elements, each with a fresh ref.
  async read(maxText = 20_000): Promise<PageRead> {
    const page = await this.open()
    const data = await page.evaluate((max: number) => {
      const out: {
        ref: string
        tag: string
        role: string
        name: string
        type?: string
        href?: string
        value?: string
      }[] = []
      document.querySelectorAll("[data-attache-ref]").forEach((e) => e.removeAttribute("data-attache-ref"))
      const nodes = document.querySelectorAll(
        "a[href], button, input:not([type=hidden]), textarea, select, [role=button], [role=link], [role=tab], [role=menuitem], [role=checkbox], [contenteditable=true]",
      )
      let n = 0
      for (const el of Array.from(nodes)) {
        const h = el as HTMLElement
        const box = h.getBoundingClientRect()
        const style = getComputedStyle(h)
        if (!box.width || !box.height || style.visibility === "hidden" || style.display === "none") continue
        if (n >= 150) break
        const ref = "e" + ++n
        h.setAttribute("data-attache-ref", ref)
        const input = h as HTMLInputElement
        const label =
          h.getAttribute("aria-label") ||
          (input.labels && input.labels[0]?.innerText) ||
          h.innerText ||
          input.placeholder ||
          h.getAttribute("title") ||
          h.getAttribute("name") ||
          ""
        out.push({
          ref,
          tag: h.tagName.toLowerCase(),
          role: h.getAttribute("role") || h.tagName.toLowerCase(),
          name: label.replace(/\s+/g, " ").trim().slice(0, 120),
          ...(input.type ? { type: input.type } : {}),
          ...(h.tagName === "A" ? { href: (h as HTMLAnchorElement).href.slice(0, 300) } : {}),
          ...(input.type && input.type !== "password" && "value" in input && input.value
            ? { value: String(input.value).slice(0, 80) }
            : {}),
        })
      }
      const text = (document.body?.innerText ?? "").replace(/\n{3,}/g, "\n\n")
      return { title: document.title, text: text.slice(0, max), truncated: text.length > max, elements: out }
    }, maxText)
    return { url: page.url(), ...data }
  }
  // The element a ref points at, with what acting on it would mean.
  async describe(ref: string) {
    requireThat(/^e\d{1,4}$/.test(ref), "bad-input")
    const page = await this.open()
    const el = page.locator(`[data-attache-ref="${ref}"]`)
    requireThat((await el.count()) === 1, "missing-capability", "Read the page again; that element is gone")
    return el.evaluate((h: HTMLElement) => {
      const input = h as HTMLInputElement
      const form = input.form ?? h.closest("form")
      return {
        tag: h.tagName.toLowerCase(),
        type: input.type || undefined,
        name: (
          h.getAttribute("aria-label") ||
          h.innerText ||
          input.value ||
          input.placeholder ||
          h.getAttribute("name") ||
          ""
        )
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 200),
        autocomplete: input.autocomplete || undefined,
        formAction: form
          ? (form.getAttribute("action") ?? "") + " " + (form.getAttribute("method") ?? "")
          : undefined,
        href: h.tagName === "A" ? (h as HTMLAnchorElement).href : undefined,
      }
    })
  }
  async click(ref: string) {
    const page = await this.open()
    const target = await this.describe(ref)
    if (target.href) requireThat(publicWeb(target.href), "auth", "Only public http(s) pages")
    await page.locator(`[data-attache-ref="${ref}"]`).click({ timeout: 10_000 })
    await page.waitForLoadState("domcontentloaded", { timeout: 15_000 }).catch(() => {})
    await page.waitForLoadState("networkidle", { timeout: 3000 }).catch(() => {})
    return this.read()
  }
  async fill(ref: string, text: string) {
    const page = await this.open()
    await page.locator(`[data-attache-ref="${ref}"]`).fill(text, { timeout: 10_000 })
    return { ref, filled: text.length }
  }
  async screenshot(dir: string, full = false) {
    const page = await this.open()
    const png = await page.screenshot({ fullPage: full, type: "png", timeout: 20_000 })
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const path = join(dir, "shot-" + sha(png).slice(0, 12) + ".png")
    const { writeFileSync } = await import("node:fs")
    writeFileSync(path, png, { mode: 0o600 })
    return { path, bytes: png.length, url: page.url(), png }
  }
  async close() {
    await this.context?.close().catch(() => {})
    this.context = undefined
    this.page = undefined
  }
}
export const notPublic = () => new Fault("auth", "Only public http(s) pages")
