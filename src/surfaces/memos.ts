import { z } from "zod"
import type { Context } from "../core/runtime.ts"
import type { Outcome, Media } from "../core/types.ts"
import { bounded, key, requireThat, sensitive } from "../core/util.ts"
import type { Http } from "../adapters/http.ts"
import type { MediaVault } from "./media.ts"

export type Narrator = (text: string, signal: AbortSignal) => Promise<Buffer>
export type Transcribe = (
  file: { bytes: Buffer; type: string; name: string },
  signal: AbortSignal,
) => Promise<string>
export function transcriber(api: Http, alias?: string): Transcribe {
  return async (file, signal) => {
    requireThat(
      /^audio\/(?:wav|x-wav|ogg|mpeg|mp3|mp4|webm|flac|aac|x-m4a)$/.test(file.type) &&
        file.bytes.length > 0 &&
        file.bytes.length <= 25_000_000,
    )
    const data = new FormData()
    data.append("file", new Blob([new Uint8Array(file.bytes)], { type: file.type }), file.name)
    data.append("response_format", "json")
    if (alias) data.append("model", alias)
    const r = await api.json(
      "audio/transcriptions",
      { signal, body: data },
      z.object({ text: z.string().trim().min(1).max(80000) }),
    )
    requireThat(!sensitive(r.text), "auth")
    return r.text
  }
}
const request =
  /^(?:please )?(?:send me|make(?: me)?|record(?: me)?) (?:a )?voice (?:memo|note)(?::\s*| saying\s+)(.+)$/is
type Receipt = { digest: string; media?: Media }
export async function voiceMemo(
  ctx: Context,
  vault: MediaVault,
  narrate?: Narrator,
): Promise<Outcome | undefined> {
  const { run, turn, runtime, signal, fence } = ctx
  const match = request.exec(run.text.trim())
  if (!match) return
  if (!narrate) return { text: "Voice memo recording isn’t connected here.", failed: true }
  const body = match[1].trim()
  requireThat(
    turn.direct &&
      turn.audience === "owner" &&
      turn.source === "discord" &&
      turn.text.trim() === run.text.trim() &&
      !turn.media.length &&
      body.length <= 2200 &&
      body &&
      !sensitive(body) &&
      !/\[removed\]|authorization removed|private key removed/i.test(body),
    "auth",
  )
  const { store } = runtime,
    id = key("memo", run.id, run.revision),
    digest = key(body)
  const prior = store.get<Receipt>("memo", id)
  let media = prior?.media
  if (prior) {
    requireThat(prior.digest === digest && media, "unknown")
    vault.read(media, turn.actor)
  } else {
    // Rendering can consume licensed usage. Preserve a submission marker
    // across restarts, including the ambiguous window before bytes return.
    requireThat(runtime.inbox.current(fence) && !signal.aborted, "cancelled")
    requireThat(store.add("memo", id, { digest }), "conflict")
    const bytes = await bounded(25000, (s) => narrate(body, s), signal)
    requireThat(
      bytes.length >= 32 &&
        bytes.length <= 16_000_000 &&
        (bytes.subarray(0, 3).toString() === "ID3" || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)),
      "partial",
    )
    requireThat(runtime.inbox.current(fence) && !signal.aborted, "cancelled")
    media = vault.put(bytes, {
      actor: turn.actor,
      message: turn.message,
      revision: turn.revision,
      type: "audio/mpeg",
      name: "voice-memo.mp3",
    })
    store.put("memo", id, { digest, media }, { due: media.expiresAt })
  }
  return { text: "Voice memo", media: [media], private: true, evidence: [media.digest] }
}
