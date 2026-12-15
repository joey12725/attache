import { readFileSync } from "node:fs"
import { z } from "zod"
import { day } from "../core/util.ts"
import { assistantName, namePattern, ownerName } from "../core/names.ts"

// Proactive work selection. The assistant wakes freely and picks rarely. The detectors
// below describe what kind of candidate this is. Their weights, the category
// priors and the selection limits are owner-adjustable defaults kept in
// config/assistant/proactive.json (see docs/proactive.md). Nothing here names an
// individual item, person or rating.

const weight = z.number().min(-10).max(10)
// In-person signals only ever count toward having seen someone.
const inPerson = z.number().min(0).max(10)
export const detectorNames = [
  "explicitAsk",
  "ownIntent",
  "ownerIn",
  "mentioned",
  "moneyHealth",
  "clearCall",
  "identify",
  "overheard",
  "uncommitted",
  "othersOnly",
  "safety",
  "unusedTool",
  "alreadyHandled",
] as const
export type Detector = (typeof detectorNames)[number]
export const deliverableKinds = ["page", "artifact", "runnable"] as const
export const proactiveSchema = z
  .object({
    version: z.literal(1),
    about: z.string().optional(),
    selection: z
      .object({
        floor: z.number(),
        dailyCap: z.int().min(0).max(20),
        topicWindowDays: z.number().min(0).max(90),
        topicRepeatPenalty: z.number().min(0).max(10),
        topicOverlapWords: z.int().min(1).max(6),
        t3: z
          .object({
            lookbackDays: z.number().min(0).max(120),
            overlapWords: z.int().min(1).max(6),
            penalty: z.number().min(0).max(20),
          })
          .strict(),
      })
      .strict(),
    weights: z.record(z.enum(detectorNames), weight),
    categories: z.record(z.string().min(1).max(60), weight),
    deliverable: z
      .object({
        requiredFor: z.array(z.enum(["build", "research", "decision", "plan", "alert"])),
        acceptedKinds: z.array(z.enum(deliverableKinds)).min(1),
      })
      .strict(),
    reachout: z
      .object({
        limit: z.int().min(1).max(50),
        minTwoWayMonths: z.int().min(0).max(24),
        minExchanges: z.int().min(0),
        inPersonHalf: z.number().positive(),
        busyPerWeek: z.number().positive(),
        declineFloor: z.number().min(0).max(1),
        unresolvedFactor: z.number().min(0).max(1),
        inPersonWeights: z
          .object({ speaker: inPerson, mentioned: inPerson, calendar: inPerson, meetups: inPerson })
          .strict(),
        stall: z
          .object({
            minDays: z.number().min(0),
            maxDays: z.number().positive(),
            minTurns: z.int().min(1),
            lookbackDays: z.number().positive(),
          })
          .strict(),
        weights: z.object({ decline: weight, quiet: weight, stall: weight }).strict(),
      })
      .strict(),
  })
  .strict()
export type ProactivePolicy = z.infer<typeof proactiveSchema>
export const policyFile = new URL("../../config/assistant/proactive.json", import.meta.url)
export function loadPolicy(file: string | URL = policyFile): ProactivePolicy {
  return proactiveSchema.parse(JSON.parse(readFileSync(file, "utf8")))
}

export type Candidate = {
  id: string
  title: string
  /** Why the assistant picked it. Never what it later delivered: that does not exist at selection time. */
  body: string
  category?: string
  at?: number
}
const normal = (s: string) =>
  s.normalize("NFKC").toLowerCase().replace(/[’‘]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, " ").trim()
// Candidate records may append what the assistant delivered after the reason ("What <assistant>
// delivered"). That is an outcome, known only after the work, so selection never reads it.
const assistantWord = () => "(?:the assistant|" + namePattern(assistantName()) + ")"
const ownerWord = () => namePattern(ownerName())
export const deliveredMarker = () => new RegExp("what " + assistantWord() + " delivered", "i")
export function beforeDelivery(body: string) {
  const m = deliveredMarker().exec(body)
  return m ? body.slice(0, m.index) : body
}
function parts(c: Candidate) {
  return {
    title: normal(c.title),
    why: normal(beforeDelivery(c.body)).replace(new RegExp("^why " + assistantWord() + " picked it\\s*"), ""),
  }
}
type Patterns = ReturnType<typeof build>
let cached: { key: string; patterns: Patterns } | undefined
// The detector patterns for the current owner and assistant names, exported so a test can check
// that every alternative describes a general kind of candidate rather than one rated item.
export function patterns(): Patterns {
  const key = ownerName() + "\u0000" + assistantName()
  if (cached?.key !== key) cached = { key, patterns: build(ownerWord(), assistantWord()) }
  return cached.patterns
}
function build(name: string, assistant: string) {
  const owner = "(?:" + name + "|he|she|they)"
  const pronoun = "(?:he|she|they)"
  return {
    // The owner asked the assistant for it in so many words.
    explicitAsk: new RegExp(
      String.raw`explicitly (?:requested|asked)|asked ${assistant} (?:to|for)|told ${assistant} to|asked (?:her|him|them|${assistant}) for|requested (?:a|an|the) (?:t3|thread|page|build)`,
    ),
    // The owner's own stated intention, need or worry, as opposed to something overheard.
    ownIntent: new RegExp(
      String.raw`\b${owner} (?:said ${pronoun} (?:wants?|wanted|needs?|needed|plans?|planned|was going|were going|would like|prefers?|rarely|worried)|wants? to|wanted to|plans? to|prefers|is trying|was trying|worried|reconsidered|was unsure|is unsure)|\b${name} said,? "i (?:want|need|should|'ll|will|wanna|gotta|probably need)`,
    ),
    // The owner said they are in on a plan.
    ownerIn: new RegExp(
      String.raw`${name} (?:said|replied|answered)[^.]{0,30}"?i(?:'m| am) (?:so )?down|${name} said ${pronoun} (?:was|were) down|${name} (?:is|was) (?:going|attending|coming|in on)|${name} (?:bought|booked|rsvped)|${name} (?:was|is) open to`,
    ),
    // Someone talked about the owner or volunteered them in a chat.
    mentioned: new RegExp(
      String.raw`(?:suggested|said|thinks?|mentioned|wondered if|pointed out) (?:that )?${name} (?:could|should|would|might|can)|${name} could (?:make|bring|print|host|build)|tagged ${name}|@${name}|asked ${name} (?:to|if|whether)|(?:talked|asked) about ${name}`,
    ),
    moneyHealth:
      /\$\s?\d|\binvoice|\bcharged?\b|\bcharges\b|refund|insurance|deductible|copay|screening|warranty|discrepanc|billing|\bfees?\b|prescription|medical|doctor|dentist/,
    // The deliverable is a decision with a clear recommendation.
    clearCall: /^(?:decide|choose)\b|\bwhether\b|\bskip\b|worth it|\bexplain\b/,
    // Finding something the owner could not pin down themselves.
    identifyTitle: /^identify\b|\bexact\b|\bconnector\b/,
    identifyWhy:
      /not sure (?:which|what|why|whether)|unsure (?:why|which|what|whether)|was unsure|could not (?:find|tell)|couldn't (?:find|tell)/,
    // A question someone asked aloud in passing, answered unprompted.
    overheard: new RegExp(
      String.raw`(?:asked|wondered|raised)[^.]{0,60}(?:while|during|in (?:a |the )?(?:conversation|discussion))|a friend asked|someone (?:asked|explained)|(?:mother|mom|dad|father|friend|partner) (?:said|asked)|discussed it|another speaker|\bcontext:|${name} wondered`,
    ),
    // Logistics for a plan nobody, or at least not the owner, has committed to.
    uncommitted: new RegExp(
      String.raw`no (?:group )?(?:date|time|venue|restaurant|solution|decision)[^.]{0,30}(?:set|agreed|established|confirmed|chosen)|not (?:a )?confirmed|not a (?:group )?booking|one of these days|\bfloated\b|none of (?:those|these)[^.]{0,30}${name}|was not established|not a commitment|a proposed\b|not settled`,
    ),
    // Mentions of the owner by name, for othersOnly.
    ownerNamed: new RegExp(String.raw`(?<![\p{L}\p{N}])${name}(?![\p{L}\p{N}])`, "u"),
    safetyTitle: /\bsafe(?:ty|ly)?\b|unsupervised|hazard/,
    safetyWhy: /\bsafety\b|unsupervised|liabilit/,
    // A generic aid the owner is unlikely to open.
    unusedTool:
      /\b(?:checklist|checker|drill|finder|rubric|run of show|prep sheet|template|instructions|rotation)\b|^make a quick|\breusable\b/,
    // Work already done or covered elsewhere.
    alreadyHandled:
      /already (?:covered|done|did|handled|figured|reduced|capped|bought|booked|ordered|confirmed)|\b[a-z][a-z0-9]{0,9}-\d+ (?:already |previously )?(?:covered|identified|documented|left)|previously identified|do not (?:assume|redo)/,
  }
}
// Each detector reads only the candidate's own title, reason and category.
const detectors: Record<
  Detector,
  (p: ReturnType<typeof parts>, category: string, patterns: Patterns) => boolean
> = {
  explicitAsk: ({ why }, _category, patterns) => patterns.explicitAsk.test(why),
  ownIntent: ({ why }, _category, patterns) => patterns.ownIntent.test(why),
  ownerIn: ({ why }, _category, patterns) => patterns.ownerIn.test(why),
  mentioned: ({ why }, _category, patterns) => patterns.mentioned.test(why),
  moneyHealth: ({ title, why }, _category, patterns) => patterns.moneyHealth.test(title + " " + why),
  clearCall: ({ title }, _category, patterns) => patterns.clearCall.test(title),
  identify: ({ title, why }, _category, patterns) =>
    patterns.identifyTitle.test(title) || patterns.identifyWhy.test(why),
  overheard: ({ title, why }, category, patterns) =>
    (category === "Answered question" || title.startsWith("answer:")) && patterns.overheard.test(why),
  uncommitted: ({ why }, _category, patterns) => patterns.uncommitted.test(why),
  // A group or event plan where the owner does not appear.
  othersOnly: ({ why }, category, patterns) =>
    ["Group plans", "Trip & event prep"].includes(category) && !patterns.ownerNamed.test(why),
  safety: ({ title, why }, _category, patterns) =>
    patterns.safetyTitle.test(title) || patterns.safetyWhy.test(why),
  unusedTool: ({ title }, _category, patterns) => patterns.unusedTool.test(title),
  alreadyHandled: ({ why }, _category, patterns) => patterns.alreadyHandled.test(why),
}
export function detect(c: Candidate) {
  const p = parts(c),
    category = c.category ?? "",
    current = patterns()
  return detectorNames.filter((d) => detectors[d](p, category, current))
}
export type Scored = { candidate: Candidate; score: number; reasons: string[]; topic: string[] }
export function score(c: Candidate, policy: ProactivePolicy): Scored {
  const hits = detect(c)
  // Not-yet-committed is fine once the owner has said they are in. A question
  // they asked about their own money, health or a thing they could not identify
  // is their own stake, not trivia overheard in passing.
  const own = ["ownIntent", "moneyHealth", "identify"].some((d) => hits.includes(d as Detector))
  const effective = hits.filter(
    (d) => !(d === "uncommitted" && hits.includes("ownerIn")) && !(d === "overheard" && own),
  )
  const prior = policy.categories[c.category ?? ""] ?? 0
  const total = effective.reduce((s, d) => s + (policy.weights[d] ?? 0), prior)
  return {
    candidate: c,
    score: Math.round(total * 100) / 100,
    reasons: [...(prior ? ["category " + prior] : []), ...effective],
    topic: topicWords(c.title),
  }
}

// Topic words: content words from the title, with month-day dates folded into
// one token so "Dec 12" and "December 12" match.
const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]
const generic = new Set(
  (
    "the and for with from into about after before over near your his her their this that what when why how " +
    "answer verify draft compare shortlist plan prepare find check reconcile price queue scope assess identify " +
    "decide choose make build prototype explain apply diagnose audit option options plan plans quick new one two " +
    "can does should low cost free best local group"
  ).split(" "),
)
// The owner's and assistant's own names are never a topic.
const nameWords = () =>
  [ownerName(), assistantName()].flatMap((n) => {
    const w = n.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()
    return [w, w + "'s"]
  })
export function topicWords(title: string) {
  const t = normal(title).replace(
    /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.? (\d{1,2})(?:st|nd|rd|th)?\b/g,
    (_, m: string, d: string) => " d" + (months.indexOf(m.slice(0, 3)) + 1) + "x" + d + " ",
  )
  const words = t.match(/[a-z0-9][a-z0-9&-]{2,}/g) ?? []
  const names = new Set(nameWords())
  return [
    ...new Set(
      words
        .filter((w) => !generic.has(w) && !names.has(w.normalize("NFD").replace(/\p{M}/gu, "")))
        .map((w) => w.replace(/s$/, "")),
    ),
  ]
}
export const overlap = (a: string[], b: string[]) => a.filter((w) => b.includes(w)).length
// The same topic: enough shared words, or, for a short title with fewer topic words than the
// threshold, exactly the same topic words.
export const sameTopic = (a: string[], b: string[], threshold: number) =>
  overlap(a, b) >= threshold || (a.length > 0 && a.length === b.length && overlap(a, b) === a.length)

export type T3Thread = { id: string; title: string; at: number; project?: string }
export type Pick = Scored & { adjusted: number; dropped?: string; similar?: string[] }
/**
 * Rank one batch of candidates. Prior picks within the topic window and recent
 * T3 threads on the same topic lower a candidate. Returns every candidate with
 * its disposition so the report can account for what was dropped and why.
 */
export function select(
  candidates: Candidate[],
  policy: ProactivePolicy,
  context: { now: number; earlier?: { topic: string[]; at: number }[]; t3?: T3Thread[] },
): Pick[] {
  const s = policy.selection
  const earlier = (context.earlier ?? []).filter(
    (e) => e.at <= context.now && context.now - e.at <= s.topicWindowDays * day,
  )
  const threads = (context.t3 ?? []).filter(
    (t) => t.at <= context.now && context.now - t.at <= s.t3.lookbackDays * day,
  )
  const ranked: Pick[] = candidates
    .map((c) => {
      const scored = score(c, policy)
      const similar = threads
        .filter((t) => overlap(scored.topic, topicWords(t.title)) >= s.t3.overlapWords)
        .map((t) => t.title)
      const repeats = earlier.filter((e) => sameTopic(scored.topic, e.topic, s.topicOverlapWords)).length
      const adjusted = scored.score - (similar.length ? s.t3.penalty : 0) - repeats * s.topicRepeatPenalty
      return {
        ...scored,
        adjusted: Math.round(adjusted * 100) / 100,
        reasons: [
          ...scored.reasons,
          ...(similar.length ? ["t3 overlap"] : []),
          ...(repeats ? ["topic repeat " + repeats] : []),
        ],
        similar: similar.length ? similar.slice(0, 3) : undefined,
      }
    })
    .sort((a, b) => b.adjusted - a.adjusted || a.candidate.id.localeCompare(b.candidate.id))
  const chosen: Pick[] = []
  for (const p of ranked) {
    if (p.similar) p.dropped = "already in T3"
    else if (p.adjusted < s.floor) p.dropped = "below floor"
    else if (chosen.some((c) => sameTopic(c.topic, p.topic, s.topicOverlapWords))) p.dropped = "same topic"
    else if (chosen.length >= s.dailyCap) p.dropped = "daily cap"
    else chosen.push(p)
  }
  return ranked
}

// The proactive task contract. Build and research work is finished only when
// it ships something the owner can open or run directly: a page or artifact link.
const httpsLink = z
  .string()
  .url()
  .refine((u) => u.startsWith("https://"), "deliverables need an https link")
export const proactiveTask = z
  .object({
    id: z.string().min(1),
    title: z.string().min(1).max(160),
    kind: z.enum(["build", "research", "decision", "plan", "alert"]),
    origin: z.enum(["stated-intention", "explicit-ask", "group-plan", "mention", "decision", "discovery"]),
    why: z.string().min(1).max(1200),
    evidence: z.array(z.string().min(1)).min(1),
    state: z.enum(["suggested", "running", "done", "dropped"]),
    /** The provider family used for the build, resolved live. Never a release number. */
    family: z.string().optional(),
    deliverable: z
      .object({
        kind: z.enum(deliverableKinds),
        url: httpsLink,
        summary: z.string().min(1).max(280),
        checked: z.boolean(),
      })
      .strict()
      .optional(),
  })
  .strict()
export type ProactiveTask = z.infer<typeof proactiveTask>
/** Reasons a proactive task cannot be marked done. Empty when it can. */
export function deliveryProblems(task: ProactiveTask, policy: ProactivePolicy) {
  const problems: string[] = []
  if (task.state !== "done") return problems
  const needs = policy.deliverable.requiredFor.includes(task.kind)
  if (needs && !task.deliverable) problems.push("no usable deliverable link")
  if (task.deliverable && !policy.deliverable.acceptedKinds.includes(task.deliverable.kind))
    problems.push("deliverable kind not accepted")
  if (task.deliverable && !task.deliverable.checked) problems.push("deliverable not opened and checked")
  if (task.kind === "build" && !task.family) problems.push("build family not recorded")
  return problems
}
