// Narration through the CLI proxy's GPT-Live calls endpoint.
//
// GPT-Live voices such as glimmer exist only on the WebRTC call path
// (POST {base}/realtime/calls). The proxy's plain realtime WebSocket goes to a
// different model whose voice list does not include them. GPT-Live is a
// conversational model, not a text-to-speech engine: each segment opens a
// call whose session instructions carry the narrator role and that segment's
// delivery notes, appends the script, records the assistant's audio and keeps
// it only when the model's own transcript matches the approved words.
import { MediaStreamTrack, RTCPeerConnection, RtpHeader, RtpPacket } from "werift"
import Opus from "opusscript"
import { Fault, requireThat, safeURL, sensitive } from "../core/util.ts"
import { spokenMatches } from "../surfaces/spoken.ts"

export type LiveCallOptions = {
  base: string
  voice: string
  model?: string
  credential: (signal: AbortSignal) => Promise<string>
  fetcher?: typeof fetch
  // Server-reflexive discovery through werift's default public STUN
  // server. Off by default: host candidates alone are usually enough when the
  // proxy is reachable directly or through a port forward.
  stun?: boolean
  // How the script is presented in the conversation.
  message?: (text: string) => string
}
// With a bare framing the voice tends to drop a closing aside now and then;
// quoting the script and naming the last sentence keeps every sentence.
export const scriptMessage = (text: string) =>
  "[USER] Here is the script. Read every sentence of it aloud, including the last one:\n«" + text + "»"
// sounds: non-verbal sounds the transcript reports the voice made.
export type LiveTake = { pcm: Buffer; transcript: string; turns: string[]; sounds: string[] }
// The live transcript marks a laugh or sigh it heard as "[chuckle]" or
// "(laughs)". Those are sounds, not words. Anything else in brackets stays
// and fails the comparison.
const nonverbal =
  /^(?:soft |small |short |light |quiet |brief )?(?:laugh|laughs|laughter|laughing|chuckle|chuckles|chuckling|giggle|giggles|sigh|sighs|sighing|exhale|exhales|inhale|inhales|breath|breathes|clears throat|throat clear|hum|hums|scoff|scoffs|snort|snorts|gasp|gasps)$/i
export function heardWords(transcript: string) {
  const sounds: string[] = []
  const words = transcript.replace(/\s*[[(]([^[\]()]{1,30})[\])]\s*/g, (all, inner: string) => {
    if (!nonverbal.test(inner.trim())) return all
    sounds.push(inner.trim().toLowerCase())
    return " "
  })
  return { words: words.replace(/\s+/g, " ").trim(), sounds }
}
// A rejected attempt keeps what the voice said, for diagnosis.
export class Misread extends Fault {
  turns: string[]
  constructor(turns: string[]) {
    super("partial", "The voice did not read the script as written.")
    this.turns = turns
  }
}
const rate = 48000
const frame = 960 // 20 ms at 48 kHz
const maxSeconds = 95

// Downmix 48 kHz stereo to 24 kHz mono with a two-sample average.
export function toStudioRate(stereo: Int16Array) {
  const out = Buffer.alloc(Math.floor(stereo.length / 4) * 2)
  for (let i = 0, o = 0; o < out.length; i += 4, o += 2)
    out.writeInt16LE(Math.round((stereo[i] + stereo[i + 1] + stereo[i + 2] + stereo[i + 3]) / 4), o)
  return out
}
// Drop leading and trailing silence, keeping a little air on each side.
export function trimSilence(pcm: Buffer, sampleRate = 24000, threshold = 300) {
  const n = pcm.length / 2
  let first = -1,
    last = -1
  for (let i = 0; i < n; i++)
    if (Math.abs(pcm.readInt16LE(i * 2)) > threshold) {
      if (first < 0) first = i
      last = i
    }
  if (first < 0) return Buffer.alloc(0)
  const pad = Math.round(sampleRate * 0.12)
  return pcm.subarray(Math.max(0, first - pad) * 2, Math.min(n, last + pad + 1) * 2)
}

const statusFault = (status: number) =>
  status === 401 || status === 403
    ? "auth"
    : status === 429
      ? "quota"
      : status >= 500
        ? "unavailable"
        : "bad-input"

// One segment, one call. Resolves with the audio of the single assistant
// turn whose transcript matches text. Any other assistant turn (an
// acknowledgement, an answer, an altered reading) fails the attempt.
export async function liveNarration(
  o: LiveCallOptions,
  text: string,
  instructions: string,
  signal: AbortSignal,
): Promise<LiveTake> {
  requireThat(safeURL(o.base, true) && !/[?#]/.test(o.base), "bad-input")
  requireThat(/^[a-zA-Z0-9_-]{1,80}$/.test(o.voice), "bad-input")
  requireThat(text.trim() && text.length <= 5000 && !sensitive(text), "auth")
  requireThat(instructions.length <= 12000, "bad-input")
  const credential = await o.credential(signal)
  requireThat(credential && !/[\r\n]/.test(credential), "auth")
  signal.throwIfAborted()

  // werift waits out its STUN gather timeout (five seconds by default) even
  // without a STUN server. A STUN answer takes well under a second.
  const pc = new RTCPeerConnection(
    o.stun ? { iceStunGatherTimeout: 2 } : { iceUseDefaultStunServer: false, iceStunGatherTimeout: 0.2 },
  )
  const mic = new MediaStreamTrack({ kind: "audio" })
  const transceiver = pc.addTransceiver(mic, { direction: "sendrecv" })
  const events = pc.createDataChannel("oai-events")
  const decoder = new Opus(rate, 2, Opus.Application.AUDIO)
  const encoder = new Opus(rate, 2, Opus.Application.AUDIO)
  // Received audio placed by RTP timestamp, so loss and reordering keep time.
  const chunks = new Map<number, Int16Array>()
  let base: number | undefined,
    micTimer: NodeJS.Timeout | undefined,
    closed = false
  const turns: string[] = []
  let sounds: string[] = []

  const finish = () => {
    if (closed) return
    closed = true
    clearInterval(micTimer)
    try {
      if (events.readyState === "open") events.send(JSON.stringify({ type: "session.close" }))
    } catch {
      /* closing anyway */
    }
    void pc.close().catch(() => {})
    try {
      decoder.delete()
      encoder.delete()
    } catch {
      /* already released */
    }
  }

  try {
    transceiver.onTrack.subscribe((track) => {
      track.onReceiveRtp.subscribe((rtp) => {
        if (closed || !rtp.payload.length) return
        base ??= rtp.header.timestamp
        const offset = (rtp.header.timestamp - base) >>> 0
        if (offset > rate * (maxSeconds + 30)) return
        try {
          const pcm = decoder.decode(rtp.payload)
          chunks.set(offset, new Int16Array(pcm.buffer, pcm.byteOffset, pcm.byteLength >> 1))
        } catch {
          /* a corrupt packet becomes silence */
        }
      })
    })

    let silent: NodeJS.Timeout | undefined
    const result = new Promise<string>((resolve, reject) => {
      const fail = (code: ConstructorParameters<typeof Fault>[0], why: string) => reject(new Fault(code, why))
      signal.addEventListener("abort", () => fail("cancelled", "cancelled"), { once: true })
      // A session that never starts a reply is retried, not waited out.
      const quiet = (ms: number) => {
        clearTimeout(silent)
        silent = setTimeout(() => fail("unavailable", "The live voice did not answer."), ms)
      }
      quiet(20_000)
      events.onMessage.subscribe((raw) => {
        let e: { type?: string; turn?: { role?: string; transcript?: string }; error?: { message?: string } }
        try {
          e = JSON.parse(raw.toString())
        } catch {
          return
        }
        if (e.type === "turn.created" && e.turn?.role === "assistant") quiet(maxSeconds * 1000)
        if (e.type === "session.started") {
          quiet(20_000)
          // The server takes context in small pieces, as the Codex client sends it.
          const message = (o.message ?? scriptMessage)(text)
          for (let at = 0; at < message.length; at += 480)
            events.send(
              JSON.stringify({
                type: "session.context.append",
                content: [{ type: "input_text", text: message.slice(at, at + 480) }],
              }),
            )
        } else if (e.type === "turn.done" && e.turn?.role === "assistant") {
          const said = typeof e.turn.transcript === "string" ? e.turn.transcript.slice(0, 8000) : ""
          turns.push(said.trim())
          const heard = heardWords(said)
          if (spokenMatches(text, heard.words)) {
            sounds = heard.sounds
            resolve(heard.words)
          } else reject(new Misread(turns))
        } else if (e.type === "error") fail("unavailable", "The live voice reported an error.")
        else if (e.type === "session.closed") fail("unavailable", "The live voice closed the session.")
      })
    })
    result.catch(() => {})

    await pc.setLocalDescription(await pc.createOffer())
    await new Promise<void>((resolve, reject) => {
      if (pc.iceGatheringState === "complete") return resolve()
      const timer = setTimeout(() => reject(new Fault("unavailable", "No local network candidates.")), 5000)
      pc.iceGatheringStateChange.subscribe((s) => {
        if (s !== "complete") return
        clearTimeout(timer)
        resolve()
      })
    })
    // GPT-Live ignores session.instructions on this backend; the same text as
    // the first developer-role item is followed, so it is sent both ways.
    const session = {
      ...(o.model ? { model: o.model } : {}),
      instructions,
      audio: { output: { voice: o.voice } },
      initial_items: [
        { type: "message", role: "developer", content: [{ type: "input_text", text: instructions }] },
      ],
    }
    const response = await (o.fetcher ?? fetch)(o.base.replace(/\/$/, "") + "/realtime/calls", {
      method: "POST",
      signal,
      redirect: "error",
      headers: {
        Authorization: "Bearer " + credential,
        "Content-Type": "application/json",
        Originator: "codex_cli_rs",
      },
      body: JSON.stringify({ sdp: pc.localDescription!.sdp, session }),
    })
    const answer = (await response.text()).slice(0, 64_000)
    requireThat(response.ok, statusFault(response.status), "The live voice refused the call.")
    requireThat(answer.startsWith("v=0"), "partial", "The live voice returned no session description.")
    await pc.setRemoteDescription({ type: "answer", sdp: answer })
    // A silent microphone: the call expects an audio stream from the caller.
    const payloadType = transceiver.codecs.find((c) => /opus/i.test(c.mimeType))?.payloadType ?? 111
    const silence = Buffer.from(encoder.encode(Buffer.alloc(frame * 4), frame))
    let seq = Math.floor(Math.random() * 0xffff),
      ts = Math.floor(Math.random() * 0xffffffff)
    const ssrc = Math.floor(Math.random() * 0xffffffff)
    micTimer = setInterval(() => {
      if (closed) return
      seq = (seq + 1) & 0xffff
      ts = (ts + frame) >>> 0
      mic.writeRtp(
        new RtpPacket(
          new RtpHeader({ payloadType, sequenceNumber: seq, timestamp: ts, marker: false, ssrc }),
          silence,
        ),
      )
    }, 20)

    const transcript = await result.finally(() => clearTimeout(silent))
    // Audio trails the transcript event slightly. Wait for the tail.
    await new Promise((r) => setTimeout(r, 700))
    finish()
    const offsets = [...chunks.keys()].sort((a, b) => a - b)
    requireThat(offsets.length, "partial", "The live voice sent no audio.")
    const end = offsets.at(-1)! + chunks.get(offsets.at(-1)!)!.length / 2
    requireThat(end <= rate * (maxSeconds + 30), "partial")
    const stereo = new Int16Array(end * 2)
    for (const at of offsets) stereo.set(chunks.get(at)!.subarray(0, (end - at) * 2), at * 2)
    const pcm = trimSilence(toStudioRate(stereo))
    requireThat(pcm.length >= 24000 * 2 * 0.2 && pcm.length <= 24000 * 2 * maxSeconds, "partial")
    return { pcm, transcript, turns, sounds }
  } finally {
    finish()
  }
}
