import { mkdirSync, appendFileSync, existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { fixture } from "../fixture/app.ts"
import { SubscriptionProvider } from "../fixture/model.ts"
import { desktopSession } from "../providers/codex.ts"
import { Http, fileSecrets, type SecretSource } from "../adapters/http.ts"
import { envLogin, openVault, type SearchingVault } from "../adapters/infisical.ts"
import { Fault, day, excerpt, failure, key, redact, type Clock } from "../core/util.ts"
import type { Provider, Request } from "../providers/openai.ts"
import { JevRouter, type TurnRouter } from "../providers/router/jev.ts"
import { LabMemory } from "./memory.ts"
import type { ResolvedLab } from "./config.ts"
import { EffectGate, type Receipt } from "./effects.ts"
import { LabProvider } from "./provider.ts"
import {
  extraRanks,
  labClients,
  labHttp,
  labPermissions,
  labToolOrder,
  recoverPhysical,
  registerLabTools,
} from "./tools.ts"
import { labPlane, planeWeb, registerPlaneTools } from "./plane-tools.ts"
import {
  registerWorkbenchTools,
  workbenchClients,
  workbenchPermissions,
  workbenchRanks,
} from "./workbench.ts"

export function labVault(lab: ResolvedLab): SearchingVault {
  return openVault({
    base: lab.vault.url,
    login: envLogin(lab.vault.login),
    projectId: lab.vault.projectId,
    environment: lab.vault.environment,
    handles: lab.vault.handles,
    paths: lab.vault.paths,
  })
}
export function labMemory(lab: ResolvedLab, vault: SearchingVault, now: () => number) {
  // The memory store's read credential comes from the vault on every request.
  const reader = new Http(lab.memory.base, async (signal) => ({
    Authorization: "Bearer " + (await vault.resolve(lab.memory.credential, signal)),
  }))
  return new LabMemory(reader, {
    owners: lab.memory.owners,
    windowBefore: lab.memory.before * day,
    windowAfter: lab.memory.after * day,
    now,
  })
}

// The live Jev router exactly as production loads it (site.provider.router.config), with its
// secret references resolved the lab's way: the OpenRouter key from the local 0600 file
// (OPENROUTER_API_KEY_FILE, else ~/.config/attache/secrets/OPENROUTER_API_KEY), every other
// reference (Wave) through the lab vault. A Jev failure falls back inside the router and the
// fallback stage is recorded on the route.
export function labRouter(vault: SearchingVault, file: string): JevRouter {
  const local =
    process.env.OPENROUTER_API_KEY_FILE ?? join(homedir(), ".config/attache/secrets/OPENROUTER_API_KEY")
  const files = fileSecrets({ openrouter: local })
  const secret: SecretSource = (ref, signal) =>
    ref === "openrouter" && existsSync(local) ? files(ref, signal) : vault.resolve(ref, signal)
  return JevRouter.load(file, { secret })
}

// Jev calls are paid (OpenRouter). Each one is receipted on the effect gate as "$" with its reported
// cost, and a lab session stops calling Jev once its budget is spent: the turn then takes the
// surface's own route (the agent falls back when the router throws). The budget is
// ATTACHE_LAB_JEV_USD, default $1 per session.
export function budgetedRouter(router: TurnRouter, gate: EffectGate, usd: number): TurnRouter {
  let spent = 0
  return {
    async decide(turn) {
      if (spent >= usd) {
        gate.record({
          tool: "jev",
          target: "openrouter",
          class: "$",
          verdict: "denied",
          reason: "jev budget spent",
        })
        throw new Fault("missing-capability", "The lab's Jev budget is spent")
      }
      const result = await router.decide(turn)
      const cost = Number(result.record?.jev_cost)
      if (Number.isFinite(cost) && cost > 0) spent += cost
      gate.record({
        tool: "jev",
        target: "openrouter",
        class: "$",
        verdict: "allowed",
        reason: Number.isFinite(cost)
          ? "jev " + cost.toFixed(6) + " of " + usd.toFixed(2)
          : "jev cost not reported",
      })
      return result
    },
  }
}
const labJevBudget = () => {
  const n = Number(process.env.ATTACHE_LAB_JEV_USD ?? 1)
  return Number.isFinite(n) && n >= 0 ? n : 1
}

export type Trace = {
  tools: { name: string; state: string; ms: number }[]
  routes: {
    model: string
    family: string
    effort: string
    fast: boolean
    reason: string
    router?: string
    fallback?: string
  }[]
  effects: { bucket: string; id: string; summary: string }[]
}

// Codex for language, real memory-store reads, simulated everything else. The
// fixture world is the dry-run sink. Any write into it is an effect the assistant would
// have attempted against a live service.
export async function openConnectedLab(options: {
  lab: ResolvedLab
  root: string
  clock?: Clock
  vault?: SearchingVault
  provider?: SubscriptionProvider
  codex?: boolean
  // Jev is opt-in via ATTACHE_ROUTER_FILE or an injected router.
  router?: TurnRouter | false
  // Live tools through the effect gate. Off by default when a clock is set:
  // a replay of a past turn must not read what the services say today.
  tools?: boolean
  gate?: EffectGate
  // Tool results a turn may use before answering (default 3).
  reads?: number
}) {
  const vault = options.vault ?? labVault(options.lab)
  const clock = options.clock
  const now = clock ? () => clock.now() : Date.now
  const memory = labMemory(options.lab, vault, now)
  const lab = fixture(options.root, {
    clock,
    persist: false,
    auto: true,
    memory: () => memory,
    knowledge: { memory },
  })
  // The live service is slower than the local fixture. Keep its read inside the
  // tool budget, which the lab widens. Production budgets are unchanged.
  const reg = lab.install.registry
  for (const name of ["find", "lens", "resolve_person", "person"]) {
    const entry = reg.entries.get(name)
    if (entry) entry.deadline = 12_000
  }
  const find = lab.install.memory.find.bind(lab.install.memory)
  lab.install.memory.find = (q, signal, timeout) => find(q, signal, Math.max(timeout ?? 0, 11_000))
  // Live services, each call receipted by the effect gate.
  const gate =
    options.gate ?? new EffectGate({ dir: options.lab.output, allow: options.lab.physical, now: Date.now })
  const clients = labClients(options.lab, vault, now)
  const liveTools = (options.tools ?? !options.clock) ? registerLabTools(reg, clients, gate) : []
  // The assistant's Plane tools: reads anywhere, writes only in the lab project.
  const planeHttp = liveTools.length ? labHttp(options.lab, vault, "plane") : undefined
  const planeRef = options.lab.services.plane?.workspace
  const plane =
    planeHttp && planeRef
      ? await (async () => {
          const s = AbortSignal.timeout(20_000)
          return labPlane(planeHttp, await vault.resolve(planeRef, s), gate, s)
        })().catch((err) => {
          console.error("lab: Plane tools unavailable (" + reason(err) + ")")
          return undefined
        })
      : undefined
  if (plane)
    liveTools.push(...registerPlaneTools(reg, { ws: plane.ws, web: planeWeb(), queue: plane.queue, gate }))
  // The assistant's workbench, skills, browser, images, session history, printers and T3 (src/lab/workbench.ts).
  const workbench = liveTools.length
    ? await workbenchClients(options.lab, { memory, home: clients.home, now }).catch((err) => {
        console.error("lab: workbench tools unavailable (" + reason(err) + ")")
        return undefined
      })
    : undefined
  if (workbench) {
    liveTools.push(...registerWorkbenchTools(reg, workbench, gate))
    for (const r of workbenchRanks) if (!extraRanks.includes(r)) extraRanks.push(r)
  }
  if (liveTools.length) {
    // A physical change left by a crashed session is restored first.
    await recoverPhysical(gate, clients.home, AbortSignal.timeout(20_000)).catch((err) =>
      console.error(
        "lab: could not restore a device left changed by an earlier session (" +
          reason(err) +
          "). Pending: " +
          Object.keys(gate.pendingRestores()).join(", "),
      ),
    )
    const agent = lab.install.agent.options
    const allow = agent.allow
    agent.allow = (ctx) =>
      new Set([...allow(ctx), ...labPermissions, ...(workbench ? workbenchPermissions : [])])
    const names = agent.toolNames
    agent.toolNames = (ctx) => {
      const rest = names ? names(ctx) : [...reg.entries.keys()]
      return [...new Set([...labToolOrder(ctx.run.text, liveTools), ...rest])]
    }
  }
  const trace: Trace = { tools: [], routes: [], effects: [] }
  const dispatch = reg.dispatch.bind(reg)
  reg.dispatch = async (name, args, ctx, scope, grant) => {
    const start = performance.now()
    const result = await dispatch(name, args, ctx, scope, grant)
    trace.tools.push({ name, state: result.state, ms: Math.round(performance.now() - start) })
    return result
  }
  let provider: SubscriptionProvider | undefined = options.provider
  if (!provider && options.codex !== false)
    provider = await SubscriptionProvider.open({ catalog: desktopSession(lab.store) })
  let wrapped: LabProvider | undefined
  if (provider) {
    provider.reads = options.reads ?? 3
    // Structured arguments for the live tools; the simulated readers are unchanged.
    if (liveTools.length)
      wrapped = options.provider
        ? new LabProvider(provider, liveTools)
        : await LabProvider.wrap(provider, liveTools, desktopSession(lab.store))
    const inner: Provider = wrapped ?? provider
    const traced: Provider = {
      catalog: inner.catalog,
      stream: (req: Request, signal: AbortSignal) => {
        trace.routes.push({
          model: req.model,
          family: req.route.model,
          effort: req.route.effort,
          fast: req.route.priority,
          reason: req.route.reason,
          router: req.route.router?.reason,
          fallback: req.route.router?.fallback,
        })
        return inner.stream(req, signal)
      },
    }
    lab.install.agent.options.provider = traced
  }
  let router: TurnRouter | false
  if (options.router !== undefined) router = options.router
  else if (process.env.ATTACHE_ROUTER_FILE) {
    const live = labRouter(vault, process.env.ATTACHE_ROUTER_FILE)
    // A replay of a past turn must not read today's Wave transcript.
    if (options.clock) live.config = { ...live.config, wave: { ...live.config.wave, enabled: false } }
    router = budgetedRouter(live, gate, labJevBudget())
  } else router = false
  if (router) lab.install.agent.options.router = router
  let seen = Number(
    (lab.world.db.sql("SELECT coalesce(max(seq), 0) AS s FROM checkpoint").get() as { s: number }).s,
  )
  const effects = () => {
    const rows = lab.world.db
      .sql("SELECT seq, bucket, id, data FROM checkpoint WHERE seq > ? ORDER BY seq")
      .all(seen) as { seq: number; bucket: string; id: string; data: string }[]
    for (const r of rows) seen = Math.max(seen, r.seq)
    return rows.map((r) => ({ bucket: r.bucket, id: r.id, summary: excerpt(r.data, 400) }))
  }
  async function ask(text: string, thread = "lab") {
    const receiptsBefore = gate.receipts.length
    if (wrapped) wrapped.decisions.length = 0
    trace.tools.length = 0
    trace.routes.length = 0
    effects()
    const start = performance.now()
    const turn = lab.world.turn(text, { thread: key(thread) })
    const run = await lab.app.receive(turn)
    const replies = lab.world.transport
      .messages(run.id)
      .filter((x) => x.kind === "answer" && x.revision === run.revision)
    const out = {
      state: run.state,
      intent: run.intent,
      ms: Math.round(performance.now() - start),
      reply: replies.map((x) => x.text).join(""),
      tools: [...trace.tools],
      routes: [...trace.routes],
      effects: effects().filter((e) => !["transport", "delivered", "sent"].includes(e.bucket)),
      memoryWrites: memory.writes.length,
      decisions: wrapped ? [...wrapped.decisions] : [],
      gate: gate.receipts.slice(receiptsBefore).map((r: Receipt) => ({
        tool: r.tool,
        target: r.target,
        class: r.class,
        verdict: r.verdict,
        ...(r.state ? { state: r.state } : {}),
      })),
    }
    return out
  }
  return {
    lab,
    vault,
    memory,
    provider,
    router: router || undefined,
    ask,
    gate,
    clients,
    liveTools,
    workbench,
    plane,
    // Replace the simulated calendar with memory-store entries known at the cutoff.
    async syncCalendar(signal: AbortSignal) {
      const at = now()
      const items = await memory.calendar(
        at - day,
        at + 14 * day,
        at,
        lab.app.settings.profile.timeZone,
        signal,
      )
      lab.cal.splice(0, lab.cal.length, ...items)
      return items.length
    },
    async close() {
      await workbench?.browser?.close()
      // Every physical change this session made is put back.
      await gate
        .restoreAll(AbortSignal.timeout(20_000))
        .catch((err) =>
          console.error(
            "lab: some devices were not put back (" +
              reason(err) +
              "). They stay in restore.json and are restored when the next live-tool session opens: " +
              Object.keys(gate.pendingRestores()).join(", "),
          ),
        )
      if (!options.provider) await (wrapped ?? provider)?.close()
      lab.close()
    },
  }
}

export function privateLog(dir: string, file: string, value: unknown) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  // Lab logs hold replies and tool output; credentials in them are removed as the effect gate does.
  appendFileSync(join(dir, file), redact(JSON.stringify(value)) + "\n", { mode: 0o600 })
}
export const reason = (err: unknown) =>
  err instanceof Error && failure(err) === "unavailable" && /unreachable/.test(err.message)
    ? err.message
    : failure(err)
