import { measurementTurn } from "../surfaces/measurements.ts"
import { readingCurrent } from "./private-read.ts"
import { Guests, type GuestPort } from "../work/guests.ts"
import { compound } from "../surfaces/compound.ts"
import { Venues, type HoursPort } from "../surfaces/venues.ts"
import type { WaveEvidence } from "../adapters/wave.ts"
import type { WorkerGuidance } from "../adapters/guidance.ts"
import type { Research } from "../adapters/research.ts"
import { researchTools, ownedPage } from "../tools/research.ts"
import type { TripPort } from "../adapters/routes.ts"
import { commitmentTurn, commitmentViewCurrent } from "../work/promises.ts"
import { dueTasks, dueCurrent } from "../work/due.ts"
import { Departures } from "../work/departures.ts"
import type { PersonalRecords } from "../adapters/personal.ts"
import { financeTurn } from "../surfaces/finance.ts"
import type { ActivityPort } from "../adapters/activity.ts"
import { cashTurn, type Funds } from "../adapters/funds.ts"
import { personalTurn } from "../surfaces/personal.ts"
import { lifeTools, selectTools } from "../tools/life.ts"
import { knowledge, Manuals } from "../tools/knowledge.ts"
import { ScheduledJobs, type RoleBinding, type DailyPlan } from "../ops/compatibility.ts"
import { DecisionDesk } from "../reports/decisions.ts"
import { Attention } from "../reports/attention.ts"
import { Contacts } from "../reports/contacts.ts"
import { Compiler } from "../reports/compiler.ts"
import { ReportLinks, reportControl } from "../reports/links.ts"
import { ReportRepairs } from "../reports/repair.ts"
import { Morning, type ReportPorts } from "../reports/output.ts"
import { Recall } from "../memory/recall.ts"
import { Notes } from "../memory/notes.ts"
import { Goals } from "../memory/goals.ts"
import { Learning } from "../memory/learning.ts"
import { Signals } from "../memory/signals.ts"
import { Outings, type OutingPort } from "../discovery/outings.ts"
import { SharedTime } from "../discovery/shared-time.ts"
import { Radar } from "../discovery/radar.ts"
import { Preferences } from "../memory/preferences.ts"
import { Preparation } from "../discovery/prepare.ts"
import { Followups } from "../discovery/next.ts"
import { Discovery } from "../discovery/search.ts"
import { Intake, type ResolutionPort } from "../work/intake.ts"
import { questionCurrent } from "../work/appointment.ts"
import { bindReplyCheck, replyCheckCurrent, checkForReply } from "../work/reply-check.ts"
import { chatCurrent, chatTurn } from "../surfaces/texts.ts"
import { mailTurn } from "../surfaces/mail.ts"
import type { MailReader } from "../adapters/mail.ts"
import { rundown, rundownCurrent } from "../surfaces/rundown.ts"
import { freeTime } from "../surfaces/availability.ts"
import { bindLibrary, libraryCurrent } from "../work/library-followups.ts"
import { Library, type LibraryPort } from "../work/library.ts"
import { Printing, type PrinterPort } from "../work/printing.ts"
import { bindList, ListActions } from "../work/list-turn.ts"
import type { Lists } from "../work/list-source.ts"
import { bindTaskReference, tasksCurrent } from "../work/task-selection.ts"
import { TaskActions, type PersonalBoard } from "../work/tasks.ts"
import { Negotiations, type Coordination } from "../work/coordination.ts"
import { Plans, type CalendarBinding } from "../work/plans.ts"
import { Outgoing, type Messaging } from "../work/outgoing.ts"
import { join } from "node:path"
import { Lanes } from "./lanes.ts"
import { Runtime, type Context, type Handler, type Ports } from "./runtime.ts"
import { Store } from "./store.ts"
import { key, minute, requireThat, sensitive } from "./util.ts"
import { type Settings } from "./settings.ts"
import type { Message, Outcome, Transport } from "./types.ts"
import { modelControl, lastModels } from "../providers/attribution.ts"
import { Agent, type AgentOptions } from "../providers/agent.ts"
import { extractText, type Uploaded } from "../delivery/text-source.ts"
import { isPdf, pageRequest, readDocuments } from "../delivery/pdf.ts"
import { Sessions } from "../providers/context.ts"
import { Registry } from "../tools/registry.ts"
import { directQuantity, registerMath } from "../tools/quantities.ts"
import { registerMemory } from "../tools/daily.ts"
import { Memory, type MemoryPort } from "../memory/service.ts"
import { Jobs, JournalTransport } from "../surfaces/jobs.ts"
import { MediaVault, Selections } from "../surfaces/media.ts"
import { lookup, type LookupPort } from "../surfaces/lookups.ts"
import { Calls } from "../surfaces/voice.ts"
import { Screens } from "../surfaces/display.ts"
import { voiceMemo, type Narrator } from "../surfaces/memos.ts"
import { branch, type ThreadPort } from "../surfaces/threads.ts"
import { countdownCurrent, refreshCountdown } from "../ops/timer-control.ts"
import { Wakes, scheduleTurn, type AlarmPort } from "../ops/wakes.ts"
import { EventReminders, type EventBinding } from "../ops/event-reminders.ts"
import { isVoice } from "./inbox.ts"

export type Wiring = {
  hours?: HoursPort
  wave?: WaveEvidence
  guidance?: WorkerGuidance
  displays?: Screens["bindings"]
  libraries?: Map<string, LibraryPort>
  daily?: DailyPlan
  research?: Research
  guests?: GuestPort
  personal?: PersonalRecords
  funds?: Funds
  sampleActivity?: ActivityPort
  travel?: TripPort
  printer?: PrinterPort
  lists?: Lists
  tasks?: PersonalBoard
  outings?: OutingPort
  calendar?: CalendarBinding
  coordination?: Coordination
  memo?: Narrator
  root: string
  settings: Settings
  store: Store
  ports: Ports
  memory: MemoryPort
  agent: Omit<AgentOptions, "registry">
  lookup?: Omit<LookupPort, "selections">
  alarms?: AlarmPort
  threads?: ThreadPort
  scan?: import("../delivery/scan.ts").ScanReader
  analyze?: (
    text: string,
    files: Uploaded[],
    signal: AbortSignal,
  ) => Promise<Outcome & { evidenceOnly?: boolean }>
  handlers?: Handler[]
  roles?: Record<string, RoleBinding>
  resolutions?: ResolutionPort
  reports?: { ports: ReportPorts; base: string }
  messaging?: Messaging
  sampleMail?: MailReader
  knowledge?: Parameters<typeof knowledge>[2]
  isFixture: boolean
  events?: EventBinding[]
}
export class Installation {
  negotiations: Negotiations
  notes: Notes
  recall: Recall
  runtime: Runtime
  memory: Memory
  registry: Registry
  agent: Agent
  selections: Selections
  vault: MediaVault
  wakes: Wakes
  lanes: Lanes
  calls: Calls
  jobs: Jobs
  journal: JournalTransport
  sessions: Sessions
  wiring: Wiring
  manuals = new Manuals()
  learning: Learning
  preparation: Preparation
  discovery: Discovery
  intake: Intake
  decisions: DecisionDesk
  attention: Attention
  contacts: Contacts
  morning?: Morning
  reportAction?: Handler
  reminders: EventReminders
  preferences: Preferences
  library: Library
  printing: Printing
  lists: ListActions
  tasks: TaskActions
  plans: Plans
  departures: Departures
  guests?: Guests
  venues?: Venues
  screens: Screens
  outgoing: Outgoing
  signals: Signals
  radar: Radar
  goals: Goals
  outings?: Outings
  followups?: Followups
  constructor(w: Wiring) {
    requireThat(
      (w.settings.mode === "fixture") === w.isFixture,
      "auth",
      "Do not use fixture effects outside a fixture installation",
    )
    const { store } = w
    this.lanes = new Lanes(store)
    this.wiring = w
    this.memory = new Memory(store, w.memory)
    this.registry = new Registry(store)
    this.notes = new Notes(this.memory)
    this.recall = new Recall(this.memory)
    this.goals = new Goals(this.memory, w.agent.persona.profile, w.settings.profile.principalRef)
    this.learning = new Learning(
      this.memory,
      w.settings.profile.timeZone,
      w.settings.memory.feedbackMonthlyUsd,
    )
    this.preparation = new Preparation(store)
    this.discovery = new Discovery(store)
    this.signals = new Signals(this.learning, w.settings.profile.principalRef)
    this.radar = new Radar(this.discovery, this.signals)
    if (w.travel?.between) this.radar.shared = new SharedTime(this.signals, w.travel, w.lookup)
    if (w.lookup) this.followups = new Followups(this.preparation, w.lookup)
    registerMemory(this.registry, this.memory)
    registerMath(this.registry)
    knowledge(this.registry, this.manuals, w.knowledge)
    this.selections = new Selections(store)
    this.vault = new MediaVault(store, join(w.root, "files"))
    if (w.guests) this.guests = new Guests(w.guests)
    if (w.hours) this.venues = new Venues(w.hours, this.selections)
    this.screens = new Screens(w.settings.profile.principalRef, this.selections, this.memory, w.displays)
    this.sessions = new Sessions(store)
    this.preferences = new Preferences(this.learning, this.sessions)
    this.outgoing = new Outgoing(w.messaging)
    this.plans = new Plans(w.calendar, (ref) => this.radar.currentOption(ref))
    this.plans.followups = this.followups
    if (w.outings) {
      this.outings = new Outings(store, w.outings, this.preparation)
      this.plans.listing = this.outings
    }
    this.departures = new Departures(store, w.calendar?.read, w.travel)
    this.departures.lists = w.lists
    this.departures.venues = this.venues
    this.departures.calendarVersion = () =>
      w.lookup?.revision?.("calendar", "") ?? w.lookup?.version?.("calendar", "")
    this.departures.listVersion = (name) =>
      w.lookup?.revision?.("list", name) ?? w.lookup?.version?.("list", name)
    if (this.outings) this.departures.arrivalCurrent = (terms, s) => this.outings!.arrivalCurrent(terms, s)
    this.departures.selected = (ctx) => this.followups?.eventIdentity(ctx)
    this.library = new Library(w.libraries)
    this.calls = new Calls(store)
    this.journal = new JournalTransport(store)
    this.wakes = new Wakes(store)
    this.agent = new Agent({
      toolNames: (ctx) => selectTools(this.registry, ctx),
      ...w.agent,
      registry: this.registry,
      priorEvidence: async (ctx) => {
        const [standard, profile, goals] = await Promise.all([
          w.agent.priorEvidence?.(ctx) ?? [],
          this.preferences.retrieve(ctx.run, ctx.turn, ctx.signal),
          this.goals.context(ctx),
        ])
        return [...standard, ...profile, ...goals]
      },
      notify: (id, e) => {
        if (this.runtime.inbox.get(id)?.origin.surface === "t3") this.journal.event(id, e)
        w.agent.notify?.(id, e)
      },
    })
    const route = (m: Message): Transport => {
      if (m.origin.surface === "t3") return this.journal
      if (isVoice(m.origin.surface) && (!w.isFixture || this.calls.known(m.origin.venue, m.origin.thread)))
        return this.calls
      return w.ports.transport
    }
    const transport: Transport = {
      send: (m, s, eligible) => route(m).send(m, s, eligible),
      inspect: (m, s) => route(m).inspect(m, s),
    }
    this.runtime = new Runtime(store, w.settings, {
      ...w.ports,
      transport,
      learnedVolume: (context) => this.signals.recommend(context, ""),
      onDrain: async () => {
        await Promise.all([this.printing.drain(), this.lanes.drain()])
        await w.ports.onDrain?.()
      },
      onEvent: (e) => {
        this.memory.revised(e.request, e.revision)
        const accepted = this.runtime.inbox.get(e.request)!
        this.outgoing.bind(this.runtime, accepted)
        bindReplyCheck(this.runtime, this.outgoing, accepted)
        bindTaskReference(this.runtime, accepted)
        bindList(this.runtime, accepted)
        bindLibrary(this.runtime, accepted)
        this.printing.invalidate(accepted)
        this.preparation.stop()
        this.outings?.preparation.incoming()
        this.radar.stop()
        this.followups?.incoming(accepted)
        w.ports.onEvent?.(e)
      },
      onCancel: (run) => {
        this.printing.invalidate(run)
        this.reminders.stop(run)
        store.remove("outing-wait", key(run.id, run.revision))
        w.ports.onCancel?.(run)
      },
      noticeCurrent: (m) => this.negotiations.eligible(m) && w.ports.noticeCurrent?.(m) !== false,
      refreshUnsent: (r, n) => refreshCountdown(store, r, n),
      currentOutcome: (r) =>
        questionCurrent(r, store.clock.now()) &&
        libraryCurrent(this.runtime, r) &&
        readingCurrent(r, store.clock.now()) &&
        chatCurrent(r, this.outgoing) &&
        replyCheckCurrent(r, this.outgoing, store.clock.now()) &&
        tasksCurrent(store, r) &&
        dueCurrent(store, r) &&
        commitmentViewCurrent(store, r) &&
        rundownCurrent(this.runtime, r) &&
        countdownCurrent(store, r) &&
        this.recall.eligible(r) &&
        this.outings?.eligible(r) !== false &&
        this.followups?.current(r) !== false &&
        this.departures.current(r) &&
        (!r.payload?.roster || this.guests?.eligible(r, store) === true) &&
        (!r.payload?.hours || this.venues?.eligible(r) === true) &&
        this.screens.eligible(r) &&
        this.radar.eligible(r) &&
        w.ports.currentOutcome?.(r) !== false,
      callAvailable: (r) =>
        this.calls.connected(r.origin.venue, r.origin.thread) ||
        (w.isFixture && !this.calls.known(r.origin.venue, r.origin.thread)),
      literal: async (ctx) => {
        if (
          ctx.run.upload ||
          (ctx.turn.attachmentCount ?? 0) > ctx.run.media.length ||
          ctx.run.media.some(isPdf) ||
          (ctx.turn.reply &&
            (/\b(?:pdfs?|attached files?|uploaded documents?|attachments?|pages?|pgs?\.)\b/i.test(
              ctx.run.text,
            ) ||
              pageRequest(ctx.run.text)) &&
            this.vault.resolve(ctx.turn).some(isPdf))
        )
          return this.attachment(ctx)
        const followup = await checkForReply(ctx, this.outgoing)
        if (followup || this.runtime.inbox.current(ctx.fence)?.state !== "running") return followup
        const texts = await chatTurn(ctx, this.outgoing)
        if (texts || this.runtime.inbox.current(ctx.fence)?.state !== "running") return texts
        const mail = await mailTurn(
          ctx,
          this.memory,
          w.isFixture ? w.sampleMail : w.knowledge?.mail,
          w.isFixture,
        )
        if (mail || this.runtime.inbox.current(ctx.fence)?.state !== "running") return mail
        const list = await this.lists.handle(ctx)
        if (list || this.runtime.inbox.current(ctx.fence)?.state !== "running") return list
        const cash = await cashTurn(ctx, w.funds, w.isFixture)
        if (cash) return cash
        const statement = await financeTurn(ctx, w.personal, w.isFixture ? w.sampleActivity : undefined)
        if (statement) return statement
        const note = await this.notes.handle(ctx)
        if (note) return note
        const promise = await commitmentTurn(ctx, this.tasks)
        if (promise || !this.runtime.inbox.current(ctx.fence)) return promise
        const history = await this.recall.handle(ctx)
        if (history || !this.runtime.inbox.current(ctx.fence)) return history
        const amount = measurementTurn(ctx)
        if (amount) return amount
        const count = directQuantity(ctx.run.text)
        if (count && !ctx.run.media.length) return { text: count }
        const group = await compound(ctx, {
          calendar: (c) => this.lookup(c),
          hours: async (c) =>
            this.venues?.handle(
              c,
              async (q) => this.followups?.placeAtEvent(q),
              (q) => this.recall.place(q),
            ),
        })
        if (group || this.runtime.inbox.current(ctx.fence)?.state !== "running") return group
        const shared = await this.radar.shared?.follow(ctx, this.plans.binding)
        if (shared || !this.runtime.inbox.current(ctx.fence)) return shared
        const day = await rundown(ctx, this.tasks, this.followups)
        if (day || !this.runtime.inbox.current(ctx.fence)) return day
        const free = await freeTime(ctx, this.followups)
        if (free || this.runtime.inbox.current(ctx.fence)?.state !== "running") return free
        const trip = await this.departures.handle(ctx)
        if (trip || this.runtime.inbox.current(ctx.fence)?.state !== "running") return trip
        const outing = await this.outings?.handle(ctx, this.plans.binding)
        if (outing || this.runtime.inbox.current(ctx.fence)?.state !== "running") return outing
        const handled =
          (await this.negotiations.handle(ctx)) ??
          this.decisions.handle(ctx) ??
          (await this.goals.handle(ctx)) ??
          (await this.guests?.handle(ctx)) ??
          (await ownedPage(ctx, w.research)) ??
          (await personalTurn(ctx, this.memory, w.personal)) ??
          (await voiceMemo(ctx, this.vault, w.memo)) ??
          (await this.plans.handle(ctx))
        if (handled || this.runtime.inbox.current(ctx.fence)?.state !== "running") return handled
        const library = await this.library.handle(ctx)
        if (library || this.runtime.inbox.current(ctx.fence)?.state !== "running") return library
        const task = (await dueTasks(ctx, this.tasks)) ?? (await this.tasks.handle(ctx))
        if (task || this.runtime.inbox.current(ctx.fence)?.state !== "running") return task
        const printer = await this.printing.handle(ctx)
        if (printer || this.runtime.inbox.current(ctx.fence)?.state !== "running") return printer
        return this.outgoing.handle(ctx, this.agent)
      },
      before: (ctx) => this.quick(ctx),
      answer: w.ports.answer ?? this.agent.answer,
      after: (run, turn) => {
        if (run.payload?.privateReading || modelControl(run.text)) return
        this.preparation.delivered(this.runtime, run)
        this.radar.delivered(run)
        this.outings?.preparation.delivered(this.runtime, run, turn)
        this.outgoing.delivered(run, this.runtime)
        this.screens.delivered(run, turn)
        const allowed = !isVoice(turn.source) || turn.consent
        if (allowed && !run.payload?.privateProfile && !run.payload?.privateRecall && !sensitive(turn.text)) {
          this.memory.record(run, turn)
        }
        if (
          allowed &&
          !run.payload?.privateProfile &&
          !run.payload?.privateNote &&
          !run.payload?.privateRecall &&
          !sensitive(turn.text)
        ) {
          this.preferences.captureReaction(run, turn)
          this.sessions.add(run.session, {
            role: "user",
            content: turn.text,
            at: turn.at,
            ref: run.id,
            revision: run.revision,
          })
          if (run.proof && run.outcome && !run.payload?.verbatimFile)
            this.sessions.add(run.session, {
              role: "assistant",
              content: run.outcome.text,
              at: run.updated,
              ref: run.id,
              revision: run.revision,
            })
        }
        w.ports.after?.(run, turn)
        this.followups?.delivered(this.runtime, run, turn)
      },
    })
    this.negotiations = new Negotiations(this.runtime, w.coordination, w.calendar)
    this.reminders = new EventReminders(this.runtime, this.wakes, w.events ?? [])
    this.runtime.workers.guidance = w.guidance
    this.runtime.workers.evidence = (run, signal) =>
      this.preferences.retrieve(run, this.runtime.inbox.source(run)!, signal)
    this.attention = new Attention(
      store,
      w.settings.profile.timeZone,
      w.settings.attention.maxOrdinaryDecisions,
    )
    this.decisions = new DecisionDesk(this.runtime, this.attention, w.daily?.goodnight)
    this.decisions.openings = this.radar.goodnight(() => this.plans.binding, w.settings.profile.timeZone)
    this.contacts = new Contacts(store, w.settings.morning.contactCooldownDays)
    this.outgoing.contactAction = (person, at) => this.contacts.acted(person, at)
    if (w.reports) {
      if (!w.isFixture && !w.reports.ports.repair) {
        const repair = new ReportRepairs(this.runtime)
        w.reports.ports.repair = repair.open
        w.reports.ports.recovered = repair.close
      }
      const links = new ReportLinks(store, w.reports.base)
      this.morning = new Morning({
        store,
        links,
        ports: w.reports.ports,
        root: w.root,
        settings: w.settings,
        memory: this.memory,
        outbox: this.runtime.outbox,
        compiler: new Compiler(this.attention, this.contacts),
      })
      if (this.outings) this.outings.reports = links
      this.reportAction = reportControl(links, this.attention, (ctx, report, story, item) => {
        if (this.plans.binding) this.outings?.opened(ctx, this.plans.binding.target, report, story, item)
      })
    }
    this.intake = new Intake(
      this.runtime,
      this.memory,
      w.resolutions ?? (async () => ({ complete: false, through: 0, rows: [] })),
    )
    if (w.wave) {
      w.wave.intake = this.intake
      this.intake.current = (c) => w.wave!.valid(c)
      this.intake.verifyAcceptance = (c, s) => w.wave!.recheck(c, s)
    }
    this.printing = new Printing(this.runtime, this.vault, w.printer)
    this.lists = new ListActions(w.lists)
    this.tasks = new TaskActions(this.intake, w.tasks)
    if (w.research) researchTools(this.registry, w.research)
    lifeTools(this.registry, this.tasks, this.library, this.printing, w.personal)
    this.jobs = new Jobs(this.runtime, this.vault)
    this.jobs.scheduled = new ScheduledJobs(this, w.roles ?? {}, w.daily)
  }
  private async lookup(ctx: Context) {
    const port = this.wiring.lookup
    if (port)
      return lookup(ctx, {
        ...port,
        selections: this.selections,
        captured: (e) => this.followups?.remember(ctx, e),
        agenda: (...args) => this.followups?.agenda(ctx, ...args),
      })
  }
  async quick(ctx: Context): Promise<Outcome | undefined> {
    const { run, turn, runtime } = ctx,
      w = this.wiring
    const catalog = this.agent.options.provider.catalog
    if (/^\/models?$|^\/model\s+last$/i.test(run.text)) {
      if (turn.audience !== "owner" || !turn.direct)
        return { text: "Ask me in our private chat.", failed: true }
      if (runtime.inbox.focus(run.focus)?.session !== run.session)
        return { text: "That command belongs to an earlier conversation.", failed: true, private: true }
      if (/^\/model\s+last$/i.test(run.text)) return { text: lastModels(runtime.store, run), private: true }
      if (!catalog) return { text: "This fixture has no connected Codex account.", private: true }
      const route = runtime.inbox.focus(run.focus)?.model ?? "auto"
      const snapshot = await catalog.list(ctx.signal).catch(() => undefined)
      ctx.signal.throwIfAborted()
      if (!snapshot)
        return {
          text: "I couldn’t refresh the Codex catalog. I left this conversation unchanged.",
          failed: true,
          private: true,
        }
      const releases = snapshot.map(
        ({ family, model }) => family[0].toUpperCase() + family.slice(1) + " · " + model,
      )
      return { text: ["This conversation uses " + route + ".", ...releases].join("\n"), private: true }
    }
    if (
      /^\/model\b/i.test(run.text) &&
      !/^\/model\s+(?:(?:astra|sol|luna|fallback)(?:\s|$)|auto$)/i.test(run.text)
    )
      return {
        text: "Choose a family with /model astra, /model sol, /model luna or /model auto. /models shows the current releases.",
        failed: true,
      }
    const setting = run.text.match(/^\/model\s+(astra|sol|luna|fallback|auto)$/i)
    if (setting) {
      if (setting[1].toLowerCase() === "fallback" && !this.agent.options.fallback)
        return {
          text: "This session uses Codex. Choose Astra, Sol, Luna or auto. I left the current choice in place.",
          failed: true,
        }
      const family = setting[1].toLowerCase()
      const resolved =
        catalog && family !== "auto"
          ? await catalog.resolve(family, {}, ctx.signal, true).catch(() => undefined)
          : undefined
      ctx.signal.throwIfAborted()
      if (catalog && family !== "auto" && !resolved)
        return {
          text: "I couldn’t verify a current release for that family. I left this conversation unchanged.",
          failed: true,
        }
      if (!runtime.inbox.current(ctx.fence)) return { text: "This request has changed.", failed: true }
      const f = runtime.inbox.focus(run.focus)
      if (f?.session !== run.session)
        return {
          text: "That command belongs to an earlier conversation. This model is unchanged.",
          failed: true,
        }
      runtime.store.put("focus", run.focus, {
        ...f,
        model: family === "auto" ? undefined : family,
      })
      return {
        text:
          "This conversation uses " +
          family +
          (resolved && turn.audience === "owner" && turn.direct ? " (" + resolved + ")" : "") +
          ".",
      }
    }
    if (w.threads) {
      const result = await branch(ctx, w.threads)
      if (result) return result
    }
    if (/^\/thread\b|^\/vc\b/.test(turn.text) && !w.ports.before)
      return { text: "That surface isn’t connected here.", failed: true }
    const item = (await this.screens.handle(ctx, w.lookup)) ?? (await this.reportAction?.(ctx))
    if (item) return item
    const feedback = await this.preferences.handle(ctx)
    if (feedback) return feedback
    const idea = await this.radar.answer(ctx, this.plans.binding)
    if (idea) return idea
    const hours = await this.venues?.handle(
      ctx,
      async (c) => this.followups?.placeAtEvent(c),
      (c) => this.recall.place(c),
    )
    if (hours || runtime.inbox.current(ctx.fence)?.state !== "running") return hours
    if (w.lookup) {
      const answer = (await this.followups?.answer(ctx)) ?? (await this.lookup(ctx))
      if (answer) return answer
    }
    const event = await this.reminders.handle(ctx)
    if (event || runtime.inbox.current(ctx.fence)?.state !== "running") return event
    const wake = await scheduleTurn(ctx, w.alarms)
    if (wake || runtime.inbox.current(ctx.fence)?.state !== "running") return wake
    if (
      run.media.length ||
      /\b(?:attachments?|(?:this|that|these|those|my|the|both) (?:two )?(?:\w+ )?(?:pdfs?|photos?|images?|pictures?|screenshots?|voice notes?)|(?:pdfs?|photos?|images?|pictures?|screenshots?|voice notes?) (?:I |we )?(?:sent|attached|uploaded))\b/i.test(
        run.text,
      )
    )
      return this.attachment(ctx)
    for (const h of w.handlers ?? []) {
      const answer = await h(ctx)
      if (answer || runtime.inbox.current(ctx.fence)?.state !== "running") return answer
    }
    return w.ports.before?.(ctx)
  }
  private async attachment(ctx: Context): Promise<Outcome> {
    const { turn, run, runtime, fence, signal } = ctx
    const media = this.vault.resolve(run.media.length ? { ...turn, media: run.media } : turn)
    const count = run.upload?.expected ?? Math.max(turn.attachmentCount ?? 0, run.media.length, media.length)
    const missing = Math.max(0, count - media.length)
    if (!media.length || missing) {
      const live = runtime.inbox.current(fence)
      requireThat(live, "cancelled")
      live.payload = { ...live.payload, needsMedia: true }
      runtime.inbox.save(live)
    }
    if (run.upload?.ambiguous)
      return {
        text: "I can’t tell which file fills the gap. Please send all " + count + " files together in order.",
        failed: true,
      }
    if (!media.length)
      return { text: "I couldn’t retrieve that attachment. Can you send the file again?", failed: true }
    const read = this.wiring.analyze
    const pdf = media.some(isPdf)
    if (
      pdf &&
      (turn.audience !== "owner" ||
        turn.actor !== runtime.settings.profile.principalRef ||
        !turn.direct ||
        !["t3", "discord"].includes(turn.source))
    )
      return { text: "Please send the PDF in a private conversation.", failed: true }
    if (media.length > 8 || media.reduce((n, f) => n + f.bytes, 0) > 60 * 1024 * 1024)
      return {
        text: "Please send up to eight files at a time, under 60 MB in total.",
        failed: true,
        private: true,
      }
    const input = media.map((m, i) => ({
      bytes: this.vault.read(m, turn.actor),
      type: m.type,
      name: m.name,
      position: 1 + (run.upload?.positions[run.media.findIndex((f) => f.ref === m.ref)] ?? i),
    }))
    const {
      files,
      gap: documentGap,
      note,
    } = pdf
      ? await readDocuments(input, run.text, signal, this.wiring.scan)
      : { files: input, gap: "", note: "" }
    const slots = Array.from({ length: count }, (_, i) => i + 1).filter(
      (n) => !input.some((row) => row.position === n),
    )
    const missed = missing
      ? "I received " +
        media.length +
        " of " +
        count +
        " files. Please resend the missing " +
        (missing === 1 ? "file" : "files") +
        " (" +
        slots.join(", ") +
        ")."
      : ""
    const gap = [documentGap, missed].filter(Boolean).join("\n")
    const live = runtime.inbox.current(fence)
    requireThat(live && !signal.aborted, "cancelled")
    if (!files.length) return { text: gap, failed: true, private: true }
    const incompleteComparison =
      !!gap && /\b(?:compare|comparison|differences?|which (?:one|of these)|side by side)\b/i.test(run.text)
    const exact = extractText(
      ctx,
      files,
      this.vault,
      (pdf && pageRequest(run.text)) || incompleteComparison,
      count,
    )
    if (exact) {
      live.payload = { ...live.payload, verbatimFile: true }
      runtime.inbox.save(live)
      return {
        ...exact,
        text: [exact.text, note, gap].filter(Boolean).join("\n"),
        failed: !!gap || exact.failed,
      }
    }
    if (!read)
      return {
        text: ["I have " + files.length + " file(s), but the file reader is unavailable.", gap]
          .filter(Boolean)
          .join("\n"),
        failed: true,
      }
    const prompt = incompleteComparison
      ? "Describe only the supplied files briefly, in their original order. Some inputs are missing. Do not compare, assume what is missing, request a resend, or report an action."
      : run.text
    const result = await read(prompt, files, signal)
    requireThat(runtime.inbox.current(fence) && !signal.aborted, "cancelled")
    if (
      "evidenceOnly" in result &&
      result.evidenceOnly &&
      result.evidence?.length &&
      !result.failed &&
      !gap &&
      !note
    ) {
      const answer = await this.agent.answer({
        ...ctx,
        files: { summary: result.text, refs: result.evidence },
      })
      if (answer) return { ...answer, private: true }
    }
    return {
      text: [result.text, note, gap].filter(Boolean).join("\n"),
      evidence: result.evidence,
      failed: !!gap || result.failed,
      private: true,
    }
  }
  // Connected service entry point. Tests can also await a complete, serial
  // maintenance pass via poll() when simulating discrete clock jumps.
  pulse(boot = false) {
    if (!this.runtime.open) return
    const lanes = this.lanes
    const scheduled = this.jobs.scheduled
    if (scheduled)
      for (const lane of ["alarm", "morning", "ordinary"] as const)
        lanes.start("jobs-" + lane, () => scheduled.poll(lane, boot))
    if (this.negotiations.wire) lanes.start("peer", () => this.negotiations.poll())
    lanes.start("decisions", () => this.decisions.poll())
    lanes.start("wakes", () => this.wakes.poll())
    lanes.start("print", () => this.printing.poll(boot))
    lanes.start("interactive", () => this.runtime.tick(boot, "interactive"))
    lanes.start("deadlines", () => this.runtime.tick(boot, "deadlines"))
    lanes.start("workers", () => this.runtime.tick(boot, "workers"))
    if (this.wiring.wave) lanes.start("wave", () => this.wiring.wave!.poll())
    lanes.start("intake", () => this.intake.poll())
    lanes.start("receipts", () => this.reconcile(boot))
    lanes.start("memory", () => (boot ? this.memory.flush(8) : this.memory.flushDue(8)))
    lanes.start("idle", () => this.idle())
  }
  async poll(boot = false) {
    await this.printing.poll(boot)
    await Promise.all([
      this.runtime.tick(boot),
      this.wakes.poll(),
      this.decisions.poll(),
      this.negotiations.poll(),
    ])
    await this.jobs.scheduled?.poll()
    await this.wiring.wave?.poll()
    await this.intake.poll()
    await this.reconcile(boot)
    if (boot) await this.memory.flush()
    else await this.memory.flushDue()
    await this.idle()
  }
  private async reconcile(boot: boolean) {
    await Promise.all([
      this.outgoing.reconcile(this.runtime),
      this.plans.reconcile(this.runtime),
      this.library.reconcile(this.runtime),
      this.tasks.reconcile(this.runtime),
      this.lists.reconcile(this.runtime),
    ])
    if (this.tasks.port)
      await this.tasks.refresh(boot).catch(() => this.runtime.store.metric("plane", "index-unavailable"))
  }
  private async idle() {
    if (!this.runtime.active.size) await this.radar.sweep()
    const store = this.runtime.store
    const now = store.clock.now()
    if ((store.get<number>("maintenance", "last") ?? 0) + 5 * minute < now) {
      store.maintain()
      this.vault.expire()
      await this.sessions.compactIdle(this.runtime)
      store.put("maintenance", "last", now)
    }
  }
  clientKey() {
    return key(this.wiring.settings.installation, this.wiring.settings.profile.principalRef)
  }
}
