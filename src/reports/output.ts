import { readFileSync } from "node:fs"
import { atomic } from "../core/files.ts"
export { atomic } from "../core/files.ts"
import { join } from "node:path"
import type { Brief, Origin } from "../../spec/contracts.ts"
import {
  bounded,
  dateAt,
  day,
  instant,
  key,
  Mutex,
  offsetDate,
  parallel,
  requireThat,
  safeURL,
  sha,
} from "../core/util.ts"
import type { Store } from "../core/store.ts"
import type { Settings } from "../core/settings.ts"
import type { Memory, MemoryRecord } from "../memory/service.ts"
import type { Outbox } from "../delivery/outbox.ts"
import {
  Compiler,
  sections,
  type Assembly,
  type Compiled,
  type Section,
  type SourceWindow,
} from "./compiler.ts"
import { markdownCopy } from "./copy.ts"
import { ReportLinks } from "./links.ts"

export type Writer = (brief: Brief, signal: AbortSignal) => Promise<{ key: string; spoken: string }[]>
export type Playback = {
  id: string
  state: "playing" | "stopped" | "unknown"
  position: number
  at: number
  target: string
}
export type TV = {
  prepare: (brief: Brief, links: string[], signal: AbortSignal) => Promise<void>
  inspect: (
    id: string,
    signal: AbortSignal,
  ) => Promise<
    | {
        id: string
        digest: string
        video: boolean
        audio: boolean
        cards: number
        audience: "owner" | "shared"
        target: string
      }
    | undefined
  >
  play: (id: string, request: string, signal: AbortSignal) => Promise<void>
  observe: (target: string, signal: AbortSignal) => Promise<Playback>
  progress?: (id: string, signal: AbortSignal) => Promise<readonly [Playback, Playback]>
  fallback: (date: string, signal: AbortSignal) => Promise<{ alarm: string; date: string; ringing: boolean }>
}
export type Coverage = {
  date: string
  from: number
  through: number
  windows: Record<string, SourceWindow>
  uncovered?: Record<string, number>
}
export type ReportPorts = {
  gather: (
    q: Coverage,
    signal: AbortSignal,
  ) => Promise<Omit<Assembly, "through" | "from"> & { sampledAt?: number }>
  writers: Writer[]
  tv: TV
  target: string
  checkLink: (url: string, signal: AbortSignal) => Promise<boolean>
  repair?: (section: Section, from: string, id: string) => Promise<void>
  recovered?: (section: Section, id: string, report: Compiled, status: DeliveryStatus) => Promise<void>
}
export type DeliveryStatus = {
  id: string
  artifact?: string
  markdown?: string
  memory?: string
  dm?: string
  video?: string
  playing?: string
  fallback?: string
  linkGaps?: number
  outbox?: string
  late?: boolean
  covered?: boolean
  issues: string[]
}
function ensureCopy(path: string, content: string) {
  const digest = sha(content)
  try {
    if (sha(readFileSync(path)) === digest) return digest
  } catch {}
  return atomic(path, content)
}
export function renderText(brief: Compiled, surface: "dm" | "archive") {
  const archived = surface === "archive"
  const rows = [(archived ? "# " : "**") + "Morning · " + brief.date + (archived ? "" : "**")]
  if (brief.quality.includes("writer unavailable"))
    rows.push("Prepared from verified inputs. The usual writer was unavailable.")
  let section = ""
  for (const item of brief.items) {
    if (item.section === "jobs" && !archived) continue
    if (item.section !== section) {
      rows.push("", archived ? "## " + sections[item.section] : "**" + sections[item.section] + "**")
      section = item.section
    }
    const story = brief.selected[item.n - 1]
    const card = archived ? item.card : (story.short ?? item.card)
    const links = item.links.map(
      (link, i) => "[" + (i ? "More" : "Open") + "](" + link.replaceAll(")", "%29") + ")",
    )
    rows.push([String(item.n) + ".", markdownCopy(card), ...links].join(" "))
  }
  return rows.join("\n")
}
export function publicBrief(b: Brief): Brief {
  return {
    id: b.id,
    date: b.date,
    zone: b.zone,
    fromCutoff: b.fromCutoff,
    through: b.through,
    revision: b.revision,
    items: b.items,
    sections: b.sections,
  }
}
function artifactHash(b: Brief) {
  return sha(JSON.stringify(publicBrief(b)))
}
export class Morning {
  store: Store
  settings: Settings
  compiler: Compiler
  memory: Memory
  root: string
  ports: ReportPorts
  outbox: Outbox
  links: ReportLinks
  lock = new Mutex()
  alarmLock = new Mutex()
  constructor(options: {
    store: Store
    settings: Settings
    compiler: Compiler
    memory: Memory
    root: string
    ports: ReportPorts
    outbox: Outbox
    links: ReportLinks
  }) {
    const o = options
    this.store = o.store
    this.settings = o.settings
    this.compiler = o.compiler
    this.memory = o.memory
    this.root = o.root
    this.ports = o.ports
    this.outbox = o.outbox
    this.links = o.links
  }
  current() {
    const now = this.store.clock.now(),
      zone = this.settings.profile.timeZone,
      date = dateAt(now, zone)
    return { now, date, zone, id: key("morning", zone, date) }
  }
  paths(date: string) {
    requireThat(/^\d{4}-\d\d-\d\d$/.test(date))
    const dir = join(this.root, "reports", "morning", date.slice(0, 4))
    return { markdown: join(dir, date + ".md"), artifact: join(dir, date, "brief.json") }
  }
  async assemble(final: boolean) {
    const { now, id, date } = this.current()
    const previous = this.store.get<Compiled>("brief", id)
    if (previous) return previous
    const windows = Object.fromEntries(
      this.store.rows<SourceWindow>("morning-cursor").map((r) => [r.id, r.data]),
    )
    const uncovered = Object.fromEntries(
      this.store.rows<number>("morning-uncovered").map((r) => [r.id, r.data]),
    )
    const from = Math.min(
      now - day,
      this.store.get<number>("morning", "coverage") ??
        this.store.get<number>("morning", "first-attempt") ??
        now - day,
    )
    if (final) this.store.add("morning", "first-attempt", from)
    const input: Omit<Assembly, "through" | "from"> & { sampledAt?: number } = await bounded(45_000, (s) =>
      this.ports.gather({ date, from, through: now, windows, uncovered }, s),
    ).catch(() => ({ entries: [], feeds: [], gaps: ["Collection unavailable"] }))
    const assembly = {
      ...input,
      through: Math.min(this.store.clock.now(), Math.max(now, input.sampledAt ?? now)),
      from,
    }
    let report = this.compiler.compile(assembly)
    if (final) {
      // An unselected, superseded, muted or future story must never trigger a
      // request to its publisher. Check only rendered links and reselect when
      // one fails. Bound retries even for an entire feed of dead URLs.
      const verified = new Set<string>(),
        unavailable = new Set<string>()
      let remaining = 48
      for (let batch = 0; batch < 4 && remaining > 0; batch++) {
        const links = [...new Set(report.items.flatMap((e) => e.links))]
          .filter((url) => !verified.has(url))
          .slice(0, remaining)
        if (!links.length) break
        await parallel(links, 8, async (url) => {
          const ref = key(id, url)
          if (this.store.get("link-verified", ref)) verified.add(url)
          else if (await bounded(2500, (s) => this.ports.checkLink(url, s)).catch(() => false)) {
            verified.add(url)
            this.store.put("link-verified", ref, true, { due: now + 30 * day })
          } else unavailable.add(url)
        })
        remaining -= links.length
        report = this.compiler.compile(assembly, (url) => !unavailable.has(url))
      }
      if (report.items.some((item) => item.links.some((url) => !verified.has(url)))) {
        report = this.compiler.compile(assembly, (url) => verified.has(url))
        report.quality.push("link check budget reached")
      }
      if (unavailable.size || report.quality.includes("link check budget reached"))
        report.quality.push("unverified links withheld")
    }
    for (const [i, writer] of this.ports.writers.slice(0, 2).entries()) {
      try {
        const copy = await bounded(30_000, (s) => writer(structuredClone(publicBrief(report)), s))
        // Only approved renderings of every item. A writer cannot change facts or remove a slot.
        requireThat(
          copy.length === report.items.length &&
            copy.every(
              (x, j) =>
                x.key === report.items[j].key &&
                [report.items[j].card, report.items[j].spoken].includes(x.spoken),
            ),
        )
        report.items = report.items.map((x, j) => ({ ...x, spoken: copy[j].spoken }))
        report.writer = i === 0 ? "primary" : "alternate"
        break
      } catch {
        this.store.metric(id, "report-writer-failed", { attempt: i + 1 })
      }
    }
    if (report.writer === "deterministic" && this.ports.writers.length)
      report.quality.push("writer unavailable")
    requireThat(this.current().date === date, "expired")
    if (!final) {
      this.store.put("brief-draft", id, report, { due: now + day })
      return report
    }
    this.store.tx(() => {
      requireThat(this.store.add("brief", id, report, { group: date }), "conflict")
      this.store.remove("brief-draft", id)
      // An outage on the very first morning has no last-success watermark.
      // Remember where attempted coverage began until a receipt proves it.
      for (const f of input.feeds) if (!windows[f.id]) this.store.add("morning-uncovered", f.id, from)
      for (const x of report.items) this.links.issue(report, x)
    })
    return report
  }
  status(id: string) {
    return this.store.get<DeliveryStatus>("morning-status", id) ?? ({ id, issues: [] } as DeliveryStatus)
  }
  save(s: DeliveryStatus) {
    const old = this.status(s.id)
    if (old.fallback) s.fallback = old.fallback
    if (old.playing) s.playing = old.playing
    if (old.covered) s.covered = true
    if (!s.playing)
      for (const issue of ["clock", "playback"]) {
        if (old.issues.includes(issue) && !s.issues.includes(issue) && !(issue === "clock" && s.fallback))
          s.issues.push(issue)
      }
    this.store.put("morning-status", s.id, { ...old, ...s })
  }
  covered(report: Compiled, status: DeliveryStatus) {
    if ((status.dm || status.playing) && !status.covered) {
      this.store.tx(() => {
        for (const item of report.selected) this.compiler.attention.seen(item, "shown", report.id)
        if (report.contact) this.compiler.contacts.shown(report.contact, report.id)
        for (const [source, window] of Object.entries(report.watermarks)) {
          const old = this.store.get<SourceWindow>("morning-cursor", source)
          if (!old || old.through <= window.through) this.store.put("morning-cursor", source, window)
          this.store.remove("morning-uncovered", source)
        }
        if (Object.keys(report.watermarks).length)
          this.store.put("morning", "coverage", Date.parse(report.through))
        status.covered = true
        this.save(status)
      })
    }
  }
  async run(options: { draft?: boolean; alarm?: boolean } = {}) {
    const { id, date, zone, now } = this.current()
    return this.lock.with(id, async () => {
      const report = await this.assemble(!options.draft)
      const status = this.status(id)
      if (options.draft) return { report, status }
      requireThat(report.date === date && report.id === id && date === this.current().date, "expired")
      const paths = this.paths(date),
        content = renderText(report, "archive")
      const record: MemoryRecord = {
        id,
        channel: "morning.reports",
        actor: "assistant",
        thread: id,
        kind: "report",
        version: report.revision,
        observed: Date.parse(report.through),
        known: Date.parse(report.through),
        visibility: "private",
        content,
        confidence: 1,
        attributes: { date, checksum: sha(content) },
      }
      const origin: Origin = {
        principal: this.settings.profile.principalRef,
        installation: this.settings.installation,
        surface: "discord",
        venue: this.settings.privateVenue,
        message: id,
        audience: "owner",
      }
      status.issues = []
      const check = async (name: string, fn: () => Promise<void>) => {
        try {
          await fn()
        } catch {
          status.issues.push(name)
        }
        this.save(status)
      }
      const valid = () =>
        this.current().date === date && this.store.get<Brief>("brief", id)?.revision === report.revision
      await Promise.all([
        check("artifact", async () => {
          status.artifact = undefined
          status.artifact = ensureCopy(paths.artifact, JSON.stringify(publicBrief(report), null, 2) + "\n")
        }),
        check("archive", async () => {
          status.markdown = undefined
          status.markdown = ensureCopy(paths.markdown, content)
        }),
        check("memory", async () => {
          if (!status.memory) {
            requireThat((await this.memory.remember(record)) === "verified", "unavailable")
            status.memory = sha(content)
          }
        }),
        check("dm", async () => {
          if (status.dm) return
          status.outbox = this.outbox.stage({
            ref: id,
            origin,
            revision: report.revision,
            text: renderText(report, "dm"),
            kind: "report",
          })
          requireThat((await this.outbox.flush(status.outbox, valid)) === "delivered", "partial")
          status.dm = key(this.outbox.letters(status.outbox).map((x) => x.receipt))
          status.late = this.store.clock.now() > instant(date, this.settings.morning.dmBy, zone)
        }),
        check("links", async () => {
          const links = [...new Set(report.items.flatMap((x) => x.links))]
          const gaps = await Promise.all(
            links.map(async (url) => {
              const ref = key(id, url)
              if (this.store.get("link-verified", ref)) return false
              if (
                !safeURL(url, true) ||
                !(await bounded(2500, (s) => this.ports.checkLink(url, s)).catch(() => false))
              )
                return true
              this.store.put("link-verified", ref, true, { due: now + 30 * day })
              return false
            }),
          )
          status.linkGaps = gaps.filter(Boolean).length
          requireThat(!status.linkGaps, "partial")
        }),
        check("tv", async () => {
          if (status.video) return
          const tv = this.ports.tv
          const view = async () => bounded(4000, (s) => tv.inspect(id, s))
          let ready = await view()
          if (
            !ready ||
            ready.digest !== artifactHash(report) ||
            !ready.audio ||
            !ready.video ||
            ready.cards !== report.items.length
          ) {
            requireThat(valid(), "expired")
            await bounded(300_000, (s) =>
              tv.prepare(
                publicBrief(report),
                report.items.map((x) => this.links.issue(report, x)),
                s,
              ),
            )
            ready = await view()
          }
          requireThat(
            ready &&
              ready.id === id &&
              ready.target === this.ports.target &&
              ready.digest === artifactHash(report) &&
              ready.video &&
              ready.audio &&
              ready.cards === report.items.length &&
              (ready.audience === "owner" || report.items.every((i) => i.sensitivity === "shared-safe")),
            "partial",
          )
          status.video = ready.digest
        }),
      ])
      this.covered(report, status)
      const yesterday = this.store.get<Compiled>("brief", key("morning", zone, offsetDate(date, -1)))
      for (const section of Object.keys(sections) as Section[]) {
        if (section === "skipped") continue
        if (report.sections[section] === "present") {
          const repair = this.store.get<string>("section-repair", section)
          if (repair)
            await check("repair", async () => {
              await this.ports.recovered?.(section, repair, report, status)
              this.store.remove("section-repair", section)
            })
          continue
        }
        if (
          !this.ports.repair ||
          report.sections[section] !== "degraded" ||
          yesterday?.sections[section] !== "degraded" ||
          this.store.get("section-repair", section)
        )
          continue
        await check("repair", async () => {
          const repair = key("missing-section", section, yesterday.date)
          await this.ports.repair!(section, yesterday.date, repair)
          this.store.put("section-repair", section, repair)
        })
      }
      if (options.alarm && !status.playing) {
        const alarm = await this.alarm()
        Object.assign(status, alarm)
      }
      this.save(status)
      return { report, status }
    })
  }
  // The clock may call this even if collection, rendering or delivery hung.
  async alarm() {
    return this.alarmLock.with("wake", () => this.play())
  }
  private async play() {
    const { id, date, now } = this.current(),
      { tv, target } = this.ports
    const status = this.status(id)
    if (status.playing) return status
    try {
      const report = this.store.get<Compiled>("brief", id)
      requireThat(report?.date === date && status.video === artifactHash(report), "unavailable")
      const ready = await bounded(tv.progress ? 5000 : 1000, (s) => tv.inspect(id, s))
      requireThat(
        ready?.id === id &&
          ready.digest === status.video &&
          ready.target === target &&
          ready.audience === "owner" &&
          ready.audio &&
          ready.video,
        "unavailable",
      )
      const observed = () => bounded(2500, (s) => tv.observe(target, s))
      const previous = await observed()
      if (previous.id !== id || previous.state !== "playing" || previous.at < now - 20000)
        await bounded(tv.progress ? 5000 : 1500, (s) => tv.play(id, key(id, "alarm"), s))
      const [a, b] = tv.progress
        ? await bounded(42000, (s) => tv.progress!(id, s))
        : [await observed(), await observed()]
      requireThat(
        [a, b].every(
          (x) =>
            x.id === id &&
            x.target === target &&
            x.state === "playing" &&
            x.at >= now - (tv.progress ? 20000 : 5000),
        ) &&
          b.at > a.at &&
          b.position > a.position &&
          this.current().date === date,
        "partial",
      )
      status.playing = key(a, b)
      this.covered(report, status)
      status.issues = status.issues.filter((i) => i !== "playback" && i !== "clock")
    } catch {
      if (!status.issues.includes("playback")) status.issues.push("playback")
      if (!status.fallback)
        try {
          const alarm = await bounded(2000, (s) => tv.fallback(date, s))
          requireThat(alarm.date === date && alarm.ringing && alarm.alarm, "unknown")
          status.fallback = alarm.alarm
        } catch {
          if (!status.issues.includes("clock")) status.issues.push("clock")
        }
    }
    this.save(status)
    return status
  }
}
