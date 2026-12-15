import { existsSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve, sep } from "node:path"
import { z } from "zod"
import { Browser, clickClass, fillClass, publicWeb } from "../adapters/browser.ts"
import { describeImage, generateImage, readImage } from "../adapters/imaging.ts"
import { envLogin, openVault, readEnvFile, type SearchingVault } from "../adapters/infisical.ts"
import { PrinterReads, type HaState } from "../adapters/printer-reads.ts"
import { SessionSearch, type SqlReader } from "../adapters/sessions.ts"
import { SkillLibrary } from "../adapters/skills.ts"
import { T3Mobile } from "../adapters/t3-mobile.ts"
import { hasSandbox, Workspace } from "../adapters/workspace.ts"
import type { HomeStates } from "../adapters/service-reads.ts"
import { Fault, failure, iso, key, requireThat } from "../core/util.ts"
import type { Context } from "../core/runtime.ts"
import { ownerSurfaces } from "../tools/daily.ts"
import type { Registry, Tool } from "../tools/registry.ts"
import { home, type ResolvedLab } from "./config.ts"
import type { EffectClass, EffectGate } from "./effects.ts"

// The rest of the assistant's toolbox for the connected lab: a sandboxed
// workbench (terminal, files, code), its skill library, a browser with
// Attaché's own profile, vision and image generation on the subscription,
// session history, printer status and T3 delegation. Every call is receipted
// by the effect gate. Work inside the sandbox, the browser's local state and
// a T3 thread in the lab's scratch project are reversible internal writes and
// run; a click that would send, post or pay goes to the sink; printing is
// physical and refused.
export const workbenchPermissions = ["workbench", "skills", "browser", "images", "history", "printers", "t3"]

export type WorkbenchClients = {
  workspace?: Workspace
  skills?: SkillLibrary
  browser?: Browser
  images: { out: string; roots: string[] }
  sessions?: SessionSearch
  printers?: PrinterReads
  t3?: { client: T3Mobile; project?: string; family?: string }
  output: string
}

// Extra lab values: the T3 machine address, a printer's LAN address and the
// T3 project the lab may start work in. They live in the private lab file.
export async function workbenchEnv(file = home("~/.config/attache/lab.env")) {
  const fromFile = await readEnvFile(process.env.ATTACHE_LAB_ENV ?? file).catch(
    () => ({}) as Record<string, string>,
  )
  const v = (n: string) => process.env[n] ?? fromFile[n]
  return {
    t3Url: v("ATTACHE_LAB_T3_URL"),
    t3Project: v("ATTACHE_LAB_T3_PROJECT"),
    t3Family: v("ATTACHE_LAB_T3_FAMILY"),
    k2Host: v("ATTACHE_LAB_K2_HOST"),
  }
}
// The lab vault with the one extra handle these tools read: the T3 Code desktop credential.
export function workbenchVault(lab: ResolvedLab): SearchingVault {
  return openVault({
    base: lab.vault.url,
    login: envLogin(lab.vault.login),
    projectId: lab.vault.projectId,
    environment: lab.vault.environment,
    handles: { "t3.desktop": { name: "T3_DESKTOP_TOKEN" } },
    paths: lab.vault.paths,
  })
}
export async function workbenchClients(
  lab: ResolvedLab,
  options: { memory?: SqlReader; home?: HomeStates; vault?: SearchingVault; now?: () => number } = {},
): Promise<WorkbenchClients> {
  const env = await workbenchEnv()
  const output = lab.output
  const t3Vault = env.t3Url ? (options.vault ?? workbenchVault(lab)) : undefined
  const homeStates = options.home
  return {
    workspace: hasSandbox() ? new Workspace() : undefined,
    skills: SkillLibrary.open(),
    browser: new Browser(),
    images: {
      out: join(output, "images"),
      roots: [
        join(output, "images"),
        join(output, "browser"),
        new Workspace().root,
        join(homedir(), ".t3/userdata/attachments"),
      ],
    },
    sessions: new SessionSearch({
      memory: options.memory,
      localFiles: SessionSearch.labFiles(output),
      now: options.now,
    }),
    printers: new PrinterReads({
      states: homeStates ? (s) => homeStates.all(s) as Promise<HaState[]> : undefined,
      k2Host: env.k2Host,
    }),
    t3:
      env.t3Url && t3Vault
        ? {
            client: new T3Mobile(env.t3Url, (s) => t3Vault.resolve("t3.desktop", s)),
            project: env.t3Project,
            family: env.t3Family,
          }
        : undefined,
    output,
  }
}

const base = { version: 1, surfaces: ownerSurfaces, private: true, idempotency: "pure" as const }
const read = { ...base, effect: "read" as const }
const prepare = { ...base, effect: "prepare" as const }
const any = z.unknown()
const ref = (...parts: unknown[]) => [key(...parts)]
// A task folder per session unless the model names an earlier one.
const taskOf = (ctx: Context, task?: string) =>
  task ??
  "s-" +
    key(ctx.run.session)
      .slice(0, 12)
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "x")
const taskName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/)
  .optional()
const inside = (path: string, roots: string[]) => {
  if (!existsSync(path)) return false
  const real = realpathSync(path)
  return roots.some(
    (r) => existsSync(r) && (real === realpathSync(r) || real.startsWith(realpathSync(r) + sep)),
  )
}
async function fetchImage(url: string, signal: AbortSignal) {
  let at = url
  for (let hop = 0; hop < 4; hop++) {
    requireThat(publicWeb(at) && at.startsWith("https://"), "auth", "Only public HTTPS images")
    const r = await fetch(at, {
      redirect: "manual",
      signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      headers: {
        "user-agent":
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140 Safari/537.36 Attache/1",
      },
    })
    if (r.status >= 300 && r.status < 400 && r.headers.get("location")) {
      at = new URL(r.headers.get("location")!, at).toString()
      continue
    }
    requireThat(r.ok, "unavailable", "The image link answered HTTP " + r.status)
    requireThat(/^image\//.test(r.headers.get("content-type") ?? ""), "bad-input", "Not an image")
    const buf = Buffer.from(await r.arrayBuffer())
    requireThat(buf.length <= 20_000_000, "bad-input", "Image too large")
    return buf
  }
  throw new Fault("bad-input", "Too many redirects")
}
const linksIn = (text: string) =>
  text.match(/https:\/\/[^\s<>"']+/gi)?.map((u) => u.replace(/[).,!?]+$/, "")) ?? []

export function registerWorkbenchTools(reg: Registry, c: WorkbenchClients, gate: EffectGate) {
  const names: string[] = []
  const add = <I, R>(tool: Tool<I, R>) => {
    reg.register(tool)
    names.push(tool.name)
  }
  // A reversible write the lab lets through, receipted like a read.
  const riw = async <T>(tool: string, target: string, why: string, fn: () => Promise<T>): Promise<T> => {
    const start = performance.now()
    try {
      const v = await fn()
      gate.record({
        tool,
        target,
        class: "RIW",
        verdict: "allowed",
        reason: why,
        state: "ok",
        ms: Math.round(performance.now() - start),
      })
      return v
    } catch (err) {
      gate.record({
        tool,
        target,
        class: "RIW",
        verdict: "failed",
        reason: why,
        state: failure(err),
        ms: Math.round(performance.now() - start),
      })
      throw err
    }
  }
  const sinkOr = (tool: string, target: string, cls: EffectClass, payload: unknown, why: string) =>
    gate.sink(tool, target, cls, payload, why)

  const { workspace } = c
  if (workspace) {
    add({
      ...prepare,
      name: "workspace_run",
      permission: "workbench",
      deadline: 150_000,
      description:
        "Run code in the assistant's sandboxed workbench: a private task folder at /work with python3, node, git, jq, curl and the usual Unix tools, no network, no secrets, at most two minutes. language is bash (default), python or node; script is the code itself. Use it to compute, convert files, parse data or run code. Files persist in the task folder for the rest of the session; pass the same task name to continue earlier work.",
      input: z
        .object({
          script: z.string().min(1).max(20_000),
          language: z.enum(["bash", "python", "node"]).optional(),
          task: taskName,
          seconds: z.int().min(1).max(120).optional(),
          stdin: z.string().max(200_000).optional(),
        })
        .strict(),
      result: any,
      execute: (q, ctx) => {
        const task = taskOf(ctx, q.task)
        return riw("workspace_run", "workspace:" + task, "sandboxed task folder", async () => {
          // Python and Node code is saved in the task folder and run from there.
          let script = q.script
          if (q.language === "python" || q.language === "node") {
            const file = ".run/main." + (q.language === "python" ? "py" : "mjs")
            workspace.write(task, file, q.script)
            script = (q.language === "python" ? "python3 " : "node ") + file
          }
          const r = await workspace.run(task, script, ctx.signal, q.seconds, q.stdin)
          const killed = r.timedOut
            ? "time limit"
            : r.exit === null && r.signal
              ? "resource limit (" + r.signal + ")"
              : undefined
          return { task, ...r, ...(killed ? { killed } : {}) }
        })
      },
      verify: (_r, q) => ref("workspace_run", q.script, Date.now()),
    })
    add({
      ...prepare,
      name: "workspace_write",
      permission: "workbench",
      deadline: 10_000,
      description:
        "Write (or append to) a text file in the sandboxed task folder. Paths are relative to /work. To change part of an existing file use workspace_patch.",
      input: z
        .object({
          path: z.string().min(1).max(300),
          content: z.string().max(2_000_000),
          append: z.boolean().optional(),
          task: taskName,
        })
        .strict(),
      result: any,
      execute: async (q, ctx) => {
        const task = taskOf(ctx, q.task)
        return riw("workspace_write", "workspace:" + task, "sandboxed task folder", async () => ({
          task,
          ...workspace.write(task, q.path, q.content, q.append),
        }))
      },
      verify: (_r, q) => ref("workspace_write", q.path, Date.now()),
    })
    add({
      ...prepare,
      name: "workspace_patch",
      permission: "workbench",
      deadline: 10_000,
      description: "Replace one exact, unique piece of text in a file in the sandboxed task folder.",
      input: z
        .object({
          path: z.string().min(1).max(300),
          find: z.string().min(1).max(100_000),
          replace: z.string().max(200_000),
          task: taskName,
        })
        .strict(),
      result: any,
      execute: async (q, ctx) => {
        const task = taskOf(ctx, q.task)
        return riw("workspace_patch", "workspace:" + task, "sandboxed task folder", async () => ({
          task,
          ...workspace.patch(task, q.path, q.find, q.replace),
        }))
      },
      verify: (_r, q) => ref("workspace_patch", q.path, Date.now()),
    })
    add({
      ...read,
      name: "workspace_files",
      permission: "workbench",
      deadline: 10_000,
      description:
        "Read files in the sandboxed task folder: with path, that file's text (offset for long files); with pattern, matching lines across the folder; with neither, the file list.",
      input: z
        .object({
          path: z.string().min(1).max(300).optional(),
          pattern: z.string().min(1).max(200).optional(),
          offset: z.int().min(0).optional(),
          task: taskName,
        })
        .strict(),
      result: any,
      execute: (q, ctx) => {
        const task = taskOf(ctx, q.task)
        return gate.read("workspace_files", "workspace:" + task, async () => {
          if (q.path) return { task, ...workspace.read(task, q.path, q.offset ?? 0) }
          if (q.pattern) return { task, matches: workspace.search(task, q.pattern) }
          return { task, ...workspace.usage(task) }
        })
      },
      verify: (_r, q) => ref("workspace_files", q, Date.now()),
    })
  }

  const { skills } = c
  if (skills) {
    add({
      ...read,
      name: "skill_search",
      permission: "skills",
      deadline: 5_000,
      description:
        "Search the assistant's skill library: procedures it has learned (for example home, server, printing, media, Plane, T3, email, travel, research, writing, design and data work). Returns matching skill names with descriptions. Then read one with skill_view.",
      input: z
        .object({ query: z.string().trim().min(2).max(200), limit: z.int().min(1).max(15).optional() })
        .strict(),
      result: any,
      // The best match's procedure comes along, so one call is usually enough to act on it.
      execute: (q) =>
        gate.read("skill_search", "skills:index", async () => {
          const hits = skills.search(q.query, q.limit ?? 8)
          const top = hits[0] ? skills.view(hits[0].name) : undefined
          return {
            hits,
            ...(top
              ? {
                  top: {
                    name: top.name,
                    files: top.files,
                    procedure: top.content.replace(/^---\n[\s\S]*?\n---\n/, "").slice(0, 7000),
                  },
                }
              : {}),
          }
        }),
      verify: (_r, q) => ref("skill_search", q.query),
    })
    add({
      ...read,
      name: "skill_view",
      permission: "skills",
      deadline: 5_000,
      description:
        "Read one of the assistant's skills: its full procedure (SKILL.md) or one of its listed reference files or scripts. Follow it when doing that kind of work.",
      input: z
        .object({ name: z.string().trim().min(2).max(120), file: z.string().min(1).max(300).optional() })
        .strict(),
      result: any,
      execute: (q) => gate.read("skill_view", "skills:" + q.name, async () => skills.view(q.name, q.file)),
      verify: (r) => [String((r as { provenance: { source_sha256: string } }).provenance.source_sha256)],
    })
  }

  const { browser } = c
  if (browser) {
    add({
      ...read,
      name: "browser_open",
      permission: "browser",
      deadline: 45_000,
      description:
        "Open a public web page in the assistant's own browser (it keeps sign-ins the owner made in it) and read it: title, visible text and the interactive elements with refs (e1, e2, ...) for browser_act. Use for pages that need JavaScript, a login or interaction; web_read is lighter for plain articles.",
      input: z.object({ url: z.string().min(8).max(2000) }).strict(),
      result: any,
      execute: (q, ctx) =>
        gate.read("browser_open", publicWeb(q.url) ? new URL(q.url).origin : "refused", () =>
          browser.goto(q.url, ctx.signal),
        ),
      verify: (_r, q) => ref("browser_open", q.url, Date.now()),
    })
    add({
      ...prepare,
      name: "browser_act",
      permission: "browser",
      deadline: 45_000,
      description:
        "Act on the page open in the assistant's browser: read it again, click an element by ref, fill a field by ref, or take a screenshot (optionally asking a question about it). Clicks that would send, post, invite or pay are recorded in this lab, not performed; say so plainly.",
      input: z
        .object({
          action: z.enum(["read", "click", "fill", "screenshot"]),
          ref: z
            .string()
            .regex(/^e\d{1,4}$/)
            .optional(),
          text: z.string().max(5000).optional(),
          question: z.string().max(1000).optional(),
          full_page: z.boolean().optional(),
        })
        .strict(),
      result: any,
      execute: async (q, ctx) => {
        if (q.action === "read") return gate.read("browser_act", "browser:read", () => browser.read())
        if (q.action === "screenshot")
          return gate.read("browser_act", "browser:screenshot", async () => {
            const shot = await browser.screenshot(join(c.output, "browser"), q.full_page)
            const seen = q.question ? await describeImage(shot.png, q.question, ctx.signal) : undefined
            return { path: shot.path, bytes: shot.bytes, url: shot.url, ...(seen ? { vision: seen } : {}) }
          })
        requireThat(q.ref, "bad-input", "Name the element ref from the last read")
        const target = await browser.describe(q.ref)
        const page = browser.page?.url() ?? ""
        const origin = publicWeb(page) ? new URL(page).origin : "page"
        if (q.action === "fill") {
          requireThat(q.text !== undefined, "bad-input", "Give the text to fill")
          const cls = fillClass(target)
          if (cls !== "RIW")
            return sinkOr(
              "browser_act",
              origin + ":fill",
              cls,
              { ref: q.ref, field: target.name, chars: q.text.length },
              "Payment details are never typed in the lab",
            )
          return riw("browser_act", origin + ":fill", "local form state", () => browser.fill(q.ref!, q.text!))
        }
        const cls = clickClass(target)
        if (cls !== "RIW")
          return sinkOr(
            "browser_act",
            origin + ":click",
            cls,
            { ref: q.ref, element: target, page },
            cls === "$" ? "Would spend money" : "Would send, post or change something others see",
          )
        return riw("browser_act", origin + ":click", "navigation", () => browser.click(q.ref!))
      },
      verify: (_r, q) => ref("browser_act", q, Date.now()),
    })
  }

  add({
    ...read,
    name: "image_describe",
    permission: "images",
    deadline: 150_000,
    description:
      "Look at an image and answer a question about it: a photo or screenshot the owner sent (its https link from this message), a browser screenshot, or an image file in the workbench. Returns the answer, a description and any text read from the image.",
    input: z
      .object({
        source: z.string().min(3).max(2000),
        question: z.string().max(2000).optional(),
        task: taskName,
      })
      .strict(),
    result: any,
    execute: (q, ctx) =>
      gate.read(
        "image_describe",
        q.source.startsWith("https://") ? new URL(q.source).origin : "local-image",
        async () => {
          let bytes: Buffer
          if (q.source.startsWith("https://")) {
            requireThat(
              linksIn(ctx.run.text).includes(q.source),
              "auth",
              "Only an image link from this request",
            )
            bytes = await fetchImage(q.source, ctx.signal)
          } else {
            const path =
              q.source.startsWith("/work/") || !q.source.startsWith("/")
                ? join(new Workspace().root, taskOf(ctx, q.task), q.source.replace(/^\/work\//, ""))
                : resolve(q.source)
            requireThat(
              inside(path, c.images.roots) && statSync(path).isFile(),
              "auth",
              "Only images in the workbench, the lab's images or browser shots, or the owner's attachments",
            )
            bytes = readImage(path)
          }
          return describeImage(bytes, q.question ?? "", ctx.signal)
        },
      ),
    verify: (_r, q) => ref("image_describe", q.source, Date.now()),
  })
  add({
    ...prepare,
    name: "image_generate",
    permission: "images",
    deadline: 320_000,
    description:
      "Generate one image from a description with the subscription's image model (illustrations, character art, memes, mockups). Returns the saved file; in this lab it is not posted anywhere.",
    input: z.object({ prompt: z.string().trim().min(3).max(4000) }).strict(),
    result: any,
    execute: (q, ctx) =>
      riw("image_generate", "codex:image_generation", "subscription image, saved locally", () =>
        generateImage(q.prompt, c.images.out, ctx.signal),
      ),
    verify: (r) => [String((r as { sha256: string }).sha256)],
  })

  const { sessions } = c
  if (sessions) {
    add({
      ...read,
      name: "session_search",
      permission: "history",
      deadline: 30_000,
      description:
        "Search past conversations by words: agent sessions held in the memory store (such as Hermes-agent), T3 Code threads, and Attaché's own sessions. Returns matching sessions newest first with the lines that matched. Use when the owner refers to something discussed before.",
      input: z
        .object({
          query: z.string().trim().min(3).max(200),
          days: z.int().min(1).max(400).optional(),
          source: z.enum(["all", "hermes", "t3", "attache"]).optional(),
        })
        .strict(),
      result: any,
      execute: (q, ctx) =>
        gate.read("session_search", "sessions:" + (q.source ?? "all"), () => sessions.search(q, ctx.signal)),
      verify: (_r, q) => ref("session_search", q, Date.now()),
    })
  }

  const { printers } = c
  if (printers) {
    add({
      ...read,
      name: "printer_status",
      permission: "printers",
      deadline: 25_000,
      description:
        "Read the configured 3D printers: a Bambu A1 (state, job, progress, temperatures, AMS trays) and a Creality K2 Plus (state, file, progress, temperatures), or the K2's CFS filament slots. Read-only.",
      input: z.object({ printer: z.enum(["a1", "k2", "both", "cfs"]) }).strict(),
      result: any,
      execute: (q, ctx) =>
        gate.read("printer_status", "printer:" + q.printer, async () => {
          if (q.printer === "a1") return printers.a1(ctx.signal)
          if (q.printer === "k2") return printers.k2(ctx.signal)
          if (q.printer === "cfs") return printers.cfs(ctx.signal)
          const [a1, k2] = await Promise.allSettled([printers.a1(ctx.signal), printers.k2(ctx.signal)])
          return {
            a1: a1.status === "fulfilled" ? a1.value : { error: failure(a1.reason) },
            k2: k2.status === "fulfilled" ? k2.value : { error: failure(k2.reason) },
          }
        }),
      verify: (_r, q) => ref("printer_status", q.printer, Date.now()),
    })
    add({
      ...prepare,
      name: "printer_print",
      permission: "printers",
      deadline: 5_000,
      description:
        "Start a print on the A1 or K2. Printing is a physical action: in this lab it is always refused and recorded; say so plainly.",
      input: z.object({ printer: z.enum(["a1", "k2"]), file: z.string().min(1).max(300) }).strict(),
      result: any,
      execute: async (q) => {
        const reason = "Printing is physical; the lab never starts a print"
        gate.record({
          tool: "printer_print",
          target: "printer:" + q.printer,
          class: "PHY",
          verdict: "denied",
          reason,
        })
        return { printer: q.printer, file: q.file, done: false, refused: reason }
      },
      verify: (_r, q) => ref("printer_print", q, Date.now()),
    })
  }

  const t3 = c.t3
  if (t3) {
    add({
      ...read,
      name: "t3_status",
      permission: "t3",
      credential: "t3.desktop",
      deadline: 45_000,
      description:
        "Read T3 Code on the owner's desktop: threads (the default view; newest activity first; filter by project id or title words; running true for only active ones), one thread's runs and latest messages by id, or the project list. Read-only.",
      input: z
        .object({
          view: z.enum(["threads", "thread", "projects", "session"]).optional(),
          id: z.string().max(200).optional(),
          project: z.string().max(80).optional(),
          query: z.string().max(80).optional(),
          running: z.boolean().optional(),
        })
        .strict(),
      result: any,
      execute: (q, ctx) =>
        gate.read<unknown>("t3_status", "t3:" + (q.view ?? "threads"), async () => {
          if (q.view === "session") return t3.client.session(ctx.signal)
          if (q.view === "projects") return t3.client.projects(ctx.signal)
          if (q.view === "thread" || (q.id && !q.view)) {
            requireThat(q.id, "bad-input", "Give the thread id")
            return t3.client.thread(q.id, ctx.signal)
          }
          const r = await t3.client.threads(ctx.signal, {
            project: q.project || undefined,
            query: q.query || undefined,
            limit: 40,
          })
          if (!q.running) return { ...r, threads: r.threads.slice(0, 15) }
          const live = r.threads.filter(
            (t) => t.running || /running|starting|preparing/i.test(t.status ?? ""),
          )
          return { total: live.length, threads: live }
        }),
      verify: (_r, q) => ref("t3_status", q, Date.now()),
    })
    add({
      ...prepare,
      name: "t3_start",
      permission: "t3",
      credential: "t3.desktop",
      deadline: 120_000,
      description:
        "Start a coding or build task as a new T3 Code thread in the lab's scratch project on the owner's desktop. Give a clear title and a complete brief. Returns the thread to check with t3_status.",
      input: z
        .object({ title: z.string().trim().min(3).max(120), brief: z.string().trim().min(20).max(20_000) })
        .strict(),
      result: any,
      execute: async (q, ctx) => {
        if (!t3.project)
          return sinkOr(
            "t3_start",
            "t3:launchThread",
            "RIW",
            { title: q.title, chars: q.brief.length },
            "No lab T3 project is named (ATTACHE_LAB_T3_PROJECT)",
          )
        return riw("t3_start", "t3:" + t3.project, "thread in the lab's scratch project", async () => {
          const models = await t3.client.models(ctx.signal)
          const want = (t3.family ?? "").toLowerCase()
          const provider =
            models.providers.find(
              (p) => p.enabled !== false && p.installed !== false && p.driver === "codex" && p.models.length,
            ) ?? models.providers.find((p) => p.enabled !== false && p.models.length)
          requireThat(provider, "missing-capability", "No ready T3 provider")
          const model =
            (want && provider.models.find((m) => m.toLowerCase().includes(want))) || provider.models[0]
          const r = await t3.client.launch(
            {
              projectId: t3.project!,
              title: q.title,
              text: q.brief,
              model: { instanceId: provider.instanceId, model, provider: provider.driver },
            },
            ctx.signal,
          )
          return { project: t3.project, provider: provider.instanceId, model, at: iso(Date.now()), ...r }
        })
      },
      verify: (r) => [
        String((r as { commandId?: string; sink?: string }).commandId ?? (r as { sink?: string }).sink),
      ],
    })
  }
  return names
}

// Words that point the lab's first decision at these tools.
export const workbenchRanks: [RegExp, string[]][] = [
  [
    /\b(?:run|script|python|code|compute|calculate|convert|parse|csv|json|terminal|shell|bash)\b/i,
    ["workspace_run", "workspace_write", "workspace_files"],
  ],
  [/\b(?:skill|procedure|how do (?:i|you|we)|runbook|steps? to|playbook)\b/i, ["skill_search", "skill_view"]],
  [/\b(?:browser|website|log ?in|sign ?in|click|fill|form|screenshot)\b/i, ["browser_open", "browser_act"]],
  [
    /\b(?:image|photo|picture|screenshot|pic|draw|generate|illustrat\w*|meme)\b/i,
    ["image_describe", "image_generate"],
  ],
  [
    /\b(?:we (?:talked|discussed|said)|earlier|last (?:time|week)|remember when|previous(?:ly)?|conversation|session)\b/i,
    ["session_search"],
  ],
  [
    /\b(?:printers?|printing|print job|a1|k2|cfs|ams|filament|bambu|creality|nozzle)\b/i,
    ["printer_status", "printer_print"],
  ],
  [/\b(?:t3|thread|coding agent|codex|build (?:me|a|it)|worker)\b/i, ["t3_status", "t3_start"]],
]
