import { createReadStream, lstatSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { z } from "zod"
import { fixture } from "../src/fixture/app.ts"
import { SubscriptionProvider } from "../src/fixture/model.ts"
import { Fences } from "../src/ops/release.ts"
import { ManualClock, key, requireThat, sensitive } from "../src/core/util.ts"

process.umask(0o077)
const raw = z
  .object({
    at: z.int().nonnegative(),
    thread: z.string().min(1).max(100),
    text: z.string().min(1).max(6000),
    shown: z.string().max(12000),
  })
  .strict()
const sample = [
  {
    at: Date.parse("2026-12-11T15:00:00Z"),
    thread: "home",
    text: "How many minutes in 2 hours?",
    shown: "120 minutes.",
  },
  { at: Date.parse("2026-12-11T15:01:00Z"), thread: "travel", text: "17 * 19?", shown: "323" },
  {
    at: Date.parse("2026-12-11T15:02:00Z"),
    thread: "home",
    text: "What's on my grocery list?",
    shown: "Oats and limes.",
  },
]
async function* inputs(path?: string) {
  if (!path) {
    yield* sample
    return
  }
  const stat = lstatSync(path)
  requireThat(stat.isFile() && !(stat.mode & 0o077) && stat.size <= 5_000_000, "auth")
  const reader = createInterface({ input: createReadStream(path), crlfDelay: Infinity })
  for await (const line of reader) if (line.trim()) yield raw.parse(JSON.parse(line))
}
// Read only a curated chronological export. Receipts and prior answers are
// held outside the candidate until its simulated delivery has been inspected.
async function main() {
  const path = process.argv.slice(2).find((v) => !v.startsWith("--"))
  const root = mkdtempSync(join(tmpdir(), "attache-shadow-"))
  const clock = new ManualClock(0),
    lab = fixture(root, { persist: false, clock })
  const fences = new Fences(lab.store)
  let adapter: SubscriptionProvider | undefined
  let delivered = 0,
    held = 0,
    same = 0,
    total = 0
  try {
    if (process.argv.includes("--codex")) {
      adapter = await SubscriptionProvider.open()
      lab.install.agent.options.provider = adapter
    }
    for await (const item of inputs(path)) {
      requireThat(
        total < 2000 &&
          item.at >= clock.now() &&
          !sensitive(JSON.stringify(item)) &&
          !/^\/key\b/i.test(item.text),
        "bad-input",
      )
      clock.advance(item.at - clock.now())
      await lab.install.poll()
      const turn = lab.world.turn(item.text, { thread: key(item.thread) })
      const run = await lab.app.receive(turn)
      const result = lab.world.transport
        .messages(run.id)
        .filter((x) => x.kind === "answer" && x.revision === run.revision)
      total++
      if (!run.proof || !result.length || run.state !== "done") {
        held++
        continue
      }
      const final = result.map((x) => x.text).join("")
      requireThat(fences.compare("conversation", turn.event, item.shown, final), "conflict")
      if (final === item.shown) same++
      delivered++
    }
    requireThat(total > 0)
    const deferred = lab.store
      .rows("run")
      .filter((r) => ["backlog", "waiting", "needs-owner", "running", "delivering"].includes(r.status)).length
    console.log(
      JSON.stringify({
        dataset: path ? "curated" : "example",
        model: adapter ? "codex" : "fixture",
        total,
        delivered,
        held,
        deferred,
        sameText: same,
        remoteEffects: 0,
      }),
    )
  } finally {
    await adapter?.close()
    lab.close()
    rmSync(root, { recursive: true, force: true })
  }
}
main().catch(() => {
  console.error("Shadow replay held. Check the selected input, ordering and local dependencies.")
  process.exitCode = 1
})
