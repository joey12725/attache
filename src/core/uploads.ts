import { requireThat } from "./util.ts"
import type { Run, Turn, Media } from "./types.ts"

type Pending = { expected: number; positions: number[]; ambiguous?: boolean }
type Batch = { media: Media[]; upload?: Pending }
const partial = (media: Media[], expected: number, positions: number[]): Batch => {
  const ordered = media
    .map((file, i) => ({ file, position: positions[i] }))
    .sort((a, b) => a.position - b.position)
  return {
    media: ordered.map((item) => item.file),
    upload:
      media.length < expected ? { expected, positions: ordered.map((item) => item.position) } : undefined,
  }
}

// A download may fail at any position. Keep the server's original order as
// well as each file's own message, revision, bytes and digest. References are
// reused only on an accepted correction of this exact request.
export function uploads(
  turn: Turn,
  prior: Run | undefined,
  recover: boolean,
  now: number,
  addition = false,
): Batch {
  const { media } = turn
  const expected = turn.attachmentCount ?? media.length
  const positions = turn.attachmentSlots ?? media.map((_, i) => i)
  requireThat(
    media.length <= expected &&
      positions.length === media.length &&
      new Set(positions).size === positions.length &&
      positions.every((x) => x < expected),
    "bad-input",
  )
  if (!prior) return partial(media, expected, positions)
  if (addition && prior.media.length) {
    // An explicit, attachment-only reply to active work adds evidence.
    // A real edit to the original message still replaces its attachments.
    const count = prior.media.length
    const retained = prior.media.map((_, i) => i)
    return partial([...prior.media, ...media], count + expected, [
      ...retained,
      ...positions.map((i) => count + i),
    ])
  }
  if (!media.length && !expected) return { media: prior.media, upload: prior.upload }
  if (!recover || !prior.upload || expected === prior.upload.expected)
    return partial(media, expected, positions)
  const available = Array.from({ length: prior.upload.expected }, (_, i) => i).filter(
    (i) => !prior.upload!.positions.includes(i),
  )
  if (
    prior.upload.ambiguous ||
    expected > available.length ||
    prior.media.some((f) => f.expiresAt <= now || media.some((m) => m.digest === f.digest))
  ) {
    return { media: prior.media, upload: { ...prior.upload, ambiguous: true } }
  }
  return partial([...prior.media, ...media], prior.upload.expected, [
    ...prior.upload.positions,
    ...positions.map((i) => available[i]),
  ])
}
