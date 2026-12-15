import type { World } from "./world.ts"
import type { Installation } from "../core/installation.ts"
import type { Commitment, Resolution, ResolutionPort } from "../work/intake.ts"
import { hour, key, minute, requireThat, token } from "../core/util.ts"

type Sample = { mine: Commitment; other: Commitment; reply?: Resolution }
const sample = (world: World) => world.db.get<Sample>("fixture", "example-promises")

// The lab can attest only to the two fictional records it owns. Never
// invent a complete resolution check for another source or an empty provider.
export function sampleResolutions(world: World): ResolutionPort {
  return async (item) => {
    const data = sample(world)
    const through = world.db.clock.now()
    if (!data || ![data.mine, data.other].some((row) => key(row) === key(item)))
      return { complete: false, through, rows: [] }
    const rows = data.reply && data.reply.known <= through ? [data.reply] : []
    return { complete: true, through, rows }
  }
}

export async function examplePromises(install: Installation, world: World, respond: boolean) {
  const now = world.db.clock.now()
  const previous = sample(world)
  if (respond && !previous) return "Use /sample promises first."
  if (!previous) {
    const owner = install.runtime.settings.profile.principalRef
    const mine: Commitment = {
      source: "chat",
      ref: token(),
      version: 1,
      observed: now - 35 * minute,
      known: now,
      principal: owner,
      actor: owner,
      accepted: true,
      confidence: 1,
      counterparty: "Rae",
      topic: "print pickup",
      occasion: "art swap",
      waitingOn: owner,
      action: "Pick up the prints for Rae",
      acceptance: "I’ll pick them up from the shop and bring them to the swap.",
      due: now + 2 * hour,
    }
    const other: Commitment = {
      ...mine,
      ref: token(),
      observed: now - 10 * minute,
      source: "sms",
      counterparty: "Quinn",
      topic: "table size",
      waitingOn: "Quinn",
      action: "Get the table dimensions",
      acceptance: "I’ll get the exact dimensions before we pick a tablecloth.",
      due: now + 4 * hour,
    }
    world.db.add("fixture", "example-promises", { mine, other })
  }
  const data = sample(world)!
  const a = install.intake.add(data.mine),
    b = install.intake.add(data.other)
  requireThat(a && b, "conflict")
  if (respond) {
    if (!data.reply) {
      const c = data.other
      data.reply = {
        ref: token(),
        verified: true,
        kind: "answered",
        topic: c.topic,
        occasion: c.occasion,
        actor: c.counterparty,
        observed: now,
        known: now,
      }
      world.db.put("fixture", "example-promises", data)
    }
    install.intake.invalidate(b)
  }
  await install.intake.poll()
  if (respond) return "Simulated incoming reply from Quinn · Try “Who am I waiting on?”"
  return "Two fictional promises · Try “What have I promised?”"
}
