import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Http } from "../src/adapters/http.ts"
import { ManualClock, minute } from "../src/core/util.ts"
import { fixture } from "../src/fixture/app.ts"
import { Emotes, renderEmotes } from "../src/surfaces/emotes.ts"

test("emote aliases require an exact live Discord identity and respect audience and availability", async () => {
  const clock = new ManualClock()
  const requests: string[] = []
  let unavailable = false
  const api = new Http("https://fixture.invalid/api/v10", undefined, async (url, opts) => {
    requests.push(url.pathname)
    assert.equal(opts.method, "GET")
    if (unavailable) throw Error("Unavailable")
    if (url.pathname.includes("/applications/"))
      return Response.json({
        items: [
          { id: "11", name: "wave", animated: true },
          { id: "12", name: "smile", available: false },
        ],
      })
    return Response.json([
      { id: "13", name: "hat", animated: false, roles: [] },
      { id: "14", name: "hat", roles: ["staff"] },
      { id: "15", name: "moved" },
    ])
  })
  const cfg = { bot: "55", guild: "99", dm: "1" }
  const emotes = new Emotes(api, clock, cfg, {
    hello: "<a:wave:11>",
    smile: "<:smile:12>",
    hat: "<:hat:13>",
    staff: "<:hat:14>",
    old: "<:old:15>",
  })
  await emotes.refresh()
  await emotes.refresh()
  assert.deepEqual(requests.sort(), ["/api/v10/applications/55/emojis", "/api/v10/guilds/99/emojis"])
  assert.deepEqual(emotes.forVenue("1"), { hello: "<a:wave:11>" })
  assert.deepEqual(emotes.forVenue("9"), { hello: "<a:wave:11>", hat: "<:hat:13>" })
  clock.advance(11 * minute)
  assert.deepEqual(emotes.forVenue("9"), {})
  unavailable = true
  await emotes.refresh()
  assert.deepEqual(emotes.forVenue("9"), {})
  assert.throws(() => new Emotes(api, clock, cfg, { hello: "<@123>" }))
})
test("chat renders supported aliases. Code, literals, links and intentional examples are unchanged", () => {
  const known = { hello: "<a:wave:11>" }
  assert.equal(
    renderEmotes(
      "Hi :hello:! `:hello:` https://test.invalid/:hello: <:hello:12> <:other:13>",
      known,
      "what is <:other:13>?",
    ),
    "Hi <a:wave:11>! `:hello:` https://test.invalid/:hello: :hello: <:other:13>",
  )
  assert.equal(renderEmotes("Hi :hello:!", {}, ""), "Hi :hello:!")
})
test("the provider sees verified shortcodes in private Discord and the observed send contains the approved markup", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "emote-")),
    lab = fixture(root, { persist: false })
  t.after(async () => {
    await lab.app.drain()
    lab.close()
    rmSync(root, { recursive: true, force: true })
  })
  const calls: string[] = []
  lab.install.agent.options.emotes = () => ({ hello: "<a:wave:11>" })
  lab.provider.respond = (req) => {
    calls.push(req.messages[0].content)
    return [{ type: "text", value: "Hi :hello:!" }, { type: "stop" }]
  }
  const result = await lab.app.receive(lab.world.turn("hello there"))
  assert.equal(result.state, "done")
  assert.match(calls[0], /:hello:/)
  assert.doesNotMatch(calls[0], /wave:11/)
  assert.equal(lab.world.transport.messages()[0].text, "Hi <a:wave:11>!")
  const shared = await lab.app.receive(
    lab.world.turn("who is there?", { audience: "shared", venue: "public" }),
  )
  assert.equal(shared.outcome!.text, "Hi :hello:!")
  assert.doesNotMatch(calls[1], /:hello:/)
})
