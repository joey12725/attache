// A loopback stand-in for the CLI proxy's GPT-Live calls endpoint: an HTTP
// server that answers POST /v1/realtime/calls with a real WebRTC answer,
// speaks GPT-Live's data-channel events and streams Opus audio.
import { createServer } from "node:http"
import { once } from "node:events"
import type { AddressInfo } from "node:net"
import type { TestContext } from "node:test"
import Opus from "opusscript"
import { MediaStreamTrack, RTCPeerConnection, RtpHeader, RtpPacket } from "werift"

export type Call = {
  session: {
    model?: string
    instructions?: string
    audio?: { output?: { voice?: string } }
    initial_items?: { role: string; content: { text: string }[] }[]
  }
  authorization?: string
  message: string
  // The approved script, recovered from the message's quotation marks.
  script: string
}
// What the voice does for one call: say transcript and send that much audio,
// or stay silent. Several replies make several assistant turns.
export type Reply = { transcript: string; seconds?: number }[] | "silent"
export async function fakeLiveProxy(t: TestContext, respond: (call: Call, n: number) => Reply = readsScript) {
  const calls: Call[] = []
  const peers: RTCPeerConnection[] = []
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/realtime/calls") {
      res.writeHead(404).end()
      return
    }
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const { sdp, session } = JSON.parse(Buffer.concat(chunks).toString("utf8"))
    if (req.headers.authorization !== "Bearer proxy-key") {
      res.writeHead(401).end('{"error":{"code":"invalid_api_key"}}')
      return
    }
    const pc = new RTCPeerConnection({ iceUseDefaultStunServer: false, iceStunGatherTimeout: 0.2 })
    peers.push(pc)
    await pc.setRemoteDescription({ type: "offer", sdp })
    const speaker = new MediaStreamTrack({ kind: "audio" })
    const transceiver = pc.getTransceivers()[0]
    transceiver.setDirection("sendrecv")
    transceiver.sender.replaceTrack(speaker)
    await pc.setLocalDescription(await pc.createAnswer())
    await new Promise<void>((resolve) => {
      if (pc.iceGatheringState === "complete") return resolve()
      pc.iceGatheringStateChange.subscribe((s) => s === "complete" && resolve())
    })
    const call: Call = { session, authorization: req.headers.authorization, message: "", script: "" }
    const n = calls.push(call)
    pc.onDataChannel.subscribe((dc) => {
      const send = (e: object) => dc.send(JSON.stringify(e))
      const start = () => send({ type: "session.started", session: { id: "rtc_test_" + n } })
      if (dc.readyState === "open") start()
      else dc.stateChanged.subscribe((s) => s === "open" && start())
      let timer: NodeJS.Timeout | undefined
      dc.onMessage.subscribe((raw) => {
        const e = JSON.parse(raw.toString())
        if (e.type !== "session.context.append") return
        call.message += e.content[0].text
        clearTimeout(timer)
        // Chunks arrive back to back. Answer once the message is complete.
        timer = setTimeout(() => {
          call.script = /«([\s\S]*)»/.exec(call.message)?.[1] ?? call.message
          const reply = respond(call, n)
          if (reply !== "silent") void speak(send, speaker, transceiver.codecs, reply)
        }, 40)
      })
    })
    res.writeHead(201, { "content-type": "application/sdp" }).end(pc.localDescription!.sdp)
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    await Promise.all(peers.map((p) => p.close().catch(() => {})))
  })
  const realtime = {
    base: "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/v1",
    credential: async () => "proxy-key",
    stun: false,
  }
  return { calls, realtime }
}
export const readsScript = (call: Call): Reply => [{ transcript: call.script }]

// A tone for each turn, as real Opus RTP, sent faster than real time. The
// receiver places packets by timestamp.
async function speak(
  send: (e: object) => void,
  track: MediaStreamTrack,
  codecs: { mimeType: string; payloadType: number }[],
  turns: { transcript: string; seconds?: number }[],
) {
  const payloadType = codecs.find((c) => /opus/i.test(c.mimeType))?.payloadType ?? 111
  const encoder = new Opus(48000, 2, Opus.Application.AUDIO)
  let seq = 1,
    ts = 0,
    phase = 0
  const packet = (loud: boolean) => {
    const pcm = Buffer.alloc(960 * 4)
    for (let i = 0; i < 960; i++, phase++) {
      const v = loud ? Math.round(9000 * Math.sin(phase * 0.06)) : 0
      pcm.writeInt16LE(v, i * 4)
      pcm.writeInt16LE(v, i * 4 + 2)
    }
    const payload = Buffer.from(encoder.encode(pcm, 960))
    track.writeRtp(
      new RtpPacket(
        new RtpHeader({ payloadType, sequenceNumber: seq++, timestamp: (ts += 960), marker: false, ssrc: 7 }),
        payload,
      ),
    )
  }
  for (let i = 0; i < 10; i++) packet(false)
  for (const [k, turn] of turns.entries()) {
    const turnId = "turn_" + k
    send({ type: "turn.created", turn: { id: turnId, role: "assistant", transcript: "" } })
    const frames = Math.round((turn.seconds ?? 0.6) * 50)
    for (let i = 0; i < frames; i++) {
      packet(true)
      if (i % 25 === 0) await new Promise((r) => setTimeout(r, 2))
    }
    for (let i = 0; i < 10; i++) packet(false)
    send({ type: "turn.done", turn: { id: turnId, role: "assistant", transcript: turn.transcript } })
  }
  encoder.delete()
}
