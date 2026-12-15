import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { z } from "zod"
import { ConfirmationChecks } from "./adapters/resolutions.ts"
import { readProjection } from "./adapters/lenses.ts"
import { HomeAssistant } from "./adapters/home-assistant.ts"
import { Http, bearer, type Fetcher, type SecretSource, type Infisical } from "./adapters/http.ts"
import { MemoryStore } from "./adapters/memory-store.ts"
import { Lists } from "./work/list-source.ts"
import { planeListSource } from "./adapters/plane-lists.ts"
import { Plane } from "./adapters/plane.ts"
import { McpProcess, T3Runner, type T3Port } from "./adapters/t3.ts"
import { Composio, Beeper } from "./adapters/communication.ts"
import { connectBase } from "./adapters/composio-connect.ts"
import { WorkerInputs } from "./work/inputs.ts"
import { guestPort } from "./work/guests.ts"
import { mirrorAllowed } from "./core/private-read.ts"
import { LiveUpdates } from "./ops/updates.ts"
import { readHours } from "./surfaces/venues.ts"
import { OpportunityReader } from "./adapters/opportunities.ts"
import { WaveEvidence } from "./adapters/wave.ts"
import { WorkerGuidance } from "./adapters/guidance.ts"
import { OwnerPages, PublicResearch } from "./adapters/research.ts"
import { Directions } from "./adapters/routes.ts"
import { Deposits } from "./adapters/funds.ts"
import { PersonalRecords } from "./adapters/personal.ts"
import { Printer } from "./adapters/printers.ts"
import { BookRequests, Seerr } from "./adapters/libraries.ts"
import type { LibraryPort } from "./work/library.ts"
import { Emotes } from "./surfaces/emotes.ts"
import { directChat } from "./adapters/direct-chat.ts"
import { DirectTexts, writingSample } from "./adapters/messages.ts"
import { BriefSources, checkPublicLink, readContacts } from "./adapters/briefs.ts"
import { HomeAssistantAlarm, Launcher } from "./adapters/wake.ts"
import { inspectPage } from "./adapters/page-review.ts"
import { analyzeFiles, artifactReview, ownerKeys } from "./adapters/authorised.ts"
import { Discord, DiscordRest, Mirror } from "./surfaces/discord.ts"
import { Gateway } from "./surfaces/gateway.ts"
import { MediaVault } from "./surfaces/media.ts"
import { voiceBridge, type Connector } from "./surfaces/bridge.ts"
import { GeminiLiveVoice } from "./surfaces/gemini-live.ts"
import { LiveCatalog, liveInventory, storeMemory } from "./providers/gemini-catalog.ts"
import { proxyScan } from "./delivery/scan.ts"
import { paidNarration, studioNarrator } from "./adapters/studio-voice.ts"
import { subscriptionWriter } from "./reports/script.ts"
import { LiveVoice, memo } from "./surfaces/voice.ts"
import { transcriber } from "./surfaces/memos.ts"
import { hermesCompat, type Caller } from "./surfaces/hermes-compat.ts"
import { haVoice, liveSynth } from "./surfaces/ha-voice.ts"
import { VoiceChannel } from "./surfaces/discord-voice.ts"
import { Installation } from "./core/installation.ts"
import { serve } from "./core/server.ts"
import { type Store } from "./core/store.ts"
import { bounded, day, key, minute, requireThat, sensitive } from "./core/util.ts"
import { loadPersona } from "./providers/context.ts"
import { editor } from "./reports/editor.ts"
import { CodexProxy, subscriptionEffort } from "./providers/catalog.ts"
import { Compatible } from "./providers/openai.ts"
import { JevRouter } from "./providers/router/jev.ts"
import type { ServiceReadiness } from "./ops/readiness.ts"
import { type Gate } from "./ops/gate.ts"
import { type Site, operational } from "./ops/site.ts"
import { Interchange } from "./ops/interchange.ts"
import { advisor } from "./work/advisor.ts"
import type { RouteName } from "./ops/bindings.ts"

export type LiveDependencies = {
  site: Site
  root: string
  store: Store
  gate: Gate
  readiness?: ServiceReadiness
  resolve: SecretSource
  vault?: Infisical
  fetcher?: Fetcher
  mcp?: T3Port
}
export async function connect(options: LiveDependencies) {
  const { root, site, gate, store, resolve, fetcher, vault, readiness } = options
  requireThat(!readiness || readiness.gate === gate, "auth")
  const s = site.settings
  requireThat(key(site) === gate.site && s.mode === "live" && gate.store === store, "auth")
  gate.assert("ingress")
  const addr = s.bindings
  const transport = (name: string, route: RouteName) => {
    const base = gate.fetch(route, fetcher)
    return readiness?.protect(name, base) ?? base
  }
  const endpoint = (name: string, route: RouteName, ref = name) =>
    new Http(addr[name], bearer(resolve, ref), transport(name, route))
  const apiKey = (name: string, route: RouteName) =>
    new Http(
      addr[name],
      async (signal) => ({ "X-API-Key": await resolve(name, signal) }),
      transport(name, route),
    )
  const memory = new MemoryStore(
    endpoint("memory", "memory", "memory.read"),
    endpoint("ingest", "memory", "memory.ingest"),
  )
  const provider = new CodexProxy(
    endpoint("provider", "provider"),
    (family, model) => store.metric("provider", "selected", { family, model }),
    () => store.clock.now(),
    store,
  )
  const primary = new Compatible(provider, { ...site.provider, tools: true })
  const board = new Plane(apiKey("plane", "plane"), store, site.plane)
  const lists = new Lists(store, planeListSource(board.api, site.plane))
  const home = endpoint("home", "home"),
    ha = new HomeAssistant(home, store, site.rooms)
  // Composio Connect takes its consumer key in its own header; the REST binding keeps X-API-Key.
  const composioApi =
    addr.composio === connectBase
      ? new Http(
          addr.composio,
          async (signal) => ({ "x-consumer-api-key": await resolve("composio", signal) }),
          transport("composio", "calendar"),
        )
      : apiKey("composio", "calendar")
  const accounts = new Composio(composioApi, site.accounts, store.clock)
  const chats = site.beeper ? new Beeper(endpoint("beeper", "calendar"), site.beeper) : undefined
  const deviceKey: SecretSource = (ref, signal) =>
    resolve(ref.startsWith("hook.") ? ref : "client." + ref, signal)
  const peerKeys = Object.fromEntries(
    await Promise.all(
      site.clients
        .filter((c) => c.role === "peer")
        .map(async (c) => [c.id, await bounded(2500, (signal) => deviceKey(c.id, signal))]),
    ),
  )
  const hub = new Interchange(
    store,
    accounts,
    peerKeys,
    s.profile.timeZone,
    { rounds: s.permissions.peerRounds, slots: s.permissions.peerSlots },
    key(
      site.accounts,
      addr.memory,
      site.clients.filter((c) => c.project.startsWith("fresh.")),
    ),
  )
  if (site.confirmations)
    hub.confirmations = new ConfirmationChecks(
      store,
      memory.reader,
      site.confirmations,
      site.clients.find((c) => c.role === "source" && c.project === "resolution.check")!.id,
    )
  const restApi = new Http(
    addr.discord,
    async (signal) => ({ Authorization: "Bot " + (await resolve("discord", signal)) }),
    gate.fetch("discord", fetcher),
  )
  const rest = new DiscordRest(restApi, store, site.discord, new MediaVault(store, join(root, "files")))
  const persona = site.profile ? loadPersona(pathToFileURL(site.profile + "/")) : loadPersona()
  const mcp = options.mcp ?? new McpProcess(site.t3.executable)
  const runner = new T3Runner(
    store,
    {
      call: (method, input, signal) => {
        gate.assert("t3")
        return mcp.call(method, input, signal)
      },
    },
    site.t3.machine,
    artifactReview(
      site.t3,
      gate.fetch("t3", fetcher),
      site.t3.automaticPageReview
        ? inspectPage({
            store,
            board,
            api: provider,
            model: s.models.astra,
            taste: persona.profile.taste,
            zone: s.profile.timeZone,
          })
        : undefined,
    ),
  )
  runner.resolveModel = (family, effort, signal, refresh) => {
    gate.assert("t3")
    requireThat(site.t3.machine.models.includes(family), "auth")
    return provider.catalog.resolve(family, { effort: subscriptionEffort.parse(effort) }, signal, refresh)
  }
  runner.projection = true
  const guidance = site.t3.guides?.length
    ? new WorkerGuidance(
        store,
        site.t3.guides,
        site.t3.machine.models,
        gate.fetch("t3", fetcher),
        runner.resolveModel,
      )
    : undefined
  if (guidance) runner.guidance = (model, signal) => guidance.constraints(model, signal)
  const report = site.reports
  const alarmScripts = site.alarm.scripts
  const clock = new HomeAssistantAlarm(home, store, s.profile.timeZone, report.player, {
    applyScript: alarmScripts.apply,
    soundSetScript: alarmScripts.soundSet,
    soundPlayScript: alarmScripts.soundPlay,
  })
  const tv = new Launcher(endpoint("home", "media"), store, clock, {
    target: report.room,
    owner: persona.profile.owner,
    root,
    playScript: alarmScripts.tvLauncher,
    // The show script is written on the configured Codex subscription.
    writer: subscriptionWriter(),
    character: persona.soul,
    narrator: (date) =>
      studioNarrator({
        date,
        store,
        root,
        zone: s.profile.timeZone,
        choice: report.narrator,
        realtime: {
          base: addr.realtime,
          model: site.provider.realtime,
          transcription: site.provider.transcription,
          credential: (sig) => resolve("realtime", sig),
        },
        licensed: paidNarration(report.narrator)
          ? new Http(
              addr.elevenlabs,
              async (s) => ({ "xi-api-key": await resolve("elevenlabs", s) }),
              gate.fetch("media", fetcher),
            )
          : undefined,
        eligible: (via) => {
          gate.assert("media")
          if (via === "cli-proxy") gate.assert("voice")
        },
      }),
    armed: async (signal) => {
      const id = clock.entities.activeHelper
      const a = await home.json(
        "api/states/" + id,
        { signal },
        z.object({ entity_id: z.literal(id), state: z.string() }),
      )
      return a.state === "on"
    },
  })
  const emotes = new Emotes(rest.api, store.clock, site.discord, persona.profile.emotes)
  const personal = site.personal
    ? new PersonalRecords(site.personal, memory.reader, home, store.clock)
    : undefined
  const wave = site.wave ? new WaveEvidence(store, memory, site.wave) : undefined
  const sources = new BriefSources(memory, accounts, s.profile.timeZone, {
    health: report.health ? personal : undefined,
    monitor: hub.monitor,
    inputs: report.inputs,
    wave: wave ? (q, signal) => wave.report(q, signal, hub.resolve) : undefined,
    contacts: report.contactLens
      ? readContacts(memory, report.contactLens, persona.profile.relationshipHoldsReconciled)
      : undefined,
  })
  const mirror = addr.glasses ? new Mirror(endpoint("glasses", "media"), store) : undefined
  const admit = () => gate.assert("ingress")
  let channel: VoiceChannel | undefined
  const libraries = new Map<string, LibraryPort>()
  if (site.libraries.books)
    libraries.set("books", new BookRequests(endpoint("books", "media"), store, site.libraries.books.owner))
  if (site.libraries.seerr)
    libraries.set("seerr", new Seerr(apiKey("seerr", "media"), store, site.libraries.seerr.user))
  const app = new Installation({
    root,
    libraries,
    lists,
    tasks: board,
    settings: s,
    store,
    memory,
    isFixture: false,
    displays: site.displays,
    wave,
    coordination: site.peerContacts?.length
      ? { peers: hub.peers, people: site.peerContacts, admit: () => gate.assert("peer") }
      : undefined,
    guests: site.guests && chats ? guestPort(memory, chats, site.guests) : undefined,
    hours: site.hoursLens ? readHours(memory, site.hoursLens) : undefined,
    guidance,
    daily: site.daily
      ? {
          ...site.daily,
          wake: async (signal) => {
            const alarm = await clock.slot(false, signal)
            return alarm.enabled ? alarm.at : undefined
          },
        }
      : undefined,
    research: site.research
      ? {
          pages: site.research.pages
            ? new OwnerPages(endpoint("herenow", "media"), site.research.pages, store.clock)
            : undefined,
          web: site.research.web
            ? new PublicResearch(
                site.research.web,
                store.clock,
                gate.fetch("media", fetcher),
                site.research.web.search
                  ? new Http(
                      addr.brave,
                      // The "brave" binding may name Octen instead; each takes its own key header.
                      async (s): Promise<Record<string, string>> =>
                        addr.brave === "https://api.octen.ai"
                          ? { "x-api-key": await resolve("brave", s) }
                          : { "X-Subscription-Token": await resolve("brave", s) },
                      transport("brave", "media"),
                    )
                  : undefined,
              )
            : undefined,
        }
      : undefined,
    personal,
    funds: site.personal?.cash ? new Deposits(memory.reader, site.personal.cash, store.clock) : undefined,
    travel:
      site.travel && personal
        ? new Directions(site.travel, endpoint("directions", "calendar"), personal, store.clock)
        : undefined,
    printer: site.printer ? new Printer(site.printer, home, store, () => gate.assert("home")) : undefined,
    calendar: {
      target: accounts.accounts.calendars.find((c) => c.role === "assistant")!.name,
      read: (from, to, signal) => accounts.calendar(from, to, signal),
      write: accounts.inferred(store),
      move: accounts.moves(store),
      remove: accounts.removals(store),
    },
    messaging:
      chats && site.recipients.length
        ? {
            port: new DirectTexts(chats.api, store, site.recipients),
            people: site.recipients,
            read: directChat(chats),
            sample: (p, signal) => writingSample(chats.api, p, store.clock.now(), signal),
          }
        : undefined,
    ports: {
      admit,
      board,
      home: ha,
      runner,
      transport: rest,
      before: site.discordVoice ? (ctx) => channel!.command(ctx) : undefined,
      consult: advisor({
        branch: site.t3.machine.branch,
        taste: persona.profile.taste,
        board,
        memoryChannels: [...memory.channels],
        channels: async (signal) => {
          const missing = await memory.capabilities(signal)
          return [...memory.channels].filter((name) => !missing.includes(name))
        },
      }),
      after: (run, turn) => {
        if (mirror && mirrorAllowed(run) && run.outcome && !sensitive(turn.text + run.outcome.text))
          store.add(
            "pending-mirror",
            key(run.id, run.revision),
            { id: run.id, revision: run.revision },
            { due: store.clock.now() + minute },
          )
      },
    },
    outings: {
      arrivalMinutes: report.arrivalMinutes,
      version: (stories) =>
        hub.versions.version("events", "", stories ? { type: "events", stories } : undefined),
      listings: (at, signal) => sources.listings(at, signal),
      link: checkPublicLink(report.allowedLinks, gate.fetch("media", fetcher)),
    },
    knowledge: {
      memory,
      mail: accounts,
      beeper: chats,
      contacts: [...site.recipients, ...(site.guests?.contacts ?? [])],
    },
    threads: rest,
    alarms: clock,
    roles: site.roles,
    resolutions: hub.resolve,
    events: site.events,
    scan: proxyScan(provider, s.models.astra),
    analyze: analyzeFiles(
      provider,
      s.models.astra,
      transcriber(
        endpoint("realtime", "voice"),
        site.provider.attachmentTranscription ?? site.provider.transcription,
      ),
    ),
    memo: site.memo
      ? (text, signal) =>
          memo(
            new Http(
              addr.elevenlabs,
              async (s) => ({ "xi-api-key": await resolve("elevenlabs", s) }),
              gate.fetch("media", fetcher),
            ),
            site.memo!.voice,
            text,
            signal,
          )
      : undefined,
    agent: {
      persona,
      emotes: (venue) => emotes.forVenue(venue),
      provider: primary,
      router: site.provider.router
        ? JevRouter.load(site.provider.router.config, {
            secret: resolve,
            fetch: gate.fetch("provider", fetcher),
          })
        : undefined,
      allow: (ctx) =>
        new Set(
          ctx.turn.audience === "owner"
            ? [
                "work",
                "memory",
                "messages",
                "calendar",
                "mail",
                "library",
                "personal",
                "printer",
                "pages",
                "web",
              ]
            : [],
        ),
      sensitive: (ctx) =>
        ctx.turn.audience !== "owner" ||
        !!ctx.run.media.length ||
        /\b(?:confidential|private|medical|bank|finance|account|health|password|token|credential)\b/i.test(
          ctx.run.text,
        ),
    },
    lookup: {
      version: hub.versions.version,
      revision: hub.versions.revision,
      calendar: (signal, range) =>
        accounts.calendar(
          range?.from ?? store.clock.now(),
          range?.to ?? store.clock.now() + 31 * day,
          signal,
        ),
      list: async (name, signal) => {
        if (lists.bound(name)) return lists.rows(name, signal)
        const result = await readProjection(memory, "lists", "list", signal)
        requireThat(
          result.every((r) => r.available <= store.clock.now()),
          "partial",
        )
        const list = z.object({ list: z.string(), id: z.string(), label: z.string(), done: z.boolean() })
        const rows = result.map((x) => list.parse(x.value)).filter((x) => x.list.toLowerCase() === name)
        requireThat(rows.length, "missing-capability")
        return rows
      },
    },
    reports: {
      base: report.origin,
      ports: {
        target: report.room,
        tv,
        gather: async (q, signal) => ({
          ...(await sources.gather(q, signal)),
          extraShows: report.artistIndex,
          extraWork: report.workIndex,
        }),
        writers: [editor(s, store, primary), editor(s, store, primary, true)],
        checkLink: checkPublicLink(report.allowedLinks, gate.fetch("media", fetcher)),
      },
    },
  })
  if (site.t3.inputClient)
    app.runtime.workers.inputs = new WorkerInputs(
      site.t3.inputClient,
      app.runtime.inbox,
      app.vault,
      app.wiring.scan,
    )
  const updates = site.updates
    ? new LiveUpdates({
        store,
        site: gate.site,
        config: site.updates,
        admit,
        manuals: app.manuals,
        venues: app.venues,
        hours: site.hoursLens ? (format) => readHours(memory, site.hoursLens!, format) : undefined,
      })
    : undefined
  const opportunities = new OpportunityReader(app.radar, memory.reader, site.opportunityFeeds ?? [])
  const service = hub.bind(app)
  for (const rule of site.rules) if (rule.expires > store.clock.now()) app.wakes.install(rule)
  const discord = new Discord(
    app.runtime,
    rest,
    vault
      ? ownerKeys(vault, rest, () => {
          admit()
          gate.assert("discord")
        })
      : undefined,
  )
  const gateway = new Gateway(discord, (signal) => {
    gate.assert("discord")
    return resolve("discord", signal)
  })
  gateway.printing = app.printing
  // One voice transport for every call surface, selected by site.voice.
  const live =
    site.voice.transport === "gemini-live"
      ? new LiveCatalog(
          (signal) =>
            liveInventory(
              new Http(
                addr.gemini + "/v1beta",
                async (sig) => ({ "x-goog-api-key": await resolve("gemini", sig) }),
                transport("gemini", "voice"),
              ),
              signal,
            ),
          storeMemory(store),
          () => store.clock.now(),
        )
      : undefined
  const speech = (...[device, output, transcript]: Parameters<Connector>): LiveVoice | GeminiLiveVoice => {
    const choice = site.voice
    if (choice.transport === "gemini-live")
      return new GeminiLiveVoice({
        base: addr.gemini,
        device: device.id,
        credential: (sig) => {
          gate.assert("voice")
          return resolve("gemini", sig)
        },
        model: async (sig) => (await live!.resolve(choice.family, sig)).model,
        voice: choice.voice,
        language: choice.language,
        output,
        transcript,
      })
    return new LiveVoice({
      base: addr.realtime,
      device: device.id,
      credential: (sig) => {
        gate.assert("voice")
        return resolve("realtime", sig)
      },
      model: site.provider.realtime,
      transcription: site.provider.transcription,
      output,
      transcript,
    })
  }
  if (site.discordVoice) {
    channel = new VoiceChannel({
      options: site.discordVoice,
      app,
      cfg: site.discord,
      admit: () => {
        gate.assert("voice")
        gate.assert("discord")
      },
      send: (op, d) => gateway.send(op, d),
      connect: speech,
    })
    gateway.voice = channel
  }
  if (site.reports.phoneSignIn)
    app.morning!.links.enablePhone({
      owner: site.discord.owner,
      application: site.discord.bot,
      fetcher: gate.fetch("discord", fetcher),
      assertReady: () => {
        admit()
        gate.assert("discord")
        gate.assert("media")
      },
    })
  const compat = site.hermesCompat
  const compatCallers: Caller[] = (compat?.callers ?? []).map((c) => ({
    id: c.id,
    credential: c.credential,
    scopes: c.scopes,
    agent: c.agent ? new RegExp(c.agent) : undefined,
    client: { id: "hermes." + c.id, role: "device", environment: "production", project: "hermes-compat" },
  }))
  const speakers = compat
    ? haVoice({
        app,
        callers: compatCallers,
        credentials: deviceKey,
        rooms: compat.rooms,
        transcribe: transcriber(endpoint("realtime", "voice"), site.provider.transcription),
        synth: site.provider.transcription
          ? liveSynth({
              base: addr.realtime,
              credential: (sig) => {
                gate.assert("voice")
                return resolve("realtime", sig)
              },
              model: site.provider.realtime,
              transcription: site.provider.transcription,
            })
          : undefined,
      })
    : undefined
  const server = serve({
    jobs: app.jobs,
    compat: compat
      ? hermesCompat({
          jobs: app.jobs,
          callers: compatCallers,
          credentials: deviceKey,
          voice: speakers,
          maxConcurrent: compat.maxConcurrent,
        })
      : undefined,
    admit: (path) => {
      readiness?.admit()
      admit()
      if (path.startsWith("/v1/worker/")) gate.assert("t3")
      if (path.startsWith("/v1/peer")) gate.assert("peer")
      if (
        path.startsWith("/v1/itinerary/") ||
        path === "/v1/followups/version" ||
        path === "/v1/outings/changed"
      )
        gate.assert("calendar")
      if (path === "/v1/followups/version" || path === "/v1/outings/changed") gate.assert("memory")
      if (path.startsWith("/v1/jobs") || path.startsWith("/v1/hooks/")) gate.assert("jobs")
      if (path.startsWith("/v1/runs") || path.startsWith("/api/sessions")) gate.assert("jobs")
      if (path.startsWith("/v1/voice/")) gate.assert("voice")
      if (
        path.startsWith("/v1/profile/") ||
        path.startsWith("/v1/learning") ||
        path.startsWith("/v1/discovery")
      )
        gate.assert("memory")
      if (path.startsWith("/v1/report") || path.startsWith("/v1/device/") || path.startsWith("/m/"))
        gate.assert("media")
    },
    clients: site.clients,
    credentials: deviceKey,
    readiness: () => readiness?.status() ?? operational(gate),
    page: app.morning!.links.page,
    peers: hub.peers,
    wakes: app.wakes,
    service,
  })
  const stopVoice = voiceBridge(
    server,
    app,
    site.voices,
    deviceKey,
    speech,
    () => {
      readiness?.admit()
      gate.assert("voice")
    },
    site.voiceCalls,
  )
  const pendingMirrors = async () => {
    if (!mirror) return
    for (const { id, data } of store.rows<{ id: string; revision: number }>("pending-mirror", { limit: 8 })) {
      const r = app.runtime.inbox.get(data.id)
      if (
        r?.revision === data.revision &&
        mirrorAllowed(r) &&
        r.outcome &&
        r.updated + minute > store.clock.now()
      ) {
        const t = app.runtime.inbox.source(r)
        if (t)
          await bounded(5000, (s) =>
            mirror.send(
              {
                id,
                origin: r.origin,
                session: r.session,
                at: t.at,
                answered: r.updated,
                question: t.text,
                answer: r.outcome!.text,
              },
              s,
            ),
          ).catch(() => store.metric(r.id, "mirror-unconfirmed"))
      }
      store.remove("pending-mirror", id)
    }
  }
  return {
    app,
    server,
    gateway,
    hub,
    clock,
    rest,
    reload: updates?.reload.bind(updates),
    async start() {
      gate.assert("discord")
      await gateway.recover()
      gateway.start()
      readiness?.opened()
    },
    async poll(boot = false) {
      readiness?.admit()
      admit()
      gate.assert("jobs")
      app.pulse(boot)
      if (readiness?.due) app.lanes.start("readiness", () => readiness.retry(site, resolve, fetcher))
      app.lanes.start("mirrors", pendingMirrors)
      if (opportunities.bindings.length) app.lanes.start("opportunities", async () => opportunities.poll())
      if (Object.keys(emotes.entries).length) app.lanes.start("emotes", () => emotes.refresh())
    },
    stop() {
      readiness?.close()
      gateway.stop()
      stopVoice()
      speakers?.close()
      if (mcp instanceof McpProcess) mcp.close()
    },
  }
}
