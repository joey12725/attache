import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { readBindings, requiredEvidence, routes } from "../src/ops/bindings.ts"
import { loadSettings } from "../src/core/settings.ts"
import { loadPersona } from "../src/providers/context.ts"
import { Manuals } from "../src/tools/knowledge.ts"

process.umask(0o077)
const path = resolve(process.env.ATTACHE_CAPTURE ?? ".state/bindings.json")
const result: Record<string, unknown> = {
  network: "off",
  defaults: loadSettings().mode,
  persona: !!loadPersona().soul,
  manuals: Object.keys(new Manuals().entries).length,
  release: "held",
  requiredEvidence,
  routes,
}
if (existsSync(path)) {
  try {
    const bindings = readBindings(path)
    result.capture = {
      principals: 1,
      freeChannels: bindings.discord.free.length,
      planeStates: bindings.stateCount,
      assistant: "identified",
      discordBot: bindings.discord.bot ? "application and text channels verified in one guild" : "unverified",
      botTextPermissionsCheckedAt: bindings.checkedAt ?? "unverified",
      ownerDM: "requires private readback",
      externalLookup: "missing item returns 404",
    }
  } catch {
    result.capture = "Invalid or over-permissive local capture"
    process.exitCode = 1
  }
} else result.capture = "Absent. Local fixtures need no credentials."
console.log(JSON.stringify(result, null, 2))
