import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { resolve, join } from "node:path"
import { fixture } from "../src/fixture/app.ts"
import { ManualClock, requireThat } from "../src/core/util.ts"
import { showHTML } from "../src/reports/show.ts"
import { sampleRecording, toneNarrator } from "../src/reports/recording.ts"
import { loadPersona } from "../src/providers/context.ts"
import { renderVideo } from "../src/reports/video.ts"
import { renderText, publicBrief } from "../src/reports/output.ts"
import { exportSources } from "../src/fixture/sources.ts"
import { playback, portableEdition, sampleDate, sampleSources } from "../src/fixture/show.ts"
import { subscriptionWriter } from "../src/reports/script.ts"
import { billed, liveNarrator } from "./live-narration.ts"
process.umask(0o077)
const output = resolve(process.env.ATTACHE_DEMO_DIR ?? "runs/demo")
mkdirSync(output, { recursive: true, mode: 0o700 })
const speech = process.argv.includes("--video")
// --live writes the show script on the Codex subscription and voices it with
// the owner's narration chain instead of the fixed sample recording.
const live = speech && process.argv.includes("--live")
const root = mkdtempSync(join(output, "morning-")),
  clock = new ManualClock(Date.parse(sampleDate))
const lab = fixture(root, { clock })
try {
  const { status, report } = await lab.install.morning!.run()
  requireThat(!status.issues.length && !report.quality.length, "partial")
  const brief = publicBrief(report)
  const links = brief.items.map((item) => lab.install.morning!.links.issue(brief, item))
  const file = join(output, "morning.html")
  const { sampleLinks, offlineSamples } = sampleSources(brief)
  const owner = loadPersona().profile.owner
  if (!speech) {
    const sound = !process.argv.includes("--silent")
    writeFileSync(
      file,
      await showHTML(brief, { demo: true, links, sampleLinks, owner, ...(sound ? playback(brief) : {}) }),
    )
    console.log(await portableEdition(brief, owner, output, sound))
  }
  writeFileSync(join(output, "morning.md"), exportSources(brief, renderText(report, "archive"), output))
  writeFileSync(join(output, "brief.json"), JSON.stringify(brief, null, 2) + "\n")
  console.log(
    "Illustrative edition ·",
    brief.date,
    "·",
    brief.items.length,
    "items ·",
    report.wordCount,
    "main words",
  )
  console.log(file)
  if (speech) {
    const voice = live ? liveNarrator(join(output, "narrated"), brief, Date.parse(sampleDate)) : undefined
    try {
      const { path, length } = await renderVideo(brief, {
        links,
        sampleLinks,
        offlineSamples,
        output,
        narrator: voice?.voice ?? sampleRecording() ?? toneNarrator(),
        owner,
        demo: true,
        ...(live ? { writer: subscriptionWriter(), character: loadPersona().soul } : {}),
      })
      console.log(path, "·", Math.ceil(length), "s")
      console.log(join(output, "morning-mobile.html"))
      if (voice) console.log("Paid voice today:", JSON.stringify(billed(voice.store, brief.date)))
    } finally {
      voice?.store.close()
    }
  }
} finally {
  lab.close()
  rmSync(root, { recursive: true, force: true })
}
