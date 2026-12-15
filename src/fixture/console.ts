import { lstatSync, mkdirSync, realpathSync, readFileSync, writeFileSync } from "node:fs"
import { basename, extname, join, resolve, sep } from "node:path"
import { requireThat, sha } from "../core/util.ts"
import type { Input, Message } from "../core/types.ts"
import type { MediaVault } from "../surfaces/media.ts"
import { safeText } from "../delivery/text-source.ts"

export const helpText = `Attaché · local lab

Type a request, then press Enter. Changes stay in your local fixture.

  /models
  /model last
  /model sol
  /model auto
  /morning
  Open item 11
  Put it on my calendar.
  When should I leave for it?
  What’s happening in the next seven days?
  Put the second one on my calendar.
  Any ideas for me?
  Put it on my calendar.
  Notify me if an artist I like is playing next week.
  /work
  /stop
  Who’s coming to Open Studio?
  Who still hasn’t replied?
  How many tacos if I plan two per guest?
  Search my email for book festival
  Read the second one
  When am I free tomorrow afternoon?
  Am I free at 6 pm tomorrow?
  What's on my grocery list?
  How many are left?
  Add milk, coffee and eggs to my grocery list
  Check off the eggs
  What’s left?
  Play the Sunday jazz playlist in the kitchen at 20%
  Pause the music in the kitchen
  Resume the kitchen music
  How long is the drive to Studio?
  Can I stop at Cedar Hall for ten minutes before my Design review?
  What if I leave in ten minutes?
  How long can I stay there?
  Check my grocery list half an hour before my Design review.
  Remind me when to leave for my Design review.
  Set a ten-minute timer.
  How much time is left on my timer?
  Cancel my timer.
  Find me an uninterrupted hour next week to finish the shelf
  Make it 90 minutes
  After 3 pm
  Put the second one on my calendar.
  Set my community goal to Host a neighborhood potluck.
  /goals
  Draft a text to Example: I can bring the folding table.
  Send it.
  Make a page for Saturday
  Sunday*

/attach PATH :: REQUEST    Read a local .txt, .md, .json, .csv or .pdf file
/chat                      Return to private text
/voice                     Simulate a shared bedroom speaker using text
/glasses                   Simulate a private glasses call using text
/sample show               Play the narrated example in a standalone HTML file
/morning                   Save today’s sample briefing, reader and phone copy
/goodnight                 Check for a decision due tonight
/reply ANSWER              Reply to the private decision shown here
/sample promises           Load two fictional commitments in private chat
/sample reply              Simulate an answer about one of those commitments
/queue [request]           Add a separate follow-up here, or show the queue
/progress [handle]         Check a worker or registered job
/stop [handle]             Stop one request in this conversation
/work                      Show the simulated Plane work
/quit                      Save and close this installation

Use npm run chat for open-ended questions through the signed-in Codex subscription.
Use sample data. Keep credentials and private audit files out of the lab.`
const types: Record<string, string> = {
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
  ".pdf": "application/pdf",
}
export function localFile(text: string, vault: MediaVault, turn: (input: string) => Input) {
  const parts = /^\/attach\s+(.+?)\s+::\s+(\S.*)$/i.exec(text)
  requireThat(parts, "bad-input")
  const path = resolve(parts[1].replace(/^"(.*)"$/, "$1"))
  const name = basename(path),
    type = types[extname(path).toLowerCase()]
  requireThat(
    type &&
      realpathSync(path) === path &&
      !name.startsWith(".") &&
      !path
        .split(sep)
        .some((part) => [".private", ".state", ".ssh", ".gnupg", ".aws", ".secrets"].includes(part)),
    "auth",
  )
  const stat = lstatSync(path)
  requireThat(
    stat.isFile() && stat.size <= (type === "application/pdf" ? 25 : 1) * 1024 * 1024 && stat.size > 0,
    "bad-input",
  )
  const bytes = readFileSync(path)
  requireThat(
    type === "application/pdf" ? bytes.subarray(0, 1029).includes("%PDF-") : safeText({ type, name, bytes }),
    "auth",
  )
  const input = turn(parts[2])
  const media = vault.put(bytes, {
    name,
    type,
    message: input.message,
    actor: input.actor,
    revision: 1,
    bytes: stat.size,
  })
  return { ...input, media: [media], attachmentCount: 1 }
}
export function savePrivateMedia(message: Message, vault: MediaVault, dir: string) {
  if (!message.media.length) return []
  requireThat(message.origin.audience === "owner", "auth")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return message.media.map((media, i) => {
    const data = vault.read(media, message.origin.principal)
    const type = media.type === "text/plain" ? "txt" : media.type === "audio/mpeg" ? "mp3" : "bin"
    const path = join(dir, message.id + "-" + (i + 1) + "." + type)
    writeFileSync(path, data, { mode: 0o600, flag: "wx", flush: true })
    requireThat(sha(readFileSync(path)) === media.digest, "partial")
    return path
  })
}
