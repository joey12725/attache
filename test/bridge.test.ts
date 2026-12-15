import { test } from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import { tmpdir } from "node:os"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import type { AddressInfo } from "node:net"
import { webcrypto } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { WebSocket } from "ws"
import { fixture } from "../src/fixture/app.ts"
import { serve } from "../src/core/server.ts"
import { voiceBridge } from "../src/surfaces/bridge.ts"
import { sha, token } from "../src/core/util.ts"

test("voice over a loopback socket requires identity, hardware playback and drain, and rejects cross-device credentials", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "voice-"))
  const lab = fixture(dir, { persist: false }),
    secret = token()
  const server = serve({
    jobs: lab.install.jobs,
    clients: [],
    credentials: async () => secret,
    readiness: () => ({ mode: "fixture", ok: true, gaps: [] }),
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const url = "ws://127.0.0.1:" + (server.address() as AddressInfo).port + "/v1/voice"
  const device = "remote"
  const stop = voiceBridge(
    server,
    lab.install,
    { [device]: { surface: "glasses", shared: false, consent: false } },
    async () => secret,
    (_, output, transcript) => ({
      ready: async () => {},
      play: async (id, text, s) => {
        const r = await output.write(Buffer.from(text), id, s)
        const end = await output.drain(id, s)
        return {
          id,
          device,
          firstAudio: r.audibleAt,
          firstContent: r.contentAt!,
          done: end,
          digest: sha(text),
        }
      },
      inspect: async () => "unknown" as const,
      close: () => {},
      interrupt: output.cancel,
      audio: (data) => transcript("fragment" + data[0], "how many qts is 1.5l + 1 gallon?"),
    }),
    () => {},
  )
  t.after(() => {
    stop()
    server.close()
    lab.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const open = (key: string) =>
    new WebSocket(url, { headers: { "x-attache-client": device, Authorization: "Bearer " + key } })
  await assert.rejects(once(open(webcrypto.randomUUID()), "open"))
  const socket = open(secret)
  const receive = async () =>
    JSON.parse(String((await once(socket, "message", { signal: AbortSignal.timeout(4000) }))[0]))
  const send = (event: object) => socket.send(JSON.stringify(event))
  assert.equal((await receive()).type, "ready")
  for (const [i, actor] of ["tv", "owner"].entries()) {
    socket.send(Buffer.from([i, 0]))
    const msg = await receive()
    assert.equal(msg.type, "identify")
    assert.ok(!msg.text)
    assert.equal(lab.store.rows("run").length, 0)
    send({
      type: "attribution",
      id: msg.id,
      actor,
      confidence: 1,
      direct: true,
      end: Date.now(),
      detected: Date.now(),
    })
  }
  const audio = await receive()
  assert.equal(audio.type, "audio")
  assert.match(Buffer.from(audio.pcm, "base64").toString(), /5\.59/)
  send({
    type: "played",
    id: audio.id,
    sequence: audio.sequence,
    audibleAt: Date.now(),
    contentAt: Date.now(),
  })
  const drain = await receive()
  assert.equal(drain.type, "drain")
  assert.equal(lab.store.rows("speech").length, 0)
  send({ type: "drained", id: drain.id, sequence: drain.sequence, done: Date.now() })
  for (let i = 0; i < 100 && !lab.store.rows("speech").length; i++) await delay(10)
  assert.equal(lab.store.rows("speech").length, 1)
  assert.equal(lab.store.rows("memory-pending").length, 0)
  assert.equal(lab.store.rows("history").length, 0)
  assert.equal(lab.store.rows("run", { status: "done" }).length, 1)
  const remaining = JSON.stringify(lab.store.db.prepare("SELECT data FROM checkpoint").all())
  assert.doesNotMatch(remaining, /how many qts|US liquid quarts/i)
  send({ type: "hangup" })
  await once(socket, "close")
})
