import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  subscriptionJson,
  selection,
  structured,
  readCodexReply,
  codexArguments,
} from "../src/providers/codex.ts"
import { subscriptionProfile } from "../src/providers/subscription.ts"
import { settings } from "../src/core/settings.ts"
import { parseSite } from "../src/ops/site.ts"
import { exampleSite } from "../src/fixture/site.ts"

const shape = {
  type: "object",
  properties: {
    picks: {
      oneOf: [
        { type: "array", items: { enum: ["A", "B"] }, maxItems: 0 },
        { type: "array", items: { enum: ["A", "B"] }, minItems: 2, maxItems: 2 },
      ],
    },
  },
}
const events = [
  { type: "thread.started" },
  { type: "turn.started" },
  { type: "item.completed", item: { type: "agent_message", text: '{"picks":["A","B"]}' } },
  { type: "turn.completed", usage: { input_tokens: 113, output_tokens: 14, cached_input_tokens: 100 } },
]
const lines = (items: unknown[]) => items.map((e) => JSON.stringify(e)).join("\n") + "\n"
test("Codex runs once per visible window with a closed schema and rejects all other event streams", () => {
  const schema = structured(shape)
  const raw = lines(events)
  assert.deepEqual(readCodexReply(raw, schema), {
    data: { picks: ["A", "B"] },
    tokens: { input: 113, output: 14, cached: 100 },
  })
  const latest = "gpt-89.10-sol"
  const attributed = (label: string) =>
    lines([{ ...events[0], model: latest }, events[1], events[2], { ...events[3], model: label }])
  assert.equal(readCodexReply(raw, schema, latest).tokens.upstream, undefined)
  assert.equal(readCodexReply(attributed(latest), schema, latest).tokens.upstream, latest)
  assert.throws(() => readCodexReply(attributed("gpt-89.9-sol"), schema, latest), /different Codex/)
  for (const item of [
    "command_execution",
    "web_search",
    "mcp_tool_call",
    "file_change",
    "collab_tool_call",
    "unknown",
  ]) {
    assert.throws(() =>
      readCodexReply(
        lines([...events.slice(0, 2), { type: "item.started", item: { type: item } }, ...events.slice(2)]),
        schema,
      ),
    )
  }
  for (const altered of [
    lines(events.slice(0, -1)),
    lines(events.toReversed()),
    raw + raw,
    raw.replace(JSON.stringify('{"picks":["A","B"]}'), JSON.stringify('{"picks":["A"]}')),
    raw.replace("B", "C"),
    lines([events[0], events[1], events[2], events[2], events[3]]),
    "bad",
  ]) {
    assert.throws(() => readCodexReply(altered, schema))
  }
  assert.throws(
    () => readCodexReply(lines([{ type: "turn.failed", error: { message: "Usage limit reached" } }]), schema),
    /quota/,
  )
})
test("desktop preferences are versionless and the connected template has one language provider", () => {
  assert.throws(() => selection({ ATTACHE_CODEX_MODEL: "unapproved" }))
  assert.throws(() => selection({ ATTACHE_CODEX_EFFORT: "invalid" }))
  assert.throws(() => selection({ ATTACHE_CODEX_MODEL: "gpt-5.6-sol" }))
  assert.deepEqual(selection({ ATTACHE_CODEX_MODEL: "sol", ATTACHE_CODEX_EFFORT: "medium" }), {
    model: "sol",
    effort: "medium",
  })
  const args = codexArguments({ model: "gpt-70.2-sol", effort: "medium" })
  for (const flag of [
    "--ignore-user-config",
    "--ephemeral",
    "read-only",
    "--output-schema",
    "gpt-70.2-sol",
    'forced_login_method="chatgpt"',
    'model_reasoning_effort="medium"',
  ])
    assert.ok(args.includes(flag))
  const site = parseSite(exampleSite())
  for (const override of [{ sol: "gpt-5.6-sol" }, { astra: "gpt-97-astra" }, { fallback: "alternate" }]) {
    assert.throws(
      () => settings({ ...site.settings, mode: "fixture", models: { ...site.settings.models, ...override } }),
      /Codex subscription/,
    )
  }
  assert.equal(site.provider.mode, "codex-proxy")
  assert.equal(site.settings.bindings.classifier, undefined)
  assert.equal(site.secrets.files.fallback, undefined)
  assert.throws(() => parseSite({ ...site, provider: { ...site.provider, classifier: "alternate" } }), /auth/)
  site.settings.models.sol = "other"
  assert.throws(() => parseSite(site), /Codex subscription/)
})
test("CLI adapter requires ChatGPT login, isolates stdin and ignores credentials and user config", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "codex-contract-"))
  const original = { ...process.env }
  t.after(() => {
    for (const name of [
      "PATH",
      "CODEX_API_KEY",
      "OPENAI_API_KEY",
      "ATTACHE_CODEX_MODEL",
      "ATTACHE_CODEX_EFFORT",
    ]) {
      if (original[name] === undefined) delete process.env[name]
      else process.env[name] = original[name]
    }
    rmSync(dir, { recursive: true, force: true })
  })
  delete process.env.ATTACHE_CODEX_MODEL
  delete process.env.ATTACHE_CODEX_EFFORT
  const write = (status: string) =>
    writeFileSync(
      join(dir, "codex"),
      "#!" +
        process.execPath +
        "\n" +
        `
 const fs=require('node:fs')
 const args=process.argv.slice(2)
 if(process.env.OPENAI_API_KEY || process.env.CODEX_API_KEY || process.env.SSH_AUTH_SOCK || fs.existsSync("bench") || args.join(' ').includes('orchard')) process.exit(2)
 if(args[0]==="login"){
  console.error(${JSON.stringify(status)})
 }else if(args[0]==="app-server"){
  const readline=require("node:readline")
  readline.createInterface({input:process.stdin}).on("line",line=>{
    const {id,method,params}=JSON.parse(line)
    if(method==="initialize")console.log(JSON.stringify({id,result:{}}))
    else if(method==="model/list"&&params.modelProvider==="openai"&&params.includeHidden===false){
      const row={model:"gpt-83.9-astra",isDefault:false,supportedReasoningEfforts:[{reasoningEffort:"low"}]}
      const result=params.cursor==="page-two"?{data:[{...row,model:"gpt-83.10-astra",isDefault:true}]}:{data:[row],nextCursor:"page-two"}
      console.log(JSON.stringify({id,result}))
    }else if(method!=="initialized")process.exit(2)
  })
 }else{
  if(args[args.indexOf("--model")+1]!=="gpt-83.10-astra")process.exit(3)
  const text=fs.readFileSync(0,'utf8')
  const schema=JSON.parse(fs.readFileSync("response.json","utf8"))
  if(!text.includes("orchard")||Object.hasOwn(schema.properties.picks,"oneOf")||schema.additionalProperties!==false||fs.readdirSync(".").length!==1)process.exit(2)
  process.stdout.write(${JSON.stringify(lines(events))})
 }
 `,
      { mode: 0o700 },
    )
  process.env.PATH = dir + ":" + original.PATH
  process.env.CODEX_API_KEY = "unused"
  process.env.OPENAI_API_KEY = "unused"
  write("Logged in using an API key")
  const run = () => subscriptionJson("Choose", { subject: "orchard" }, shape, selection({}))
  await assert.rejects(run(), /Sign in with ChatGPT/)
  write("Logged in using ChatGPT")
  const result = await run()
  assert.deepEqual(result.data, { picks: ["A", "B"] })
  assert.equal(result.model, "gpt-83.10-astra")
  assert.equal((await subscriptionProfile()).digest.length, 64)
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(
    subscriptionJson("Choose", { subject: "orchard" }, shape, selection({}), ac.signal),
    /cancelled/,
  )
  await assert.rejects(
    subscriptionJson("Choose", { subject: "orchard", authorization: "synthetic" }, shape, selection({})),
    /auth/,
  )
})
