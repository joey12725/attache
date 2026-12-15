// Interactive connected lab. Real memory service reads and vault secrets, the
// signed-in Codex subscription, and simulated rooms, delivery and work. Every
// effect the assistant would have attempted is appended to the private lab log.
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { loadLab } from "../src/lab/config.ts"
import { openConnectedLab, privateLog, reason } from "../src/lab/open.ts"
import { iso } from "../src/core/util.ts"

process.umask(0o077)
const lab = await loadLab()
const root = mkdtempSync(join(tmpdir(), "attache-lab-"))
let connected: Awaited<ReturnType<typeof openConnectedLab>> | undefined
try {
  connected = await openConnectedLab({ lab, root })
  const events = await connected.syncCalendar(AbortSignal.timeout(30_000))
  process.stderr.write(
    `Connected lab. Memory service and vault are live and read-only, ${events} calendar entries loaded, Codex answers. Effects are recorded, never sent. Ctrl-D to leave.\n`,
  )
  const input = createInterface({ input: process.stdin, terminal: process.stdin.isTTY })
  process.stdout.write("> ")
  for await (const line of input) {
    const text = line.trim()
    if (text) {
      const turn = await connected.ask(text)
      privateLog(lab.output, "chat.jsonl", { at: iso(Date.now()), prompt: text, ...turn })
      process.stdout.write(turn.reply || "(no reply: " + turn.state + ")")
      process.stdout.write(
        `\n  [${turn.ms} ms, ${turn.routes.map((r) => r.family).join("+") || "direct"}, reads ${turn.tools.map((t) => t.name).join(",") || "none"}, effects ${turn.effects.length}]\n`,
      )
    }
    process.stdout.write("> ")
  }
} catch (err) {
  process.stderr.write("Lab unavailable: " + reason(err) + "\n")
  process.exitCode = 1
} finally {
  await connected?.close()
  rmSync(root, { recursive: true, force: true })
}
