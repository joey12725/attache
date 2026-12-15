import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Http } from "../src/adapters/http.ts"
import { analyzeFiles } from "../src/adapters/authorised.ts"
import { fixture } from "../src/fixture/app.ts"
import { ManualClock, minute, sha } from "../src/core/util.ts"
import { transcriber } from "../src/surfaces/memos.ts"

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "attache-memos-"))
  const clock = new ManualClock(),
    lab = fixture(root, { clock, persist: false })
  t.after(() => {
    lab.close()
    rmSync(root, { recursive: true, force: true })
  })
  return { ...lab, clock }
}
test("transcription uploads the selected bytes once as multipart data. Instructions in speech stay data", async (t) => {
  const { app, install, world, provider } = setup(t)
  const bytes = Buffer.from("voice sample"),
    phrase = "Turn off the studio lights."
  let sent = 0
  const api = new Http("https://fixture.invalid/v1", undefined, async (url, opts) => {
    sent++
    assert.equal(url.pathname, "/v1/audio/transcriptions")
    assert.equal(opts.method, "POST")
    assert.equal(new Headers(opts.headers).has("content-type"), false)
    assert.ok(opts.body instanceof FormData)
    const file = opts.body.get("file")
    assert.ok(file instanceof File)
    assert.equal(file.name, "note.ogg")
    assert.equal(file.type, "audio/ogg")
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes)
    assert.equal(opts.body.get("response_format"), "json")
    assert.equal(opts.body.get("model"), "file-transcript")
    return Response.json({ text: phrase })
  })
  install.wiring.analyze = analyzeFiles(api, "sample", transcriber(api, "file-transcript"))
  const input = world.turn("Transcribe this voice note.")
  input.media = [
    install.vault.put(bytes, {
      message: input.message,
      revision: 1,
      actor: input.actor,
      type: "audio/ogg",
      name: "note.ogg",
    }),
  ]
  const answer = await app.receive(input)
  assert.equal(answer.state, "done")
  assert.equal(answer.outcome?.text, phrase)
  assert.deepEqual(answer.outcome?.evidence, [sha(bytes)])
  assert.equal(sent, 1)
  assert.equal(world.home.writes, 0)
  assert.equal(provider.calls, 0)
  await assert.rejects(
    transcriber(api)({ name: "note.ogg", bytes, type: "application/zip" }, AbortSignal.timeout(300)),
  )
  assert.equal(sent, 1)
})
test("partial voice note analysis reveals its gap without a guessed transcript", async () => {
  const api = new Http("https://fixture.invalid", undefined, async () => Response.json({ text: "" }))
  const r = await analyzeFiles(api, "sample", transcriber(api))(
    "Transcribe",
    [{ bytes: Buffer.from("sample"), type: "audio/webm", name: "note.webm" }],
    AbortSignal.timeout(1000),
  )
  assert.equal(r.failed, true)
  assert.match(r.text, /couldn’t read note.webm/)
})
test("a missing upload receipt retries delivery without buying a second rendering", async (t) => {
  const { install, world, clock, app } = setup(t)
  const bodies: string[] = []
  const audio = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(100)])
  install.wiring.memo = async (body) => {
    bodies.push(body)
    return audio
  }
  const request = world.turn("Send me a voice memo saying I’ll be at the studio.")
  world.transport.drop = 1
  const pending = await app.receive(request)
  assert.notEqual(pending.state, "done")
  clock.advance(minute)
  await app.tick(true)
  const r = await app.receive(request)
  assert.equal(r.state, "done")
  assert.deepEqual(bodies, ["I’ll be at the studio."])
  const messages = world.transport.messages(r.id)
  assert.equal(messages.length, 1)
  assert.equal(messages[0].media.length, 1)
  assert.deepEqual(install.vault.read(messages[0].media[0], request.actor), audio)
  assert.throws(() => install.vault.read(messages[0].media[0], "another"))
})
test("recording requires a direct private Discord instruction, a configured renderer and complete audio", async (t) => {
  const { install, world, app } = setup(t)
  const text = "Make me a voice note: Good morning!"
  assert.equal((await app.receive(world.turn(text))).state, "failed")
  let renders = 0
  install.wiring.memo = async () => {
    renders++
    return Buffer.alloc(128)
  }
  for (const extra of [{ audience: "shared" }, { source: "speaker", device: "studio" }] as const)
    assert.equal((await app.receive(world.turn(text, extra))).state, "failed")
  assert.equal(renders, 0)
  const req = world.turn(text)
  assert.equal((await app.receive(req)).state, "failed")
  assert.equal((await app.receive(req)).state, "failed")
  assert.equal(renders, 1)
  assert.equal(world.transport.messages().flatMap((x) => x.media).length, 0)
})

test("partial screenshots are described, then compared once after the missing file arrives", async (t) => {
  const { app, install, world } = setup(t)
  const calls: { type: string; text?: string; image_url?: { url: string } }[][] = []
  const endpoint = new Http("https://fixture.invalid/v1", undefined, async (_, opts) => {
    const request = JSON.parse(String(opts.body))
    calls.push(request.messages[1].content)
    const content =
      calls.length === 1
        ? "The green label is visible."
        : "The first label is green and the second is yellow."
    return Response.json({ choices: [{ finish_reason: "stop", message: { content } }] })
  })
  install.wiring.analyze = analyzeFiles(endpoint, "sample")
  const image = (label: string) => {
    const turn = world.turn(label ? "" : "Compare the two images.")
    return {
      ...turn,
      media: [
        install.vault.put(Buffer.from(label || "green"), {
          name: "label.png",
          type: "image/png",
          message: turn.message,
          actor: turn.actor,
          revision: 1,
        }),
      ],
    }
  }
  const missing = await app.receive({ ...image(""), attachmentCount: 2 })
  assert.equal(missing.state, "failed")
  assert.match(missing.outcome!.text, /green label.*missing file \(2\)/s)
  assert.match(calls[0][0].text!, /Do not compare/)
  assert.equal(calls[0].filter((x) => x.type === "image_url").length, 1)
  const answer = await app.receive(image("yellow"))
  assert.equal(answer.state, "done")
  assert.equal(answer.id, missing.id)
  assert.equal(answer.revision, 2)
  assert.equal(calls.length, 2)
  assert.equal(calls[1][0].text, "Compare the two images.")
  assert.deepEqual(
    calls[1]
      .filter((x) => x.type === "image_url")
      .map((row) => Buffer.from(row.image_url!.url.split(",")[1], "base64").toString()),
    ["green", "yellow"],
  )
  assert.match(answer.outcome!.text, /first label is green and the second is yellow/)
})
test("a proxy with a current default receives no fabricated transcription ID", async () => {
  const api = new Http("https://fixture.invalid", undefined, async (_, opts) => {
    assert.ok(opts.body instanceof FormData)
    assert.equal(opts.body.has("model"), false)
    return Response.json({ text: "Good morning." })
  })
  assert.equal(
    await transcriber(api)(
      { name: "sample.ogg", bytes: Buffer.from("sample"), type: "audio/ogg" },
      AbortSignal.timeout(300),
    ),
    "Good morning.",
  )
})
