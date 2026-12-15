import { listTopic, showList, rememberList } from "../work/list-turn.ts"
import { refersToAppointment } from "../work/departures.ts"
import { hoursQuestion } from "../surfaces/venues.ts"
import type { Context, Runtime } from "../core/runtime.ts"
import type { Outcome, Run, Turn } from "../core/types.ts"
import { isVoice, revisionOf } from "../core/inbox.ts"
import {
  agendaDetail,
  anotherDay,
  calendarAnswer,
  calendarDetail,
  calendarText,
  agendaRange,
  inWindow,
  type CalendarRange,
} from "../surfaces/agenda.ts"
import { stableRead } from "../surfaces/lookups.ts"
import { key, minute, requireThat, sensitive } from "../core/util.ts"
import type { Calendar, CalendarItem, LookupPort } from "../surfaces/lookups.ts"
import { pattern, preferred, recordQuestion, type Pattern } from "./patterns.ts"
import { Preparation, type ReadOnly, type Scope, type Forecast } from "./prepare.ts"

type List = Awaited<ReturnType<LookupPort["list"]>>
export type Evidence =
  | { type: "calendar"; selected: CalendarItem; calendar: Calendar; known?: string[]; until?: number }
  | { type: "list"; name: string; rows: List }
type Agenda = { entries: string[]; day: boolean; meetings: boolean; range?: CalendarRange }
type Topic = {
  flight?: boolean
  agenda?: Agenda
  pattern?: Pattern
  request: string
  revision: number
  scope: Scope
  expires: number
  at: number
  source: "list" | "calendar"
  subject: string
  account?: string
  version?: string
  next?: { subject: string; account: string; flight?: boolean }
}
type ReadProof = {
  kind: Evidence["type"]
  subject: string
  stamp?: string
  version?: string
  until: number
  origin?: string
  explicit?: boolean
  account?: string
}
type Intent = "start" | "end" | "duration" | "next" | "place" | "remaining" | "finished" | "outstanding"
const listAnswer = (intent: Intent) => ["finished", "remaining", "outstanding"].includes(intent)
const follow = (text: string): Intent | undefined => {
  const q = text
    .trim()
    .toLowerCase()
    .replace(/[.!?]+$/, "")
    .replaceAll("’", "'")
    .replace(/^(?:and |okay,? |ok,? )/, "")
  if (
    /^(?:when|what time) (?:does|will|did) (?:that|it|the flight|the meeting) (?:start|begin|leave|depart|take off)$/.test(
      q,
    )
  )
    return "start"
  if (
    /^(?:when|what time) (?:does|do|will|did) (?:that|it|we|i|the flight|the meeting) (?:end|finish|wrap up|get in|land|arrive)$/.test(
      q,
    )
  )
    return "end"
  if (
    /^(?:how long (?:is|was) (?:it|that|the flight|the meeting)|how long (?:does|did) (?:that|it) (?:last|take))$/.test(
      q,
    )
  )
    return "duration"
  if (
    /^(?:what(?:'s| is) (?:right )?(?:after (?:it|that)|next after that)|what comes after (?:it|that))$/.test(
      q,
    )
  )
    return "next"
  if (/^(?:where(?:'s| is| was) (?:it|that|the meeting)|where do i go)$/.test(q)) return "place"
  if (
    /^(?:what(?:'s| is) (?:still )?(?:left|remaining)(?: on (?:it|(?:my |the )?list))?|what (?:else )?do i (?:still )?need|read (?:me )?the rest)$/.test(
      q,
    )
  )
    return "outstanding"
  if (/^(?:how many (?:items )?(?:(?:are|do i have) )?(?:left|remaining)|how many is that)$/.test(q))
    return "remaining"
  if (/^(?:what(?:'s| is) (?:already )?(?:crossed off|checked off|done)|what did i check off)$/.test(q))
    return "finished"
}
function following(data: Extract<Evidence, { type: "calendar" }>) {
  return data.calendar.events
    .filter((x) => x.confirmed && x.start >= data.selected.end)
    .sort((x, y) => x.start - y.start)[0]
}
function describe(e: Evidence, intent: Intent) {
  if (e.type === "list") {
    if (intent === "remaining") return String(e.rows.filter((r) => !r.done).length) + " left."
    if (intent === "finished")
      return (
        e.rows
          .filter((r) => r.done)
          .map((r) => r.label)
          .join(", ") || "Nothing’s checked off."
      )
    return
  }
  const a = e.selected
  if (intent === "start" || intent === "end" || intent === "duration")
    return calendarDetail(a, intent, 0).text
  if (intent === "place") return calendarText(a.place)
  if (intent === "next") {
    const next = following(e)
    if (next) return calendarDetail(next, "start", 0).text
  }
}
function refs(e: Evidence) {
  return e.type === "list"
    ? e.rows.map((x) => x.id)
    : e.calendar.events.filter((x) => x.confirmed).map((x) => x.id)
}

// Only derived, pre-checked answers may be warmed here. A venue change,
// room change, source edit or identity change must leave a cache miss.
export class Followups {
  preparation: Preparation
  port: Omit<LookupPort, "selections">
  captures = new Map<string, { data: Evidence; version?: string; revision: number }>()
  generation = 0
  constructor(preparation: Preparation, port: Omit<LookupPort, "selections">) {
    this.preparation = preparation
    this.port = port
  }
  incoming(run: Run) {
    this.generation++
    this.preparation.stop()
    const store = this.preparation.store
    if (
      !follow(run.text) &&
      !agendaDetail(run.text) &&
      !anotherDay(run.text) &&
      !refersToAppointment(run.text) &&
      !hoursQuestion(run.text)?.implicit
    )
      store.remove("follow-topic", run.session)
    for (const [id] of this.captures) if (!store.get("run", id)) this.captures.delete(id)
  }
  remember(ctx: Context, evidence: Evidence) {
    const subject = evidence.type === "calendar" ? evidence.selected.id : evidence.name
    const version = this.port.version?.(evidence.type, subject, evidence)
    this.protect(
      ctx,
      evidence.type,
      subject,
      version,
      undefined,
      evidence.type === "calendar" ? evidence.until : undefined,
      evidence.type === "calendar" ? evidence.selected.account : undefined,
    )
    if (
      !ctx.runtime.inbox.current(ctx.fence) ||
      ctx.turn.audience !== "owner" ||
      (isVoice(ctx.turn.source) && !ctx.turn.consent)
    )
      return
    if (this.captures.size >= 20) this.captures.delete(this.captures.keys().next().value!)
    this.captures.set(ctx.run.id, { data: evidence, version, revision: ctx.run.revision })
  }
  agenda(
    ctx: Context,
    calendar: Calendar,
    shown: CalendarItem[],
    until: number,
    day: boolean,
    meetings: boolean,
    range?: CalendarRange,
  ) {
    const version = this.port.version?.("calendar", "", { type: "calendar", calendar })
    this.protect(ctx, "calendar", "", version, undefined, until)
    const live = ctx.runtime.inbox.current(ctx.fence)
    if (!live || ctx.turn.audience !== "owner" || (isVoice(ctx.turn.source) && !ctx.turn.consent)) return
    const agenda: Agenda = { entries: shown.map((e) => key(e.account, e.id)), day, meetings, range }
    live.payload = { ...live.payload, agenda }
    ctx.runtime.inbox.save(live)
  }
  availability(ctx: Context, calendar: Calendar, until: number) {
    this.protect(
      ctx,
      "calendar",
      "",
      this.port.version?.("calendar", "", { type: "calendar", calendar }),
      undefined,
      until,
    )
  }
  private place(t: Turn) {
    return key(t.source, t.venue, t.thread, t.room, t.device)
  }
  private valid(topic: Topic, session: string, explicit = false) {
    const store = this.preparation.store
    const last = store.get<Run>("run", topic.request)
    return !!(
      last?.proof &&
      last.state === "done" &&
      last.revision === topic.revision &&
      last.session === session &&
      topic.expires > store.clock.now() &&
      (explicit || store.get<Topic>("follow-topic", session)?.request === topic.request)
    )
  }
  private topic(ctx: Context) {
    const {
      runtime: { store },
      turn,
      run,
    } = ctx
    if (turn.audience !== "owner" || (isVoice(turn.source) && !turn.consent)) return
    const reply = turn.reply
    let topic: Topic | undefined
    if (reply) {
      if (reply.venue !== turn.venue || reply.thread !== turn.thread) return
      const ref = key(turn.actor, turn.source, reply.venue, reply.thread, reply.message)
      const answer = store.get<{ run: string; revision: number; kind: string }>("sent-detail", ref)
      const input = store.get<{ request: string }>("message", ref)
      if (answer && answer.kind !== "answer") return
      const request = answer?.run ?? input?.request
      const to = request && store.get<Run>("run", request)
      if (
        !to ||
        !to.proof ||
        to.session !== run.session ||
        (answer && to.revision !== answer.revision) ||
        (reply.revision !== undefined && to.revision !== reply.revision)
      )
        return
      topic = store.get<Topic>("follow-reference", revisionOf(to))
    } else topic = store.get<Topic>("follow-topic", run.session)
    if (
      topic &&
      this.valid(topic, run.session, !!reply) &&
      topic.scope.place === this.place(turn) &&
      topic.scope.principal === turn.actor
    )
      return topic
  }
  private protect(
    ctx: Context,
    kind: Evidence["type"],
    subject: string,
    version?: string,
    anchor?: Topic,
    limit?: number,
    account?: string,
  ) {
    const live = ctx.runtime.inbox.current(ctx.fence)
    requireThat(live && !ctx.signal.aborted, "expired")
    const until = Math.min(
      ctx.runtime.store.clock.now() + minute,
      limit ?? Infinity,
      anchor?.expires ?? Infinity,
    )
    const proof: ReadProof = {
      kind,
      subject,
      account,
      version,
      until,
      stamp: this.port.revision?.(kind, subject),
      origin: anchor ? revisionOf({ id: anchor.request, revision: anchor.revision }) : undefined,
      explicit: !!ctx.turn.reply,
    }
    live.payload = { ...live.payload, readProof: proof, agenda: undefined }
    ctx.runtime.inbox.save(live)
  }
  current(run: Run) {
    const proof = run.payload?.readProof as ReadProof | undefined
    if (!proof) return true
    const store = this.preparation.store
    if (
      proof.until <= store.clock.now() ||
      this.port.revision?.(proof.kind, proof.subject) !== proof.stamp ||
      (proof.version && this.port.version?.(proof.kind, proof.subject) !== proof.version)
    )
      return false
    if (!proof.origin) return true
    const topic = store.get<Topic>("follow-reference", proof.origin)
    return !!topic && this.valid(topic, run.session, proof.explicit)
  }
  private reader(topic: Topic, session: string, data?: Evidence): ReadOnly {
    return {
      capability: "passive-read",
      read: async (n) => {
        requireThat(data && topic.version)
        const value = describe(data, n.intent as Intent)
        requireThat(value && Buffer.byteLength(value) <= 2400)
        return {
          value,
          validUntil: Math.min(n.expires, topic.at + 60_000),
          refs: refs(data),
          sourceVersion: topic.version,
        }
      },
      fresh: (scope, answer) =>
        !!topic.version &&
        scope.source === topic.scope.source &&
        this.valid(topic, session) &&
        this.port.version?.(topic.source, topic.subject) === answer.sourceVersion,
    }
  }
  eventIdentity(ctx: Context) {
    const topic = this.topic(ctx)
    if (
      topic?.source === "calendar" &&
      topic.account &&
      (!topic.agenda?.range || topic.agenda.range.to > ctx.runtime.store.clock.now())
    )
      return key(topic.account, topic.subject)
  }
  delivered(app: Runtime, run: Run, t: Turn) {
    const next = run.payload?.following as
      { from: string; subject: string; account: string; flight?: boolean } | undefined
    const trip = (run.payload?.itinerary as { trip?: { subject: string; account: string } } | undefined)?.trip
    const appointment = (run.payload?.appointment ?? trip) as { subject: string; account: string } | undefined
    const list = listTopic(run)
    const proof =
      (run.payload?.readProof as ReadProof | undefined) ??
      (appointment
        ? { kind: "calendar" as const, ...appointment, origin: undefined }
        : list
          ? { kind: "list" as const, subject: list, origin: undefined, account: undefined }
          : undefined)
    if (proof?.origin && run.proof && run.state === "done") {
      const store = app.store,
        prior = store.get<Topic>("follow-reference", proof.origin)
      if (prior && this.valid(prior, run.session, proof.explicit)) {
        const topic: Topic =
          next && prior.source === "calendar" && prior.request === next.from
            ? {
                ...prior,
                subject: next.subject,
                account: next.account,
                flight: next.flight,
                request: run.id,
                revision: run.revision,
                version: undefined,
                next: undefined,
                pattern: undefined,
                scope: {
                  ...prior.scope,
                  subject: key(run.session, "calendar", next.account, next.subject),
                  revision: run.revision,
                  source: key(run.id),
                },
              }
            : prior
        store.put("follow-reference", revisionOf(run), topic, { due: topic.expires })
        if (app.inbox.focus(run.focus)?.last === run.id)
          store.put("follow-topic", run.session, topic, { due: topic.expires })
      }
    }
    const capture = this.captures.get(run.id)
    this.captures.delete(run.id)
    if (
      run.payload?.freeReading ||
      run.payload?.openingSearch ||
      !proof ||
      proof.origin ||
      t.audience !== "owner" ||
      (isVoice(t.source) && !t.consent) ||
      run.state !== "done" ||
      !run.proof ||
      run.revision !== app.inbox.get(run.id)?.revision
    )
      return
    // Only the source pointer survives a restart. Re-read the entry rather
    // than saving the complete provider response for an unasked question.
    const data = capture?.revision === run.revision ? capture.data : undefined
    const version = data ? capture?.version : undefined
    const store = app.store,
      now = store.clock.now(),
      generation = this.generation
    const { kind: source, subject, account } = proof
    const scope: Scope = {
      principal: t.actor,
      audience: t.audience,
      subject: key(run.session, source, subject),
      revision: run.revision,
      place: this.place(t),
      source: key(run.id, version),
      calendar: source === "calendar" ? key(account, run.updated) : "",
    }
    const later = data?.type === "calendar" ? following(data) : undefined
    const about =
      version && data && app.settings.memory.maxPreparations
        ? data.type === "calendar"
          ? pattern(
              run,
              t,
              data.selected.kind === "flight" ? "flight" : "appointment",
              data.selected.account,
              subject,
            )
          : pattern(run, t, "list", data.name, key(data.rows.map((x) => x.id)))
        : undefined
    const topic: Topic = {
      flight: data?.type === "calendar" ? data.selected.kind === "flight" : undefined,
      agenda: run.payload?.agenda as Agenda | undefined,
      pattern: about,
      request: run.id,
      revision: run.revision,
      scope,
      next: later
        ? { subject: later.id, account: later.account, flight: later.kind === "flight" }
        : undefined,
      expires: run.updated + 5 * minute,
      at: run.updated,
      source,
      subject,
      account,
      version,
    }
    if (topic.expires <= now) return
    store.put("follow-reference", revisionOf(run), topic, { due: topic.expires })
    if (app.inbox.focus(run.focus)?.last !== run.id) return
    store.put("follow-topic", run.session, topic, { due: topic.expires })
    if (!data || !version || !app.settings.memory.maxPreparations) return
    const defaults: Intent[] =
      data.type === "list"
        ? ["remaining", "finished"]
        : data.selected.kind === "flight"
          ? ["end", "duration"]
          : ["end", later ? "next" : data.selected.place ? "place" : "duration"]
    const foreground = () =>
      !store.db.isOpen || !app.open || app.foreground > 0 || generation !== this.generation
    setImmediate(() => {
      if (foreground() || !this.valid(topic, run.session)) return
      const options: Intent[] = data.type === "calendar" ? ["duration", "place", "next"] : []
      const canPrepare = (x: Intent) =>
        !(data.type === "calendar" && data.known?.includes(x)) && !!describe(data, x)
      const base = defaults.filter(canPrepare)
      if (
        data.type === "calendar" &&
        data.known?.length &&
        !data.known.some((x) => ["start", "wait", "both", "itinerary", "summary"].includes(x))
      )
        base.unshift("start")
      for (const option of options)
        if (base.length < 2 && !base.includes(option) && canPrepare(option)) base.push(option)
      const intents = preferred(app, run, about, base, options.filter(canPrepare))
      const needs: Forecast[] = intents.flatMap((intent, i) =>
        describe(data, intent)
          ? [
              {
                intent,
                subject: scope.subject,
                question: {
                  start: "When does it start?",
                  end: "When does it end?",
                  duration: "How long is it?",
                  next: "What’s after that?",
                  place: "Where is it?",
                  remaining: "How many are left?",
                  finished: "What’s checked off?",
                  outstanding: "What’s left?",
                }[intent],
                confidence: i ? 0.68 : 0.8,
                refs: [run.id],
                dependencies: [data.type, subject],
                expires: now + minute,
                cost: "cache" as const,
                estimatedWait: 350,
              },
            ]
          : [],
      )
      void this.preparation
        .prepare(revisionOf(run), scope, needs, this.reader(topic, run.session, data), foreground)
        .catch(() => {
          if (store.db.isOpen) store.metric(run.id, "forecast-failed")
        })
    }).unref()
  }
  async placeAtEvent(ctx: Context) {
    const { run, turn, runtime } = ctx,
      topic = this.topic(ctx)
    if (!topic || topic.source !== "calendar" || !topic.account) return
    const calendar = await stableRead(
      this.port,
      "calendar",
      topic.subject,
      (s) => this.port.calendar(s, topic.agenda?.range),
      ctx.signal,
    )
    const now = runtime.store.clock.now()
    if (
      !calendar.complete ||
      calendar.checked > now ||
      now - calendar.checked > 5 * minute ||
      !this.valid(topic, run.session, !!turn.reply)
    )
      return
    return calendar.events.find(
      (x) =>
        x.account === topic.account &&
        x.id === topic.subject &&
        x.confirmed &&
        (!topic.agenda?.range || inWindow(x, topic.agenda.range)),
    )?.place
  }
  private async fromAgenda(
    ctx: Context,
    topic: Topic,
    agenda: Agenda,
    ordinal: ReturnType<typeof agendaDetail>,
    intent?: Intent,
  ): Promise<Outcome> {
    const { run, turn, runtime } = ctx
    const day = agenda.day && anotherDay(run.text, agenda.meetings)
    const position = ordinal?.index ?? (agenda.entries.length === 1 ? 0 : undefined)
    const index = position === -1 ? agenda.entries.length - 1 : position
    const detail =
      ordinal?.detail ??
      (intent === "start" || intent === "duration" || intent === "end" || intent === "place"
        ? intent
        : undefined)
    const unavailable = (text: string): Outcome => ({ text, failed: true, private: true })
    if (!day && (index === undefined || !agenda.entries[index] || !detail))
      return unavailable(
        agenda.entries.length
          ? "Which calendar entry do you mean? Give me its number."
          : "Which calendar event do you mean?",
      )
    const origin = revisionOf({ id: topic.request, revision: topic.revision })
    if (run.payload?.readOrigin && run.payload.readOrigin !== origin)
      return unavailable("The earlier calendar view changed.")
    const range = day ? agendaRange(day, turn.at, runtime.settings.profile.timeZone) : agenda.range
    if (range && range.from >= range.to) return unavailable("That time period hasn’t started yet.")
    const calendar = await stableRead(
      this.port,
      "calendar",
      "",
      (s) => this.port.calendar(s, range),
      ctx.signal,
    )
    const now = runtime.store.clock.now()
    requireThat(
      calendar.complete &&
        calendar.checked <= now &&
        calendar.checked >= now - 5 * minute &&
        this.valid(topic, run.session, !!turn.reply),
      "expired",
    )
    if (day) {
      const result = calendarAnswer(
        calendar.events,
        day,
        now,
        runtime.settings.profile.timeZone,
        false,
        turn.at,
      )
      this.agenda(ctx, calendar, result.shown ?? [], result.until, true, day.meetings, range)
      return result.outcome
    }
    const found = calendar.events.filter(
      (e) => key(e.account, e.id) === agenda.entries[index!] && (range ? inWindow(e, range) : e.end > now),
    )
    if (found.length !== 1) return unavailable("That entry changed or ended. Ask for a fresh agenda.")
    const selected = found[0]
    const version = this.port.version?.("calendar", selected.id, { type: "calendar", calendar, selected })
    this.protect(
      ctx,
      "calendar",
      selected.id,
      version,
      topic,
      selected.end > now ? selected.end : undefined,
      selected.account,
    )
    const answer = calendarDetail(selected, detail!, now, false)
    if (!selected.confirmed) return { ...answer, private: true, text: "Tentative — " + answer.text }
    const live = runtime.inbox.current(ctx.fence)
    requireThat(live && !ctx.signal.aborted, "expired")
    live.payload = {
      ...live.payload,
      following: {
        from: topic.request,
        subject: selected.id,
        account: selected.account,
        flight: selected.kind === "flight",
      },
    }
    runtime.inbox.save(live)
    return { ...answer, private: true }
  }
  async answer(ctx: Context): Promise<Outcome | undefined> {
    const { run, runtime: app, turn } = ctx,
      intent = follow(run.text)
    if (turn.audience !== "owner" || (isVoice(turn.source) && !turn.consent) || run.media.length) return
    const ordinal = agendaDetail(run.text),
      day = anotherDay(run.text)
    if (!intent && !ordinal && !day) return
    const topic = this.topic(ctx)
    if (
      topic &&
      /\b(?:the flight|land|touch down|take off)\b/i.test(run.text) &&
      !topic.flight &&
      !ordinal &&
      !turn.reply
    )
      return
    if (
      topic?.agenda &&
      (ordinal || (day && topic.agenda.day) || (intent && !topic.account && !listAnswer(intent)))
    ) {
      return this.fromAgenda(ctx, topic, topic.agenda, ordinal, intent)
    }
    if (!intent) return
    if (
      !topic ||
      (topic.source === "list") !== listAnswer(intent) ||
      (run.payload?.readOrigin &&
        revisionOf({ id: topic.request, revision: topic.revision }) !== run.payload.readOrigin)
    ) {
      if (turn.reply || run.payload?.readOrigin)
        return {
          text: listAnswer(intent) ? "Which list do you mean?" : "Which calendar event do you mean?",
          private: true,
          failed: true,
        }
      return
    }
    const track = (version: string | undefined, text: string, refs: string[], until: number) => {
      if (version && version === topic.version)
        recordQuestion(
          ctx,
          topic.pattern,
          revisionOf({ id: topic.request, revision: topic.revision }),
          intent,
          Math.min(until, topic.expires),
          text,
          refs,
        )
    }
    const prepared = app.settings.memory.maxPreparations
      ? this.preparation.take(topic.scope, intent, this.reader(topic, run.session), turn.at)
      : undefined
    const shift = (to: Topic["next"]) => {
      const live = app.inbox.current(ctx.fence)
      if (to && live && !ctx.signal.aborted) {
        live.payload = { ...live.payload, following: { from: topic.request, ...to } }
        app.inbox.save(live)
      }
    }
    if (prepared) {
      this.protect(ctx, topic.source, topic.subject, prepared.sourceVersion, topic, prepared.validUntil)
      if (intent === "next") shift(topic.next)
      this.preparation.bind(ctx, prepared.hit, prepared.value, prepared.refs)
      track(prepared.sourceVersion, prepared.value, prepared.refs, prepared.validUntil)
      const answer = { text: prepared.value, private: true, evidence: prepared.refs }
      return topic.source === "list" ? rememberList(ctx, topic.subject, answer) : answer
    }
    let data: Evidence
    if (topic.source === "calendar") {
      const range = topic.agenda?.range
      const result = await stableRead(
        this.port,
        "calendar",
        topic.subject,
        (s) => this.port.calendar(s, range),
        ctx.signal,
      )
      const calendar = range ? { ...result, events: result.events.filter((e) => inWindow(e, range)) } : result
      const now = app.store.clock.now()
      requireThat(
        calendar.complete && calendar.checked <= now && calendar.checked >= now - 5 * minute,
        "unavailable",
      )
      const selected = calendar.events.find(
        (x) => x.account === topic.account && x.id === topic.subject && x.confirmed,
      )
      if (!selected)
        return { text: "That calendar entry is no longer confirmed.", failed: true, private: true }
      data = { type: "calendar", calendar, selected }
    } else {
      data = {
        type: "list",
        rows: await stableRead(
          this.port,
          "list",
          topic.subject,
          (s) => this.port.list(topic.subject, s),
          ctx.signal,
        ),
        name: topic.subject,
      }
    }
    const version = this.port.version?.(topic.source, topic.subject, data)
    this.protect(ctx, topic.source, topic.subject, version, topic)
    requireThat(
      this.valid(topic, run.session, !!turn.reply) && app.inbox.current(ctx.fence) && !ctx.signal.aborted,
      "expired",
    )
    if (data.type === "list" && intent === "outstanding") return showList(ctx, data.name, data.rows)
    const text = describe(data, intent)
    if (text && !sensitive(text)) {
      if (intent === "next" && data.type === "calendar") {
        const item = following(data)
        if (item) shift({ subject: item.id, account: item.account, flight: item.kind === "flight" })
      }
      const evidence = refs(data)
      track(version, text, evidence, app.store.clock.now() + minute)
      const answer = { text, private: true, evidence }
      return data.type === "list" ? rememberList(ctx, data.name, answer) : answer
    }
    return {
      text:
        intent === "next"
          ? "I don’t see another confirmed event in this window."
          : "That detail isn’t in the current entry.",
      failed: true,
      private: true,
    }
  }
}
