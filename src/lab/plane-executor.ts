import { assistantName, ownerName } from "../core/names.ts"
import { excerpt, key, requireThat, safeURL } from "../core/util.ts"
import { researchPage, type Research } from "../delivery/pages.ts"
import type { Publication } from "../adapters/herenow.ts"
import type { PageFile } from "../adapters/herenow.ts"
import { finalStates, type Executor, type FinalState, type Task } from "../work/plane-worker.ts"

// Executes one Plane item with Attaché's own agent and live tools (the lab's
// effect gate in front of every call), then has the model judge the result and
// write the assistant's comment from what actually ran. A research or planning item that
// asks for a page gets a password-protected here.now page built from the
// composed result; the publisher reads it back before the link is used.

export type Turn = {
  state: string
  reply: string
  ms: number
  tools: { name: string; state: string; ms: number }[]
  gate: { tool: string; target: string; class: string; verdict: string; state?: string }[]
}
export type Compose = (
  input: unknown,
  schema: Record<string, unknown>,
  signal: AbortSignal,
) => Promise<unknown>
export type Publish = (title: string, files: PageFile[], signal: AbortSignal) => Promise<Publication>

export const composePolicy = (a = assistantName(), o = ownerName()) =>
  `You are ${a}, ${o}'s executive assistant, closing out one Plane work item that your own agent just worked. Judge only from the agent's reply and the tool trace you are given: never claim a result, source, page or change that is not in them. Choose the final state on verified reality: Done when the acceptance criteria are actually met and ${o} can act on the result (a single minor detail no public source exposes, flagged plainly, does not by itself make the work Failed); Needs owner only when the work is blocked on something ${o} must do or decide (name the single next action); Failed when the tools and evidence could not complete it for another reason (name the blocker and what was tried); Cancelled when it was already done, duplicated or obsolete (cite the evidence). Write the comment in ${a}'s voice: bottom line first, then what you did, what you verified and why the state is right. Warm, clear and direct; no scheduler language, ids, file paths or raw logs. Links as [title](https://...). When pageRequested is true the worker publishes your page privately on here.now and links it under your comment after you answer: never call the page missing, and fill it from the verified findings. If the agent left gaps that more tool work could close (an option without a source, a price not checked, a Plane change not read back), put the exact remaining work in followUp and the agent gets another turn; leave followUp empty when nothing more can be done with tools. Fill page only when the item asks for a page or the result has options, prices, images or many links; its summary leads with the bottom line and its sources are only URLs that appear in the agent reply or trace.`

export const wantsPage = (t: Task) =>
  /\bhere\.now\b|\b(?:web ?)?page\b|\bcomparison\b/i.test(t.description + " " + t.title)

export function workPrompt(t: Task) {
  const prior = t.comments
    .slice(-5)
    .map(
      (c) =>
        "- " +
        (c.mine ? assistantName() : ownerName()) +
        " (" +
        c.at.slice(0, 10) +
        "): " +
        excerpt(c.text, 800),
    )
    .join("\n")
  return [
    "Plane item " + t.key + " is assigned to you and you are working it now: " + t.title,
    excerpt(t.description, 5000),
    prior ? "Earlier comments:\n" + prior : "",
    "Do the actual work now with your tools, not a plan. Use a separate web search for each option or sub-question that needs a public fact, so every fact has its own source, and read the Plane, home or media tools when the item needs them. If the item asks you to change Plane items, first list them with plane_tasks (it shows labels and priorities), then call plane_update with every key that needs the same change in one call (a write here really happens in the lab project), then confirm with plane_tasks; reading alone does not finish the job.",
    "Don't build a page or comment on " +
      t.key +
      " yourself: the worker publishes your result as a private page and posts the comment. Answer with the full result: the bottom line first, then the details with every source link you used. Say plainly anything you could not verify.",
  ]
    .filter(Boolean)
    .join("\n\n")
}

const schema = {
  type: "object",
  properties: {
    state: { enum: [...finalStates] },
    followUp: { type: "string", maxLength: 1500 },
    comment: { type: "string", minLength: 20, maxLength: 4000 },
    page: {
      type: "object",
      properties: {
        include: { type: "boolean" },
        title: { type: "string", maxLength: 100 },
        summary: { type: "string", maxLength: 1500 },
        sections: {
          type: "array",
          maxItems: 8,
          items: {
            type: "object",
            properties: {
              heading: { type: "string", maxLength: 120 },
              body: { type: "string", maxLength: 4000 },
            },
          },
        },
        sources: {
          type: "array",
          maxItems: 15,
          items: {
            type: "object",
            properties: {
              title: { type: "string", maxLength: 200 },
              url: { type: "string", maxLength: 1500 },
            },
          },
        },
      },
    },
  },
}
type Composed = {
  state: FinalState
  followUp?: string
  comment: string
  page?: {
    include?: boolean
    title?: string
    summary?: string
    sections?: Research["sections"]
    sources?: Research["sources"]
  }
}

export function labExecutor(o: {
  ask: (text: string, thread: string) => Promise<Turn>
  compose: Compose
  publish?: Publish
  now?: () => number
  onTurn?: (task: Task, turn: Turn, composed: Composed) => void
}): Executor {
  return async (task, signal) => {
    const page = wantsPage(task)
    const thread = "plane:" + task.key + ":" + task.attempt
    const turns: Turn[] = []
    let composed: Composed | undefined
    // One work turn, then at most two follow-up turns (three for a page) on gaps the judge names.
    for (let round = 0; round < (page ? 4 : 3); round++) {
      const prompt =
        round === 0
          ? workPrompt(task)
          : "Keep working Plane item " +
            task.key +
            " (" +
            task.title +
            "). Your earlier result:\n\n" +
            excerpt(turns[0].reply, 6000) +
            "\n\nStill missing: " +
            composed!.followUp +
            "\n\nClose those gaps with your tools now, then give the complete updated result with every source link."
      const turn = await o.ask(prompt, thread)
      signal.throwIfAborted()
      requireThat(turn.reply.trim(), "unavailable", "The agent returned no result")
      turns.push(turn)
      composed = (await o.compose(
        {
          task: "Close out this Plane item from what the agent did.",
          item: { key: task.key, title: task.title, description: excerpt(task.description, 5000) },
          pageRequested: page,
          followUpAllowed: round < (page ? 3 : 2),
          agent: turns.map((t) => ({
            state: t.state,
            reply: excerpt(t.reply, 10000),
            tools: t.tools.map((x) => x.name + ": " + x.state),
            effects: t.gate.map((g) => g.tool + " " + g.class + " " + g.verdict),
          })),
        },
        schema,
        signal,
      )) as Composed
      if (composed.state === "Done" || !composed.followUp?.trim()) break
    }
    composed = composed!
    const turn: Turn = {
      state: turns.at(-1)!.state,
      reply: turns.map((t) => t.reply).join("\n\n"),
      ms: turns.reduce((a, t) => a + t.ms, 0),
      tools: turns.flatMap((t) => t.tools),
      gate: turns.flatMap((t) => t.gate),
    }
    requireThat(finalStates.includes(composed.state) && composed.comment?.trim(), "partial")
    const linked = new Set(
      (turn.reply.match(/https:\/\/[^\s)\]>"']+/g) ?? []).map((u) => u.replace(/[.,;:]+$/, "")),
    )
    const artifacts = []
    if (
      o.publish &&
      composed.page?.include !== false &&
      composed.page?.summary &&
      (page || composed.page.include)
    ) {
      const p = composed.page
      const research: Research = {
        title: (p.title || task.title).slice(0, 100),
        summary: p.summary!,
        sections: (p.sections ?? []).filter((s) => s.heading && s.body),
        // Only links the agent actually used.
        sources: (p.sources ?? []).filter((s) => safeURL(s.url) && linked.has(s.url)),
        at: (o.now ?? Date.now)(),
      }
      const result = await o.publish(research.title, researchPage(research), signal)
      // The publisher only reports published after the password check and a
      // visitor readback of the exact bytes.
      if (result.state === "published")
        artifacts.push({ title: research.title, url: result.url, verified: true })
    }
    o.onTurn?.(task, turn, composed)
    if (page && composed.state === "Done" && !artifacts.length)
      return {
        state: "Failed",
        comment:
          composed.comment + "\n\nThe page this item asked for didn't publish, so I'm not calling it done.",
        artifacts,
        evidence: { ref: key(turn.reply) },
      }
    return {
      state: composed.state,
      comment: composed.comment,
      artifacts,
      evidence: { ms: turn.ms, tools: turn.tools, ref: key(turn.reply) },
    }
  }
}
