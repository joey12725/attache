// The worked example from docs/writing-a-tool.md. Keep the two in sync.
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import { fixture } from "../src/fixture/app.ts"
import { ManualClock, key, requireThat } from "../src/core/util.ts"
import { ownerSurfaces } from "../src/tools/daily.ts"
import type { Registry } from "../src/tools/registry.ts"
import type { Delta, Request } from "../src/providers/openai.ts"

const dayMs = 86_400_000
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
const daysBetween = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / dayMs)

export function registerDays(reg: Registry) {
  reg.register({
    name: "days_between",
    version: 1,
    description: "Count whole calendar days from one ISO date (YYYY-MM-DD) to another.",
    input: z.object({ from: date, to: date }).strict(),
    result: z.object({ days: z.int() }),
    effect: "read",
    idempotency: "pure",
    surfaces: ownerSurfaces,
    permission: "work",
    deadline: 200,
    execute: async ({ from, to }) => {
      const days = daysBetween(from, to)
      requireThat(Number.isFinite(days), "bad-input")
      return { days }
    },
    verify: (out, args) => (out.days === daysBetween(args.from, args.to) ? [key(args, out)] : undefined),
  })
}

test("a registered read tool is offered to the model, executed and verified", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "example-tool-"))
  const lab = fixture(root, { clock: new ManualClock(), persist: false })
  t.after(async () => {
    await lab.app.drain()
    lab.close()
    rmSync(root, { force: true, recursive: true })
  })
  registerDays(lab.install.registry)

  const requests: Request[] = []
  lab.provider.respond = (req): Delta[] => {
    requests.push(req)
    const last = req.messages.at(-1)!
    if (last.role !== "tool")
      return [
        {
          type: "call",
          call: {
            id: "c1",
            type: "function",
            function: {
              name: "days_between",
              arguments: JSON.stringify({ from: "2026-03-01", to: "2026-04-15" }),
            },
          },
        },
        { type: "stop" },
      ]
    // Tool results come back as { state, observation, refs }; observation is the JSON result.
    const { observation } = JSON.parse(last.content)
    return [{ type: "text", value: "It's " + JSON.parse(observation).days + " days." }, { type: "stop" }]
  }

  const run = await lab.app.receive(lab.world.turn("How long from March 1 to April 15 this year?"))
  assert.ok(requests[0].tools.some((s) => s.function.name === "days_between"))
  assert.equal(run.outcome!.text, "It's 45 days.")
})
