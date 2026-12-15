import { test } from "node:test"
import assert from "node:assert/strict"
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { loadSettings } from "../src/core/settings.ts"
import { context, emoteGuide, loadPersona } from "../src/providers/context.ts"
import { renderEmotes } from "../src/surfaces/emotes.ts"
import { fixture } from "../src/fixture/app.ts"

const settings = loadSettings(),
  persona = loadPersona()

// The shipped example persona has no chat register; a copy with one shows how chat.md is applied.
function withChat(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "attache-persona-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const name of ["soul.md", "judgment.md", "profile.json"])
    copyFileSync(new URL("../config/assistant/" + name, import.meta.url), join(dir, name))
  writeFileSync(
    join(dir, "chat.md"),
    [
      "In chat, write lowercase by default and keep replies short.",
      "",
      '- "on it"',
      '- "done, the lamp is off"',
      '- "moved it to thursday"',
    ].join("\n"),
  )
  return loadPersona(pathToFileURL(dir + "/"))
}

test("the example persona carries identity, register and its verified emote set", () => {
  assert.match(persona.soul, /^You're Attaché/)
  assert.match(persona.soul, /Empathy/)
  assert.match(persona.soul, /Stop when the job is done/)
  assert.equal(persona.chat, undefined)
  const names = Object.keys(persona.profile.emotes)
  assert.ok(names.length >= 3)
  assert.ok(names.every((n) => persona.profile.emoteGuide?.meanings[n]))
  // Static persona text never hard-codes an alias: only verified emotes are offered.
  assert.doesNotMatch(persona.soul, /:attache_\w+:/)
})

test("the text register reaches chat prefixes only, and voice keeps room for its tools", (t) => {
  const chatty = withChat(t)
  assert.ok(chatty.chat && /lowercase by default/.test(chatty.chat))
  const chat = context(settings, chatty, "chat", { now: 0, tools: [] })
  assert.ok(chat.prefix.includes(chatty.chat!))
  assert.ok(chat.prefix.includes(chatty.soul))
  for (const kind of ["voice", "voiceWorker"] as const) {
    const voice = context(settings, chatty, kind, { now: 0, tools: [] })
    assert.ok(voice.prefix.includes(chatty.soul))
    assert.doesNotMatch(voice.prefix, /lowercase by default/)
    assert.ok(voice.bytes <= settings.prefixBytes.voice - 2500, "at least 2.5 KB left for voice tools")
  }
  const scheduled = context(settings, chatty, "scheduled", { now: 0, tools: [] })
  assert.doesNotMatch(scheduled.prefix, /lowercase by default/)
  assert.notEqual(
    chat.version,
    context(settings, { ...chatty, chat: "x" }, "chat", { now: 0, tools: [] }).version,
  )
})

test("the emote guide lists only available aliases, with meanings and fitting examples", () => {
  const p = persona.profile
  assert.equal(emoteGuide(p, {}), undefined)
  const some = { attache_salute: p.emotes.attache_salute, attache_smug: p.emotes.attache_smug }
  const guide = emoteGuide(p, some)!
  assert.match(guide, /:attache_salute: on it/)
  assert.match(guide, /:attache_smug: called it/)
  assert.doesNotMatch(guide, /attache_facepalm|attache_sip/)
  assert.match(guide, /alarm's set for nine :attache_salute:/)
  // The model types the alias and the runtime writes the exact verified markup.
  assert.equal(renderEmotes("done :attache_salute:", some, "turn it off"), "done " + p.emotes.attache_salute)
  const full = emoteGuide(p, p.emotes)!
  assert.equal(
    (full.match(/:attache_\w+:/g) ?? []).filter((x, i, a) => a.indexOf(x) === i).length,
    Object.keys(p.emotes).length,
  )
})

test("the owner's private chat prompt carries the emote guide and the sent reply has real markup", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "persona-")),
    lab = fixture(root, { persist: false })
  t.after(async () => {
    await lab.app.drain()
    lab.close()
    rmSync(root, { recursive: true, force: true })
  })
  const prompts: string[] = []
  lab.install.agent.options.emotes = () => persona.profile.emotes
  lab.provider.respond = (req) => {
    prompts.push(req.messages[0].content)
    return [{ type: "text", value: "lights are off :attache_salute:" }, { type: "stop" }]
  }
  const result = await lab.app.receive(lab.world.turn("turn off the lights in the office please"))
  assert.equal(result.state, "done")
  assert.ok(prompts[0].includes(persona.profile.emoteGuide!.rule!))
  assert.match(prompts[0], /:attache_facepalm: my mistake, fixed/)
  // Only aliases reach the model, never the raw emote ids.
  assert.doesNotMatch(prompts[0], /10000000000000000\d/)
  assert.equal(
    lab.world.transport.messages().at(-1)!.text,
    "lights are off " + persona.profile.emotes.attache_salute,
  )
})
