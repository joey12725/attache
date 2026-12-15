import { isVoice } from "../core/inbox.ts"
import { previousAnswer } from "../core/previous.ts"
import type { Context, Runtime } from "../core/runtime.ts"
import type { Run, Turn, Outcome } from "../core/types.ts"
import { bounded, key, minute, requireThat, sensitive } from "../core/util.ts"
import type { LookupPort } from "../surfaces/lookups.ts"
import { operationDigest, type Committer, type Effect } from "./authority.ts"
import {
  type CheckedList,
  folded,
  type ListChange,
  listMatches,
  listOperation,
  Lists,
  safeLabel,
} from "./list-source.ts"
import { lateReceipts } from "./receipts.ts"
import { itemPosition } from "./task-selection.ts"

type Request = { action: "add" | "done"; name?: string; value: string; indirect?: boolean }
type View = { name: string; expires: number; display: string; shown?: string }
type Binding = { id: string; revision: number; proof: string; view: View }
type Plan = { target: string; changes: ListChange[]; already: string[]; until: number; binding?: Binding }
const view = (r: Run) => r.payload?.listView as View | undefined
const fail = (text: string): Outcome => ({ text, private: true, failed: true })
const deny = "I couldn’t verify that list. I left it alone."
const authorized = (app: Runtime, t: Turn) =>
  t.audience === "owner" &&
  t.direct &&
  t.actor === app.settings.profile.principalRef &&
  (!isVoice(t.source) || t.consent === true) &&
  !t.media.length &&
  !t.attachmentCount &&
  !sensitive(t.text)
function request(text: string): Request | undefined {
  if (text.length > 520 || /[\r\n]/.test(text)) return
  const body = text
    .trim()
    .replaceAll("’", "'")
    .replace(/ +/g, " ")
    .replace(/[!?.]+$/, "")
    .replace(/^(?:(?:can|could|would) you )?(?:please )?/i, "")
    .replace(/,? please$/i, "")
  const clause = body.replace(
    /^(mark .+?) ((?:on|from) (?:my |the |our )?[a-z][a-z0-9 -]{0,34}? list) ((?:as )?(?:done|complete|completed|bought|purchased))$/i,
    "$1 $3 $2",
  )
  const suffix = /^(.+) (to|onto|on|from|off) (?:my |the |our )?([a-z][a-z0-9 -]{0,34}?) list$/i.exec(clause)
  const name = suffix?.[3].toLowerCase()
  const verb = suffix?.[1] ?? clause
  const add = /^(?:add|put) (.+)$/i.exec(verb)
  if (
    !suffix &&
    add &&
    (/\b(?:to|onto|on|for|calendar|library|playlist|alarm|task|reminder|appointment|album|music|audiobook|event|meeting|project)\b/i.test(
      add[1],
    ) ||
      /^put /i.test(verb))
  )
    return
  if (!suffix && /^mark (?:[a-z][a-z0-9_]*-\d+ |(?:the )?(?:issue|task) )/i.test(verb)) return
  if (add && (!suffix || /^(?:to|on|onto)$/i.test(suffix[2])))
    return { name, value: add[1], action: "add", indirect: !name }
  const checked =
    /^(?:check|cross|tick) off (.+)$/i.exec(verb) ?? /^(?:check|cross|tick) (.+?) off$/i.exec(verb)
  const mark = /^mark (.+?) (?:as )?(?:done|complete|completed|bought|purchased)$/i.exec(verb)
  const got = /^(?:i )?(?:just )?(?:got|picked up|bought|grabbed) (.+)$/i.exec(verb)
  const take = suffix && /^off$/i.test(suffix[2]) ? /^take (.+)$/i.exec(verb) : undefined
  const match = checked ?? mark ?? got ?? take
  if (got && /\?\s*$/.test(text)) return
  if (match && (!suffix || /^(?:on|from|off)$/i.test(suffix[2])))
    return { name, action: "done", value: match[1], indirect: !name && !checked }
}

export function listTopic(r: Run) {
  return view(r)?.name
}
export function rememberList(ctx: Context, name: string, answer: Outcome, shown?: string): Outcome {
  const live = ctx.runtime.inbox.current(ctx.fence)
  requireThat(live && !ctx.signal.aborted, "expired")
  if (authorized(ctx.runtime, ctx.turn)) {
    const listView: View = {
      name,
      shown,
      display: key(answer.text),
      expires: ctx.runtime.store.clock.now() + 5 * minute,
    }
    live.payload = { ...live.payload, listView }
    ctx.runtime.inbox.save(live)
  }
  return answer
}
export function showList(ctx: Context, name: string, rows: Awaited<ReturnType<LookupPort["list"]>>) {
  const open = rows.filter((x) => !x.done)
  requireThat(
    rows.every((x) => safeLabel(x.label)) && new Set(rows.map((x) => x.id)).size === rows.length,
    "partial",
  )
  const answer: Outcome = {
    text: open.map((x) => x.label).join(", ") || "That list is clear.",
    evidence: open.map((x) => x.id),
    private: true,
  }
  return rememberList(ctx, name, answer, key(open))
}
export function bindList(app: Runtime, run: Run) {
  const change = request(run.text)
  if (!change) return
  const turn = app.inbox.source(run)
  if (!turn || !authorized(app, turn) || turn.text.trim() !== run.text.trim()) return
  const old = previousAnswer({ run, turn, runtime: app })
  if (!old?.proof) return
  const snapshot = view(old)
  if (
    !snapshot ||
    (change.name && snapshot.name !== change.name) ||
    snapshot.display !== key(old.outcome?.text) ||
    snapshot.expires <= app.store.clock.now()
  )
    return
  const listReference: Binding = { id: old.id, revision: old.revision, proof: old.proof, view: snapshot }
  run.payload = { ...run.payload, listReference }
  app.inbox.save(run)
}
function current(ctx: Context, b: Binding) {
  const r = ctx.runtime.inbox.get(b.id)
  return (
    !!r &&
    r.focus === ctx.run.focus &&
    r.session === ctx.run.session &&
    r.revision === b.revision &&
    r.proof === b.proof &&
    r.state === "done" &&
    !r.payload?.retired &&
    key(view(r)) === key(b.view) &&
    key(r.outcome?.text) === b.view.display &&
    b.view.expires > ctx.runtime.store.clock.now()
  )
}

// Add only simple product names. Commas separate a batch. Quoting keeps a
// compound name together. Never turn a condition or another verb into an item.
function split(raw: string, add: boolean, data: CheckedList) {
  if (!add && listMatches(data, raw).length) return [raw]
  const quoted = /^["“]([^"“”]+)["”]$/.exec(raw)
  const names = quoted ? [quoted[1]] : raw.split(/,\s*(?:and )?|\s+and\s+/i)
  if (
    names.length > 8 ||
    names.some(
      (x) =>
        !safeLabel(x) ||
        x.trim() !== x ||
        x.length > 85 ||
        !/^[\p{L}\p{N}][\p{L}\p{N}\p{M} '\-’/%&().]*$/u.test(x) ||
        /\b(?:or|if|unless|instead|except|but|don'?t|not|without|then|before|after|when|maybe|add|check|cancel|delete|remove|buy|purchase|pay|send|order|schedule|call|text|email|remind|book|deliver|post|tomorrow|later|list|lists|to|onto|from|with|for|library|playlist|calendar|minutes?|hours?)\b/i.test(
          x,
        ),
    )
  )
    return
  return [...new Map(names.map((x) => [folded(x), x])).values()]
}
function select(
  query: Request,
  name: string,
  all: CheckedList,
  binding: Binding | undefined,
  at: number,
): Plan | string {
  const add = query.action === "add",
    raw = query.value!.trim(),
    open = all.rows.filter((r) => !r.done)
  const position = itemPosition(folded(raw))
  let names: string[] | undefined
  if (binding?.view.shown && !add && binding.view.shown !== key(open))
    return "That list changed. I need a fresh list before I can check off an item."
  if (position !== undefined) {
    if (add || /\b(?:task|issue)\b/i.test(raw) || !binding?.view.shown)
      return "I need the item name or a fresh list before I can use that number."
    if (position === "single" && open.length !== 1) return "Which list item did you mean?"
    const row = open[position === "single" ? 0 : position === -1 ? open.length - 1 : position]
    if (!row) return "That number isn’t on the list I showed you."
    names = [row.label]
  } else names = split(raw, add, all)
  if (!names) return "Which items should I change? Give me up to eight names separated by commas."
  const changes: ListChange[] = [],
    already: string[] = []
  for (const label of names) {
    let matches = listMatches(all, label)
    if (!add && !matches.length) matches = listMatches(all, label.replace(/^the /i, ""))
    const candidates = matches.filter((x) => !x.done)
    if (candidates.length > 1)
      return "More than one open item matches “" + label + "”. I left the list alone."
    const item = candidates[0]
    if (!add && !matches.length)
      return "I couldn’t find “" + label + "” on the " + name + " list. I left it alone."
    if (add && !item) changes.push({ list: name, change: "add", label })
    else if (!add && item)
      changes.push({ list: name, change: "done", label: item.label, item: item.id, version: item.version })
    else already.push(item?.label ?? matches[0].label)
  }
  return {
    target: all.target,
    changes,
    already,
    until: Math.min(at + 10 * minute, binding?.view.expires ?? Infinity),
    binding,
  }
}

export class ListActions {
  port?: Lists
  constructor(port?: Lists) {
    this.port = port
  }
  async reconcile(app: Runtime) {
    if (this.port) await lateReceipts(app, new Map([["list", this.port]]))
  }
  async handle(ctx: Context): Promise<Outcome | undefined> {
    const { run, turn, runtime: app, fence, signal } = ctx,
      { store } = app,
      query = request(run.text)
    if (!query) return
    const port = this.port
    const anchor = run.payload?.listReference as Binding | undefined
    const name = query.name ?? anchor?.view.name
    if (!name) {
      if (!query.indirect) return fail("Which list should I check? Give me the list and the item name.")
      return
    }
    if (!authorized(app, turn) || turn.text.trim() !== run.text.trim())
      return fail("Please use a private conversation for that list.")
    if (!port?.bound(name)) return fail("I don’t have a verified place to change that list.")
    const getPlan = () => app.inbox.current(fence)?.payload?.listPlan as Plan | undefined
    let plan = getPlan()
    if (!plan) {
      const binding = !query.name || itemPosition(folded(query.value!)) !== undefined ? anchor : undefined
      const now = store.clock.now()
      if ((binding && !current(ctx, binding)) || now - turn.at >= 10 * minute || turn.at > now + minute)
        return fail(deny)
      const all = await bounded(4000, (s) => port.read(name, s), signal).catch(() => undefined)
      if (!all || (binding && !current(ctx, binding))) return fail(deny)
      const picked = select(query, name, all, binding, turn.at)
      if (typeof picked === "string") return fail(picked)
      const live = app.inbox.current(fence)
      requireThat(live && !signal.aborted, "cancelled")
      plan = picked
      live.payload = { ...live.payload, listPlan: plan }
      app.inbox.save(live)
    }
    const applied: string[] = [],
      evidence: string[] = [],
      add = query.action === "add"
    const summary = () =>
      [
        applied.length ? (add ? "Added " : "Checked off ") + applied.join(", ") + "." : "",
        plan.already.length
          ? (add ? "Already on the list — " : "Already checked off — ") + plan.already.join(", ") + "."
          : "",
      ]
        .filter(Boolean)
        .join(" ")
    const incomplete = (text: string): Outcome => ({
      ...fail([summary(), text].filter(Boolean).join(" ")),
      evidence,
    })
    for (const change of plan.changes) {
      requireThat(change.list === name && (change.change === "add") === add, "conflict")
      const op = listOperation(plan.target, change),
        digest = operationDigest(op)
      const prior = store
        .rows<Effect>("effect", { group: run.id })
        .map((x) => x.data)
        .find((e) => operationDigest(e.scope) === digest)
      let result = prior
      if (prior && (prior.state === "submitted" || prior.state === "ambiguous"))
        result = await app.authority.reconcile(prior, port)
      else if (!prior || prior.state === "reserved") {
        const valid = () =>
          store.clock.now() < plan.until &&
          (!plan.binding || current(ctx, plan.binding)) &&
          key(getPlan()) === key(plan)
        if (!valid())
          return incomplete("The list reference expired. I stopped before changing " + change.label + ".")
        const grant = app.authority.issue(run, op, "explicit", run.current, plan.until)
        const guarded: Committer = {
          commit: (id, item, g, s, eligible) => port.commit(id, item, g, s, () => !!eligible?.() && valid()),
          reconcile: (...args) => port.reconcile(...args),
        }
        result = await app.authority.execute(fence, op, grant, guarded, signal)
      }
      requireThat(result && operationDigest(result.scope) === digest, "conflict")
      if (result.state === "verified" && result.proof) {
        evidence.push(result.proof.ref)
        applied.push(change.label)
        continue
      }
      if (result.state !== "ambiguous" || (run.deadline && run.deadline <= store.clock.now()))
        return incomplete("I couldn’t verify the change to " + change.label + ". I stopped there.")
      const live = app.inbox.current(fence),
        now = store.clock.now()
      requireThat(live && !signal.aborted, "cancelled")
      live.deadline ??= now + 10 * minute
      live.state = "waiting"
      live.lease = undefined
      live.due = Math.min(live.deadline, now + Math.min(minute, 3000 * live.attempt))
      live.progress = "Checking the list"
      live.remaining = "Verify the original list change"
      live.payload = { ...live.payload, listWait: result.id }
      app.inbox.save(live)
      if (!run.payload?.listWait)
        await app.notice(live, "I’m checking whether that list change went through.", "ack")
      return
    }
    return rememberList(ctx, name, { text: summary(), private: true, evidence })
  }
}
