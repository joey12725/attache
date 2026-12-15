import { test } from "node:test"
import assert from "node:assert/strict"
import { day } from "../src/core/util.ts"
import {
  deliveryProblems,
  detect,
  loadPolicy,
  proactiveSchema,
  proactiveTask,
  score,
  sameTopic,
  select,
  topicWords,
  type Candidate,
} from "../src/work/proactive.ts"
import { drift, pickReachouts, turns, type DriftPerson } from "../src/reports/drift.ts"
import { bridgeHistory, memoryHistory } from "../src/adapters/t3-recent.ts"

const policy = loadPolicy()
const now = Date.parse("2026-12-14T18:00:00Z")
const c = (id: string, title: string, body: string, category = "Project unblocker"): Candidate => ({
  id,
  title,
  body,
  category,
})

test("the checked-in policy is valid and rejects unknown detectors", () => {
  assert.equal(policy.version, 1)
  assert(policy.weights.overheard! < 0 && policy.weights.explicitAsk! > 0)
  const bad = structuredClone(policy) as Record<string, unknown>
  ;(bad.weights as Record<string, number>).vibes = 1
  assert.throws(() => proactiveSchema.parse(bad))
})

test("the owner's own asks, plans they are in and mentions outrank overheard trivia and uncommitted logistics", () => {
  const ask = c(
    "a",
    "Queue the kiosk dimmer build",
    "WHY THE ASSISTANT PICKED IT Owner explicitly requested a T3 thread for the kiosk dimmer.",
    "Stated intention",
  )
  const mention = c(
    "b",
    "Source the bracket the group wants",
    "WHY THE ASSISTANT PICKED IT In the climbing chat Priya said Owner could print the bracket.",
  )
  const plan = c(
    "c",
    "Book the March 3 ramen night",
    'WHY THE ASSISTANT PICKED IT Lee invited the group and Owner said "I am so down". No restaurant was chosen.',
    "Group plans",
  )
  const trivia = c(
    "d",
    "Answer: Why do owls turn their heads?",
    "WHY THE ASSISTANT PICKED IT Owner asked this while watching a video during a conversation.",
    "Answered question",
  )
  const others = c(
    "e",
    "Draft a hike plan near the lake",
    "WHY THE ASSISTANT PICKED IT Dana proposed a hike. No date was agreed.",
    "Group plans",
  )
  assert.deepEqual(detect(mention), ["mentioned"])
  assert(detect(trivia).includes("overheard"))
  assert(detect(others).includes("othersOnly") && detect(others).includes("uncommitted"))
  // Saying they are in overrides the not-yet-chosen detail.
  assert(!score(plan, policy).reasons.includes("uncommitted"))
  const s = (x: Candidate) => score(x, policy).score
  for (const good of [ask, mention, plan]) for (const bad of [trivia, others]) assert(s(good) > s(bad))
})

test("a question about the owner's own money or health is not trivia", () => {
  const own = c(
    "m",
    "Answer: Explain the gym membership charge",
    "WHY THE ASSISTANT PICKED IT Owner said their $40 plan was charged $52 and was unsure why. Owner asked during a conversation.",
    "Answered question",
  )
  assert(!score(own, policy).reasons.includes("overheard"))
  assert(score(own, policy).score > 0)
})

test("selection drops T3 overlap, repeats topics at most once and honours the cap and floor", () => {
  const items = [
    c("1", "Plan the June 4 party sound setup", "Owner explicitly requested this.", "Stated intention"),
    c("2", "Draft parking for the Jun 4 party", "Owner explicitly requested this.", "Stated intention"),
    c("3", "Compare espresso grinders", "Owner said they want a grinder.", "Stated intention"),
    c("4", "Find a dentist with Saturday hours", "Owner said they need a dentist.", "Stated intention"),
    c("5", "Price kayak rentals", "Owner wants to kayak.", "Stated intention"),
    c("6", "Answer: what is a kumquat", "Someone asked during a conversation.", "Answered question"),
  ]
  assert.deepEqual(topicWords("Draft parking for the Jun 4 party").slice(0, 2), ["parking", "d6x4"])
  const picks = select(items, policy, {
    now,
    t3: [{ id: "t", title: "Espresso grinder comparison page", at: now - 2 * day }],
  })
  const by = Object.fromEntries(picks.map((p) => [p.candidate.id, p.dropped ?? "picked"]))
  assert.equal(by["3"], "already in T3")
  assert.equal(by["6"], "below floor")
  assert.equal(
    [by["1"], by["2"]].filter((x) => x === "same topic").length,
    1,
    "two tasks on one party collapse to one",
  )
  assert.equal(picks.filter((p) => !p.dropped).length, policy.selection.dailyCap)
  // A T3 thread outside the lookback no longer blocks the candidate.
  const later = select(items, policy, {
    now,
    t3: [{ id: "t", title: "Espresso grinder comparison page", at: now - 60 * day }],
  })
  assert.notEqual(later.find((p) => p.candidate.id === "3")!.dropped, "already in T3")
  // An earlier pick on the same topic lowers today's candidate.
  const repeat = select([items[0]], policy, {
    now,
    earlier: [{ topic: topicWords(items[1].title), at: now - day }],
  })
  assert(repeat[0].adjusted < score(items[0], policy).score)
})

test("proactive build and research work is done only with a checked usable link", () => {
  const base = {
    id: "p1",
    title: "Kiosk dimmer",
    kind: "build" as const,
    origin: "explicit-ask" as const,
    why: "The owner asked for it.",
    evidence: ["m:1"],
    state: "done" as const,
    family: "sol",
  }
  assert.deepEqual(deliveryProblems(proactiveTask.parse(base), policy), ["no usable deliverable link"])
  const unchecked = proactiveTask.parse({
    ...base,
    deliverable: { kind: "page", url: "https://example.here.now/", summary: "Live page", checked: false },
  })
  assert.deepEqual(deliveryProblems(unchecked, policy), ["deliverable not opened and checked"])
  assert.deepEqual(
    deliveryProblems({ ...unchecked, deliverable: { ...unchecked.deliverable!, checked: true } }, policy),
    [],
  )
  assert.throws(() =>
    proactiveTask.parse({
      ...base,
      deliverable: { kind: "page", url: "http://plain.example/", summary: "x", checked: true },
    }),
  )
  assert.deepEqual(
    deliveryProblems(proactiveTask.parse({ ...base, family: undefined, kind: "alert" }), policy),
    [],
  )
})

function person(id: string, over: Partial<DriftPerson["direct"]> = {}, inPerson = 0): DriftPerson {
  return {
    id,
    label: id,
    direct: {
      channels: ["chat.sms"],
      mine: 300,
      theirs: 300,
      months: 18,
      first: now - 700 * day,
      lastMine: now - 50 * day,
      lastTheirs: now - 52 * day,
      recent: { mine: 2, theirs: 2 },
      prior: { mine: 60, theirs: 60 },
      ...over,
    },
    inPerson: { recordedDays: inPerson, calendar: 0, meetups: 0 },
  }
}
test("drift prefers people the owner rarely sees whose contact is fading", () => {
  const far = person("far")
  const housemate = person("housemate", {}, 40)
  const constant = person("constant", {
    lastMine: now - day,
    lastTheirs: now - day,
    recent: { mine: 200, theirs: 200 },
  })
  const s = (p: DriftPerson) => drift(p, now, policy.reachout)?.score ?? 0
  assert(s(far) > 0.2)
  assert(s(far) > 3 * s(housemate), "seen in person most weeks")
  assert(s(constant) < s(far) / 3, "talks constantly")
  assert.equal(drift({ ...far, owner: true }, now, policy.reachout), undefined)
  assert.equal(drift({ ...far, flags: { space: true } }, now, policy.reachout), undefined)
  assert.equal(pickReachouts([housemate, far, constant], now, policy)[0].id, "far")
})

test("a warm conversation the owner left unanswered for days is a stalled suggestion", () => {
  const tail = Array.from({ length: 15 }, (_, i) => ({
    fromOwner: i % 2 === 1,
    at: now - 9 * day + i * 3600_000,
  }))
  const s = drift(
    person("new", {
      mine: 30,
      theirs: 31,
      months: 1,
      lastMine: now - 9 * day + 14 * 3600_000,
      lastTheirs: now - 9 * day + 15 * 3600_000,
      recent: { mine: 30, theirs: 31 },
      prior: { mine: 0, theirs: 0 },
      tail,
    }),
    now,
    policy.reachout,
  )
  assert.equal(turns(tail, 10), 14)
  assert.equal(s?.kind, "stalled")
  assert(s!.evidence[0].startsWith("they wrote last 8 days ago"))
  // The owner replied: nothing is waiting on them.
  assert.equal(
    drift(
      person("replied", {
        months: 1,
        mine: 30,
        theirs: 31,
        lastMine: now - day,
        lastTheirs: now - 2 * day,
        tail,
      }),
      now,
      policy.reachout,
    )?.kind ?? "none",
    "none",
  )
})

test("T3 history readers parse the bridge snapshot and page MemoryStore", async () => {
  const signal = AbortSignal.timeout(5000)
  const port = {
    async call(name: string, args: Record<string, unknown>) {
      assert.equal(name, "t3_call")
      assert.equal(args.machine, "desk")
      return {
        snapshot: {
          threads: [
            { id: "a", title: "Grinder page", createdAt: new Date(now - day).toISOString() },
            { id: "b", title: "Old", createdAt: new Date(now - 90 * day).toISOString() },
            { id: "c", title: "Gone", createdAt: new Date(now - day).toISOString(), deletedAt: "x" },
            {
              id: "d",
              title: "Long-running",
              createdAt: new Date(now - 90 * day).toISOString(),
              updatedAt: new Date(now - day).toISOString(),
            },
          ],
        },
      }
    },
  }
  const got = await bridgeHistory(port, "desk").recent(now - 30 * day, now, signal)
  assert.deepEqual(
    got.map((t) => t.id),
    ["a", "d"],
  )
  const statements: string[] = []
  const pages = [
    Array.from({ length: 100 }, (_, i) => ({
      id: i + 1,
      external_id: "t" + i,
      happened_at: new Date(now - day).toISOString(),
      title: "Thread " + i,
    })),
    [{ id: 101, external_id: "t100", happened_at: new Date(now - day).toISOString(), title: "Last" }],
  ]
  const tl = await memoryHistory({
    async sql(s) {
      statements.push(s)
      return pages[statements.length - 1] ?? []
    },
  }).recent(now - 30 * day, now, signal)
  assert.equal(tl.length, 101)
  assert.match(statements[1], /id > 100 /)
  assert(statements.every((s) => s.includes("channel='t3code.threads'") && !s.includes("content")))
})

test("what the assistant delivered never reaches selection", () => {
  const why = "Why the assistant picked it Owner explicitly requested a page."
  const plain = c("a", "Queue the dimmer", why)
  const delivered = c(
    "a",
    "Queue the dimmer",
    why + " WHAT THE ASSISTANT DELIVERED already done, see https://x.here.now",
  )
  assert.deepEqual(detect(delivered), detect(plain))
  assert.equal(score(delivered, policy).score, score(plain, policy).score)
})

test("short titles still dedupe by topic, dates fold by month name and future picks do not count", () => {
  assert.deepEqual(topicWords("Explain the AT&T bill"), topicWords("AT&T bill"))
  assert(sameTopic(["bill"], ["bill"], 2))
  assert(!sameTopic(["bill"], ["electric", "bill"], 2))
  assert(!sameTopic([], [], 2))
  const one = { ...policy, selection: { ...policy.selection, floor: -100 } }
  const picks = select([c("a", "The bill", "x"), c("b", "Bill", "x")], one, { now })
  assert.equal(picks.filter((p) => p.dropped === "same topic").length, 1)
  // Month names fold only as months, and ordinals fold too.
  assert.notDeepEqual(topicWords("Market 10"), topicWords("March 10"))
  assert.deepEqual(topicWords("December 12th party"), topicWords("Dec 12 party"))
  assert.deepEqual(topicWords("Decide 2"), [])
  // An earlier pick dated after now (clock skew or replay) is not a repeat.
  const topic = topicWords("Queue the dimmer build")
  const future = select([c("a", "Queue the dimmer build", "x")], one, {
    now,
    earlier: [{ topic, at: now + day }],
  })
  assert(!future[0].reasons.some((r) => r.startsWith("topic repeat")))
  const past = select([c("a", "Queue the dimmer build", "x")], one, {
    now,
    earlier: [{ topic, at: now - day }],
  })
  assert(past[0].reasons.some((r) => r.startsWith("topic repeat")))
})

test("in-person weights cannot be negative, so having seen someone stays a fraction", () => {
  const bad = structuredClone(policy)
  bad.reachout.inPersonWeights.speaker = -1
  assert.throws(() => proactiveSchema.parse(bad))
})
