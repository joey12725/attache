import { MorningPhone, type IdentityBinding } from "./phone.ts"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { Brief, BriefItem } from "../../spec/contracts.ts"
import type { Store } from "../core/store.ts"
import type { Client } from "../surfaces/jobs.ts"
import type { Context, Handler } from "../core/runtime.ts"
import { pocket } from "./pocket.ts"
import { dateAt, day, key, offsetDate, requireThat, safeURL, sha, token } from "../core/util.ts"
import type { Compiled, Story } from "./compiler.ts"
import type { Attention } from "./attention.ts"
import { revisionOf } from "../core/inbox.ts"

type Route = {
  report: string
  revision: number
  date: string
  n: number
  hash: string
  expires: number
  revoked: boolean
  private: boolean
}
export type Access = { id: string; revision: number; item: BriefItem }
export class ReportLinks {
  store: Store
  base: string
  phone?: MorningPhone
  enablePhone(binding: IdentityBinding) {
    this.phone = new MorningPhone(this, binding)
  }
  constructor(store: Store, base: string) {
    requireThat(safeURL(base, true) && new URL(base).origin === base, "bad-input")
    this.store = store
    this.base = base
  }
  issue(report: Brief, item: BriefItem) {
    requireThat(
      report.items.some((x) => x.n === item.n && key(item) === key(x)),
      "auth",
    )
    const id = key(report.id, report.revision, item.n)
    const access = this.store.get<string>("report-path", id)
    if (access) return this.base + access
    const code = token(),
      now = this.store.clock.now(),
      expires = Date.parse(report.through) + 30 * day
    requireThat(expires > now && expires <= now + 30 * day, "expired")
    const path = "/m/" + report.date + "/" + item.n + "/" + code
    const route: Route = {
      report: report.id,
      revision: report.revision,
      date: report.date,
      n: item.n,
      hash: key(item),
      expires,
      revoked: false,
      private:
        item.sensitivity !== "shared-safe" ||
        item.evidence.some((x) => x.visibility !== "shareable-in-scope"),
    }
    this.store.tx(() => {
      this.store.put("report-route", sha(code), route, { group: report.id, due: expires })
      this.store.put("report-path", id, path, { group: report.id, due: expires })
    })
    return this.base + path
  }
  // Resolve a number only against a specific delivered edition. A missing,
  // expired or revoked route cannot be reminted by asking to open an old item.
  item(id: string, n: number) {
    const report = this.store.get<Compiled>("brief", id)
    const status = this.store.get<{ dm?: string; playing?: string }>("morning-status", id)
    if (!report || report.id !== id || !(status?.dm || status?.playing)) return
    const item = report.items[n - 1],
      story = report.selected[n - 1]
    if (!item || item.n !== n || !story || key(story.source, story.ref) !== item.key) return
    const path = this.store.get<string>("report-path", key(id, report.revision, n))
    const access = path && this.access(path, true)
    if (!access || access.id !== id || access.item.n !== n) return
    return { report, item, story, path: this.base + path }
  }
  resolve(ctx: Context, reference: ReportNumber) {
    const {
      turn,
      runtime: { settings },
    } = ctx
    const zone = settings.profile.timeZone,
      today = dateAt(turn.at, zone)
    const date =
      reference.when === "yesterday"
        ? offsetDate(today, -1)
        : reference.when === "today"
          ? today
          : reference.when
    let id = turn.selection
    if (turn.reply) {
      const r = turn.reply
      if (r.venue !== turn.venue || r.thread !== turn.thread) return
      const detail = this.store.get<{ kind: string; run: string; revision: number; edition?: string }>(
        "sent-detail",
        key(turn.actor, turn.source, r.venue, r.thread, r.message),
      )
      if (
        detail?.kind !== "report" ||
        detail.edition ||
        (id && id !== detail.run) ||
        (r.revision !== undefined && r.revision !== detail.revision)
      )
        return
      id = detail.run
    }
    const entry = this.item(id ?? key("morning", zone, date ?? today), reference.n)
    if (
      !entry ||
      (date && entry.report.date !== date) ||
      entry.report.zone !== zone ||
      Date.parse(entry.report.through) > turn.at
    )
      return
    return entry
  }
  revoke(id: string, n?: number) {
    for (const r of this.store.rows<Route>("report-route", { group: id })) {
      if (!n || r.data.n === n)
        this.store.put("report-route", r.id, { ...r.data, revoked: true }, { group: id, due: r.data.expires })
    }
  }
  access(path: string, owner: boolean): Access | undefined {
    const m = path.match(/^\/m\/(\d{4}-\d{2}-\d{2})\/([1-9]\d{0,2})\/([\w-]{32})$/)
    if (!m) return
    const route = this.store.get<Route>("report-route", sha(m[3]))
    if (
      !route ||
      route.revoked ||
      route.expires <= this.store.clock.now() ||
      route.date !== m[1] ||
      route.n !== Number(m[2]) ||
      (route.private && !owner)
    )
      return
    const brief = this.store.get<Brief>("brief", route.report)
    const item = brief?.items.find((x) => x.n === route.n)
    if (
      !item ||
      !brief ||
      brief.id !== route.report ||
      brief.date !== route.date ||
      brief.revision !== route.revision ||
      route.hash !== key(item) ||
      (!owner &&
        (item.sensitivity !== "shared-safe" ||
          item.evidence.some((e) => e.visibility !== "shareable-in-scope")))
    )
      return
    return { id: brief.id, revision: brief.revision, item }
  }
  page = async (req: IncomingMessage, res: ServerResponse, client?: Client) => {
    const url = new URL(req.url ?? "/", this.base)
    if (!url.pathname.startsWith("/m/")) return false
    let access =
      req.method === "GET" && !url.search ? this.access(url.pathname, client?.role === "owner") : undefined
    const usePhone = this.phone && (!access || req.method === "POST" || this.phone.owns(req, access))
    res.setHeader("cache-control", "private, no-store")
    res.setHeader("referrer-policy", usePhone ? "same-origin" : "no-referrer")
    res.setHeader("x-robots-tag", "noindex, nofollow")
    res.setHeader("x-content-type-options", "nosniff")
    res.setHeader(
      "content-security-policy",
      "default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action " +
        (usePhone ? "'self' https://discord.com" : "'none'"),
    )
    if (usePhone) {
      access = await this.phone!.handle(req, res, url)
      if (res.headersSent) return true
    }
    if (!access) {
      res.writeHead(404, { "content-type": "text/plain" })
      res.end("This item requires owner access or has expired.")
      return true
    }
    const { item } = access
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
    // Navigation is granted by an authenticated, revision-specific session.
    // A public scan stays a single item. Never mint a route for a neighbor.
    const current = usePhone ? this.item(access.id, item.n) : undefined
    const neighbor = (n: number) => {
      if (!current) return
      const row = this.item(current.report.id, n)
      if (row?.report.revision === current.report.revision) return new URL(row.path).pathname
    }
    res.end(
      pocket({
        item,
        signout: !!usePhone,
        prev: neighbor(item.n - 1),
        next: neighbor(item.n + 1),
        date: current?.report.date,
        total: current?.report.items.length,
      }),
    )
    return true
  }
}
const nums = [
  "zero",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
  "eleven",
  "twelve",
  "thirteen",
  "fourteen",
  "fifteen",
  "sixteen",
  "seventeen",
  "eighteen",
  "nineteen",
  "twenty",
]
export type ReportNumber = { n: number; when?: string }
const numeric = (v: string) => {
  const normalized = v.trim().replaceAll("-", " ")
  if (/^\d{1,3}$/.test(normalized)) return Number(normalized)
  const simple = nums.indexOf(normalized)
  if (simple > 0) return simple
  const [tens, ones, extra] = normalized.split(" ")
  const start = tens === "twenty" ? 20 : tens === "thirty" ? 30 : 0
  const unit = ones ? nums.indexOf(ones) : 0
  return start && !extra && unit >= 0 && unit < 10 ? start + unit : 0
}
function reference(value: string): ReportNumber | undefined {
  const m = value.match(
    /^(?:(?:(?:the |my )?(?:(today|yesterday)['’]s )?(?:morning )?report )?(?:(?:item|number|story|event) )?(?:number )?)#?(\d{1,3}|[a-z-]+(?: [a-z]+)?)(?: (?:from|on|in) (?:the |my )?(?:(\d{4}-\d\d-\d\d)|(today|yesterday)(?:['’]s)?(?: (?:morning )?report)?|(?:morning )?report))?$/,
  )
  if (!m || (m[1] && (m[3] || m[4]))) return
  const n = numeric(m[2])
  return n > 0 ? { n, when: m[1] ?? m[3] ?? m[4] } : undefined
}
export function reportPlan(text: string) {
  const m = text
    .trim()
    .toLowerCase()
    .match(/^(?:please )?(?:put|add|save) (.+) (?:to|on|in) (?:my |the |your )?calendar[.!]?$/)
  if (!m || !/(?:\b(?:report|item|story)\b|^#)/.test(m[1])) return
  return reference(m[1])
}
type Opened = (ctx: Context, report: Compiled, story: Story, item: BriefItem) => void
export function reportControl(links: ReportLinks, attention: Attention, opened?: Opened): Handler {
  return async (ctx) => {
    const { run, turn } = ctx
    const m = run.text
      .toLowerCase()
      .match(/^(open|show|thumbs up|thumbs down|like|dislike)(?: on)? (.+?)[.!?]?$/)
    if (!m) return
    const number = reference(m[2])
    if (!number) return
    const found = links.resolve(ctx, number)
    if (!found) return { text: "I can’t match that number to an available report.", failed: true }
    const { report, item: entry, story, path } = found,
      reportId = report.id
    if (["open", "show"].includes(m[1])) {
      opened?.(ctx, report, story, entry)
      return { text: entry.card, url: entry.links[0] ?? path, private: true, evidence: [entry.key] }
    }
    const dislike = m[1] === "thumbs down" || m[1] === "dislike"
    attention.seen(story, dislike ? "down" : "reacted", run.id)
    if (
      turn.audience === "owner" &&
      (!["speaker", "glasses", "clock", "discord-voice"].includes(turn.source) || turn.consent)
    )
      links.store.put(
        "feedback-reaction",
        revisionOf(run),
        {
          ref: story.ref,
          version: story.rev,
          positive: !dislike,
          feature: entry.card,
          at: links.store.clock.now(),
        },
        { due: links.store.clock.now() + day },
      )
    links.store.put("item-reaction", key(reportId, entry.key), {
      ref: story.ref,
      version: story.rev,
      positive: !dislike,
      owner: turn.actor,
      source: run.id,
      at: links.store.clock.now(),
    })
    return { text: dislike ? "I’ll leave that one out." : "Got it.", evidence: [entry.key] }
  }
}
