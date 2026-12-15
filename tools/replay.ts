import { readTimeline } from "./replay/timeline.ts"
import { dailyWeek } from "./replay/daily.ts"
import { dailyChecks } from "./replay/daily-checks.ts"
import { exampleWeek } from "./replay/week.ts"
import { readChecks, exampleChecks } from "./replay/checks.ts"
import { compareWeeks } from "./replay/run.ts"
import { requireThat } from "../src/core/util.ts"

process.umask(0o077)
try {
  const args = process.argv.slice(2),
    files = args.filter((s) => !s.startsWith("--"))
  requireThat(
    files.length <= 2 &&
      (!files.length || !args.includes("--daily")) &&
      args.every((a) => !a.startsWith("--") || a === "--codex" || a === "--daily"),
    "bad-input",
  )
  const rows = files.length ? readTimeline(files[0]) : args.includes("--daily") ? dailyWeek() : exampleWeek()
  const checks = files[1]
    ? readChecks(files[1])
    : files.length
      ? []
      : args.includes("--daily")
        ? dailyChecks()
        : exampleChecks()
  const result = await compareWeeks(rows, args.includes("--codex"), checks)
  console.log(JSON.stringify(result, null, 2))
  if (!result.clear) process.exitCode = 2
} catch {
  console.error(
    "Replay held. Check the private input, timeline order, source references and Codex sign-in if requested.",
  )
  process.exitCode = 1
}
