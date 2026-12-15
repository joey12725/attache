import { createInterface } from "node:readline"
import { resolve, join } from "node:path"
import { localStartup } from "./fixture/startup.ts"
import { existsSync, lstatSync } from "node:fs"
import { helpText, localFile, savePrivateMedia } from "./fixture/console.ts"
import { examplePromises } from "./fixture/promises.ts"
import { sampleIdea } from "./fixture/idea.ts"
import { fixture } from "./fixture/app.ts"
import { SubscriptionProvider } from "./fixture/model.ts"
import { desktopSession } from "./providers/codex.ts"
import { subscriptionScan } from "./delivery/scan.ts"
import { subscriptionReader } from "./fixture/documents.ts"
import { exportResult, localWorkLinks } from "./fixture/export.ts"
import { portableEdition, sampleBrief, sampleSources } from "./fixture/show.ts"
import { exportSources, localSource, samplePages, sourcePage } from "./fixture/sources.ts"
import { serve } from "./core/server.ts"
import { blockedBy } from "./core/queue.ts"
import { lifecycle } from "./core/lifecycle.ts"
import { fileSecrets } from "./adapters/http.ts"
import { failure, key, requireThat } from "./core/util.ts"
import type { Input, Message, Run, Child } from "./core/types.ts"
import { showHTML } from "./reports/show.ts"
import { atomic, publicBrief, renderText } from "./reports/output.ts"
import type { Compiled } from "./reports/compiler.ts"
import { assistantName } from "./core/names.ts"

process.umask(0o077)
if (process.argv.includes("--help")) {
  console.log(helpText)
  process.exit(0)
}
const listen = process.argv.includes("--serve")
const fresh = process.argv.includes("--fresh")
if (listen && fresh) {
  process.stderr.write(
    "Fresh labs are for interactive sessions. Use npm run local-api for the local service.\n",
  )
  process.exit(2)
}
const useCodex = process.argv.includes("--codex")
const handle = localStartup(process.env.ATTACHE_HOME ?? (useCodex ? ".state/codex" : undefined), {
  fresh,
  init: listen && process.argv.includes("--init"),
})
const { root } = handle
if (fresh) process.stderr.write("Fresh lab saved in " + JSON.stringify(root) + "\n")
const port = Number(process.env.ATTACHE_PORT ?? 7437)
const lab = fixture(root, { auto: listen })
if (!listen) sampleIdea(lab.install, lab.cal)
const catalog = useCodex ? desktopSession(lab.store) : undefined
const subscription = useCodex
  ? await SubscriptionProvider.open({ catalog }).catch((err: unknown) => {
      process.stderr.write(
        failure(err) === "model-changed"
          ? "The Codex catalog lost a newer release. Check npm run models before retrying.\n"
          : "Codex subscription unavailable. Check codex login status and sign in with ChatGPT.\n",
      )
      lab.close()
      handle.close()
      process.exit(2)
    })
  : undefined
if (subscription) {
  lab.install.agent.options.provider = subscription
  lab.install.wiring.analyze = subscriptionReader(subscription)
  lab.install.wiring.scan = subscriptionScan(catalog)
  process.stderr.write(
    "Using the signed-in Codex subscription. Chat, relevant context and selected documents can reach Codex. Rooms, memory and delivery are simulated.\n",
  )
}
const morning = lab.install.morning!
const fromDate = (date: string) =>
  lab.store.get<Compiled>("brief", key("morning", lab.app.settings.profile.timeZone, date))
const listing = (link: string) => lab.world.db.get<string>("sample-listing", link)
const samples = samplePages(fromDate, listing)
function createAPI() {
  const path = resolve(process.env.ATTACHE_DEVICE_FILE ?? join(root, "device"))
  const stat = lstatSync(path)
  requireThat(
    stat.isFile() && !(stat.mode & 0o077) && stat.size >= 16,
    "auth",
    "Set ATTACHE_DEVICE_FILE to a private per-device token file",
  )
  const display = join(root, "display")
  const check = lstatSync(display)
  requireThat(check.isFile() && !(check.mode & 0o077) && check.size >= 16, "auth")
  lab.install.screens.bindings = { desktop: { kind: "desktop" } }
  return serve({
    jobs: lab.install.jobs,
    page: async (req, res, client) =>
      (await samples(req, res, client)) || morning.links.page(req, res, client),
    service: async (path, body, client) => lab.install.screens.api(path, body, client),
    clients: [
      { id: "local", role: "device", environment: "local", project: "fixture" },
      { id: "desktop", role: "display", environment: "local", project: "fixture" },
    ],
    credentials: fileSecrets({ local: path, desktop: display }),
    readiness: () => ({ ok: lab.app.open, gaps: [], mode: "fixture" }),
  })
}
const queue: Message[] = []
let decisionMessage: string | undefined
if (!listen)
  lab.world.transport.onSend = (m) => {
    if (m.kind !== "report" || m.edition === "attention") queue.push(m)
  }
const destination = join(root, "output")
const show = () => {
  for (const m of queue.splice(0)) {
    const run = lab.app.inbox.get(m.ref)
    if (m.kind === "answer" && run?.state === "delivering" && run.revision === m.revision) {
      queue.push(m)
      continue
    }
    let text = m.text
    if (m.edition === "attention") {
      const entry = lab.world.db.get<{ delivery: { remote: string } }>("delivered", m.id)
      decisionMessage = entry?.delivery.remote
      text += "\nUse /reply followed by your answer."
    }
    if (
      run?.state === "done" &&
      run.intent === "worker" &&
      run.revision === m.revision &&
      run.outcome?.url?.startsWith("https://fixture.invalid/result/") &&
      m.kind === "answer" &&
      text.includes(run.outcome.url) &&
      run.plane
    ) {
      const path = exportResult(lab.world, run, destination)
      text = text.replace(run.outcome.url, path.path).replace(run.plane.url, path.issue)
    }
    if (m.origin.audience === "owner" && run && !run.payload?.verbatimFile)
      text = localWorkLinks(lab.world, run, text, destination)
    text = text.replace(/http:\/\/127\.0\.0\.1:7437\/sample\/([\d-]+)\/([a-z]+)/g, (url, date, name) => {
      const file = join(destination, date, "sample-" + name + ".html")
      const card = listing(url)
      if (card && localSource(url) && !existsSync(file)) atomic(file, sourcePage(name, card))
      return existsSync(file) ? file : url
    })
    const media = savePrivateMedia(m, lab.install.vault, destination)
    process.stdout.write(
      [text, ...media].join("\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "") + "\n",
    )
  }
}
// The terminal's simulated child stays interruptible. The real job is
// already durable, so normal foreground turns never wait for this interval.
// On clean EOF, finish the current lab builds and their immediate follow-ups.
// A future wake, decision or waiting reminder is never fast-forwarded.
async function finishLocalBuilds(flush = false) {
  if (listen || !lab.app.open) return
  for (const { data: run } of lab.store.rows<Run>("run", { status: "waiting" })) {
    if (run.intent !== "worker" || !run.worker || lab.app.active.has(run.id)) continue
    const child = lab.world.db.get<Child>("workers", run.worker)
    if (
      !child ||
      child.owner !== run.id ||
      child.state !== "running" ||
      (!flush && child.at + 3000 > lab.store.clock.now())
    )
      continue
    if (lab.app.inbox.get(run.id)?.worker !== run.worker) continue
    lab.world.runner.complete(run.worker)
    await lab.app.wake(run.id)
  }
}
async function finishLocalQueue() {
  // Bound this pass to work already accepted from the terminal.
  const pending = lab.store.rows<Run>("run", { status: "backlog" }).filter((r) => r.data.dependency)
  await finishLocalBuilds(true)
  for (const { id } of pending) {
    const r = lab.app.inbox.get(id)
    if (!r || r.state !== "backlog" || !r.dependency || blockedBy(lab.app.inbox, r)) continue
    await lab.app.process(id)
    await finishLocalBuilds(true)
  }
}
const service = await lifecycle({
  runtime: lab.app,
  server: listen ? createAPI() : undefined,
  port,
  poll: async (boot) => {
    await lab.install.poll(boot)
    await finishLocalBuilds()
    show()
  },
  close: () => {
    lab.close()
    handle.close()
    void subscription?.close()
  },
})
if (listen) process.stderr.write("Attaché fixture API on loopback port " + port + "\n")
else {
  let venue: Partial<Input> = {}
  const lines = createInterface({ input: process.stdin, terminal: process.stdin.isTTY })
  process.stderr.write(
    "Attaché · local fixture. /help, /voice, /glasses, /chat, /morning, /goodnight, /work, /quit. Devices and delivery are simulated.\n",
  )
  try {
    for await (const raw of lines) {
      const text = raw.trim()
      if (!text) continue
      if (text === "/quit") break
      if (text === "/help") {
        console.log(helpText)
        continue
      }
      if (text === "/voice") {
        venue = {
          source: "speaker",
          device: "speaker",
          venue: "bedroom",
          room: "Bedroom",
          thread: "call",
          audience: "shared",
        }
        process.stderr.write("Shared bedroom speaker · simulated\n")
        continue
      }
      if (text === "/glasses") {
        venue = {
          source: "glasses",
          device: "frames",
          venue: "glasses",
          room: "Studio",
          thread: "private-call",
          consent: true,
          audience: "owner",
        }
        process.stderr.write("Private glasses call in the studio · simulated\n")
        continue
      }
      if (text === "/chat") {
        venue = {}
        process.stderr.write("Private text · simulated\n")
        continue
      }
      try {
        if (/^\/attach\b/i.test(text)) {
          if (venue.source) {
            console.log("Use /chat to open a private file.")
            continue
          }
          const input = localFile(text, lab.install.vault, (q) => lab.world.turn(q))
          await lab.app.receive(input)
        } else if (text === "/sample show") {
          if (venue.source) {
            console.log("Use /chat to open the private sample.")
            continue
          }
          const file = await portableEdition(
            sampleBrief(),
            lab.install.agent.options.persona.profile.owner,
            join(destination, "sample-show"),
            true,
          )
          console.log(
            "Morning with " +
              assistantName() +
              " · narrated example\n" +
              file +
              "\nOpen in a browser and press Play. Use /morning for today’s sample plans.",
          )
        } else if (text === "/morning") {
          if (venue.source) {
            console.log("Use /chat to open the private edition.")
            continue
          }
          const { report } = await morning.run()
          const folder = join(destination, report.date)
          const brief = publicBrief(report)
          const markdown = exportSources(brief, renderText(report, "archive"), folder)
          const { sampleLinks } = sampleSources(brief)
          const owner = lab.install.agent.options.persona.profile.owner
          atomic(join(folder, "morning.md"), markdown)
          atomic(
            join(folder, "morning.html"),
            await showHTML(brief, {
              demo: true,
              links: brief.items.map(() => ""),
              sampleLinks,
              owner,
            }),
          )
          const mobile = await portableEdition(brief, owner, folder)
          console.log(
            "Illustrative edition ·",
            report.items.length,
            "items\n" + join(folder, "morning.html") + "\n" + mobile + "\n" + join(folder, "morning.md"),
          )
        } else if (/^\/reply\b/i.test(text)) {
          if (venue.source) {
            console.log("Use /chat to reply privately.")
            continue
          }
          if (!decisionMessage) {
            console.log("There’s no decision message to reply to in this terminal.")
            continue
          }
          const body = text.slice(6).trim()
          if (!body) {
            console.log("Use /reply followed by your answer.")
            continue
          }
          const channel = lab.app.settings.privateVenue
          await lab.app.receive(
            lab.world.turn(body, {
              thread: undefined,
              venue: channel,
              reply: { message: decisionMessage, venue: channel },
            }),
          )
        } else if (text === "/goodnight") {
          if (venue.source) {
            console.log("Use /chat to check for a private decision.")
            continue
          }
          const decision = await lab.install.decisions.night()
          if (decision.quiet) console.log("Nothing needs a decision tonight.")
          if (decision.delivered && !queue.some((m) => m.edition === "attention"))
            console.log("Tonight’s decision was delivered earlier.")
          if (decision.pending) console.log("Still checking delivery.")
          if (decision.failed) console.log("I couldn’t verify tonight’s message.")
        } else if (text === "/sample promises" || text === "/sample reply") {
          if (venue.source) {
            console.log("Use /chat for the private sample.")
            continue
          }
          console.log(await examplePromises(lab.install, lab.world, text === "/sample reply"))
        } else if (text === "/work") {
          if (venue.source) {
            console.log("Use /chat to check private work.")
            continue
          }
          const items = lab.world.board.items()
          console.log(
            items
              .map((x) => x.issue.key + " · " + x.projection.state + " · " + x.projection.excerpt)
              .join("\n") || "No fixture work yet.",
          )
        } else await lab.app.receive(lab.world.turn(text, venue))
        await lab.install.poll()
        show()
      } catch (err) {
        process.stderr.write(
          /^\/attach\b/i.test(text)
            ? "Could not open that local file. Use /attach PATH :: REQUEST with a non-sensitive PDF up to 25 MiB or UTF-8 text file up to 1 MiB.\n"
            : "Request failed (" + failure(err) + ").\n",
        )
      }
    }
  } finally {
    lines.close()
    try {
      if (service.active()) {
        await finishLocalQueue()
        show()
      }
    } finally {
      await service.shutdown()
    }
  }
}
