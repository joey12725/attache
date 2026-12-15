import { desktopCatalog, selection } from "../src/providers/codex.ts"
import { families } from "../src/providers/catalog.ts"
import { Fault } from "../src/core/util.ts"

const { model, effort } = selection()
const result: Record<string, string> = {}
for (const family of ["default", ...families]) {
  try {
    result[family] = await desktopCatalog.resolve(family, { effort })
  } catch (error) {
    if (!(error instanceof Fault) || error.code !== "missing-capability") throw error
    result[family] = "unavailable"
    process.exitCode = 1
  }
}
console.log(
  JSON.stringify(
    {
      source: "Codex ChatGPT subscription",
      checked: new Date().toISOString(),
      models: result,
      analysis: { family: model, effort },
      inferenceRequests: 0,
    },
    null,
    2,
  ),
)
