import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import { spawn, spawnSync } from "node:child_process"
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { fixture } from "../src/fixture/app.ts"
import { openLab } from "../src/fixture/startup.ts"
import { sampleIdea } from "../src/fixture/idea.ts"
import { ManualClock, hour } from "../src/core/util.ts"
import { Store } from "../src/core/store.ts"

function directory(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), "attache tour-"))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}
function cli(root: string, input: string, ...args: string[]) {
  return spawnSync(process.execPath, ["src/main.ts", ...args], {
    input: input + "\n/quit\n",
    encoding: "utf8",
    timeout: 25_000,
    env: { ...process.env, ATTACHE_HOME: root },
  })
}
test("each fresh tour has a private home. Resuming one preserves its own list and a simulated speaker cannot read it", (t) => {
  const parent = directory(t)
  const first = cli(
    parent,
    "Add tamarind to my grocery list\n/glasses\nWhat’s on my grocery list?\n/voice\nWhat’s on my grocery list?\n/morning\n/work\n/chat\nAny ideas for me?\nPut it on my calendar.",
    "--fresh",
  )
  assert.equal(first.status, 0, first.stderr)
  assert.match(first.stdout, /Limes, Oats, [Tt]amarind/i)
  assert.match(first.stdout, /read that list in a private conversation/i)
  assert.match(first.stdout, /Use \/chat.*edition\.\nUse \/chat.*private work/)
  assert.match(first.stdout, /Added to the simulated calendar.*Scan family photos/i)
  const [name] = readdirSync(parent),
    home = join(parent, name)
  assert.match(name, /^attache-/)
  assert.ok(first.stderr.includes(JSON.stringify(home)))
  for (const file of ["", "writer.sqlite", "world.sqlite", "attache.sqlite"])
    assert.equal(statSync(join(home, file)).mode & 0o077, 0)
  const next = cli(parent, "What’s on my grocery list?", "--fresh")
  assert.equal(next.status, 0, next.stderr)
  assert.match(next.stdout, /Limes, Oats/)
  assert.doesNotMatch(next.stdout, /tamarind/i)
  assert.equal(readdirSync(parent).length, 2)
  const resume = cli(home, "What’s on my grocery list?")
  assert.equal(resume.status, 0, resume.stderr)
  assert.match(resume.stdout, /tamarind/i)
  assert.equal(cli(home, "", "--fresh", "--serve").status, 2)
})
test("an API or terminal cannot take the same writer lock, even during startup. A crashed process leaves no stale ownership", (t) => {
  const parent = directory(t)
  const first = openLab(parent)
  try {
    assert.throws(() => openLab(parent), /conflict/)
    const rejected = cli(parent, "", "--serve", "--init")
    assert.equal(rejected.status, 2)
    assert.match(rejected.stderr, /Another Attaché process/)
    assert.deepEqual(readdirSync(parent), ["writer.sqlite"])
  } finally {
    first.close()
  }
  const crash = spawnSync(process.execPath, [
    "--input-type=module",
    "--eval",
    "import {openLab} from './src/fixture/startup.ts';openLab(process.argv[1]);process.kill(process.pid,'SIGKILL')",
    parent,
  ])
  assert.equal(crash.signal, "SIGKILL")
  openLab(parent).close()
})
test("a connected identity or linked file is rejected before initializing fixture files", (t) => {
  const root = directory(t),
    other = directory(t)
  const target = join(other, "example"),
    file = join(root, "writer.sqlite")
  writeFileSync(target, "unrelated", { mode: 0o600 })
  symlinkSync(target, file)
  assert.throws(() => openLab(root), /auth/)
  assert.equal(readFileSync(target, "utf8"), "unrelated")
  rmSync(file)
  const store = new Store(join(root, "attache.sqlite"))
  store.put("installation", "principal", "other-mode")
  store.close()
  assert.throws(() => openLab(resolve(root)), /auth/)
  assert.equal(existsSync(file), false)
  assert.equal(existsSync(join(root, "world.sqlite")), false)
})
test("a tour opened before dawn avoids the fixture flight and skips a week with no real openings", (t) => {
  const clock = new ManualClock(Date.parse("2026-12-14T09:40:00Z"))
  const lab = fixture(directory(t), { clock, persist: false })
  t.after(() => lab.close())
  const { install, cal, store } = lab
  sampleIdea(install, [{ ...cal[1], start: clock.now(), end: clock.now() + 8 * 24 * hour }])
  assert.equal(store.rows("radar-goal").length, 0)
  sampleIdea(install, cal)
  const [slot] = store.rows<{ item: { opening?: { start: number; end: number } } }>("radar-fact", {
    group: "break",
  })
  const open = slot.data.item.opening!
  assert.ok(open.start >= cal[2].end)
  assert.equal(open.end - open.start, 45 * 60000)
})

test("the private promises example survives restart and links to readable local task records", (t) => {
  const root = directory(t)
  const first = cli(
    root,
    "/voice\n/sample promises\n/chat\n/sample promises\nWhat have I promised?\nWhy is the first one on my list?",
  )
  assert.equal(first.status, 0, first.stderr)
  assert.match(first.stdout, /Use \/chat for the private sample/)
  assert.match(first.stdout, /1\. Pick up the prints for Rae · your move/)
  assert.match(first.stdout, /2\. Get the table dimensions · waiting on Quinn/)
  assert.match(first.stdout, /You said “I’ll pick them up from the shop/)
  assert.doesNotMatch(first.stdout, /fixture\.invalid/)
  const paths = [...first.stdout.matchAll(/file:\/\/[^\s)]+/g)].map(([link]) => new URL(link))
  assert.equal(paths.length, 3)
  for (const link of paths) {
    const ticket = readFileSync(link, "utf8")
    assert.match(ticket, /LAB-[12] · waiting · Revision 1/)
    assert.doesNotMatch(ticket, /I’ll|https?:\/\//)
    assert.equal(statSync(link).mode & 0o077, 0)
  }
  const resumed = cli(
    root,
    "/sample reply\n/sample reply\nWho am I waiting on?\nWhat do I still owe people?\nI finished that one\nShow my commitments.",
  )
  assert.equal(resumed.status, 0, resumed.stderr)
  assert.match(resumed.stdout, /I don’t see a verified open promise waiting on someone else/)
  assert.match(resumed.stdout, /Completed LAB-1\./)
  assert.match(resumed.stdout, /I don’t have any verified open promises on file\./)
  assert.doesNotMatch(resumed.stdout, /Get the table dimensions|I’ll|fixture\.invalid/)
  const files = [...resumed.stdout.matchAll(/file:\/\/[^\s)]+/g)]
  assert.match(readFileSync(new URL(files.at(-1)![0]), "utf8"), /LAB-1 · done · Revision 2/)
  const final = cli(root, "/sample promises\nShow my promises.\n/work")
  assert.equal(final.status, 0, final.stderr)
  assert.match(final.stdout, /I don’t have any verified open promises on file/)
  assert.equal((final.stdout.match(/ · done · /g) ?? []).length, 2)
})

test("an interrupted lab build lets the active revision finish on EOF without firing other work", (t) => {
  const root = directory(t)
  const first = cli(
    root,
    [
      "Make a page for Saturday",
      "Sunday*",
      "/voice",
      "Turn off the bedroom lights",
      "How many qts is 1.5l + 1 gallon?",
      "/chat",
      "Remind me in an hour to check the chairs.",
      "/work",
    ].join("\n"),
  )
  assert.equal(first.status, 0, first.stderr)
  assert.match(
    first.stdout,
    /Bedroom lights off\.[\s\S]*5\.59[\s\S]*LAB-1 · running · Make a page for Sunday[\s\S]*Sunday options/,
  )
  assert.doesNotMatch(first.stdout, /Saturday|fixture.invalid\/result/)
  assert.equal((first.stdout.match(/Sunday options/g) ?? []).length, 1)
  const files = readdirSync(join(root, "output"))
  assert.equal(files.length, 2)
  const [page] = files.filter((f) => f.endsWith(".html") && !f.endsWith("-work.html"))
  assert.match(readFileSync(join(root, "output", page), "utf8"), /<h1>Sunday\./)
  const next = cli(root, "/work")
  assert.match(next.stdout, /LAB-1 · done · Make a page for Sunday/)
  assert.match(next.stdout, /LAB-2 · waiting · Remind me/)
  assert.doesNotMatch(next.stdout, /Sunday options/)
  const stopped = cli(root, "Make a page for Tuesday\n/stop\n/work")
  assert.equal(stopped.status, 0, stopped.stderr)
  assert.doesNotMatch(stopped.stdout, /Tuesday options/)
  assert.equal(readdirSync(join(root, "output")).length, 2)
})

test(
  "the terminal delivers the current build while the owner is silent and leaves no duplicate on quit",
  { timeout: 20000 },
  async (t) => {
    const root = directory(t)
    const child = spawn(process.execPath, ["src/main.ts"], {
      env: { ...process.env, ATTACHE_HOME: root },
      stdio: "pipe",
    })
    t.after(() => {
      if (child.exitCode === null) child.kill("SIGKILL")
    })
    let stdout = "",
      stderr = ""
    const ready = Promise.withResolvers<void>()
    child.stdout.on("data", (d) => {
      stdout += d.toString()
      if (stdout.includes("-work.html")) ready.resolve()
    })
    child.stderr.on("data", (d) => {
      stderr += d.toString()
    })
    const ended = once(child, "exit")
    child.stdin.write("Make a page for Wednesday\nThursday*\n")
    await Promise.race([
      ready.promise,
      ended.then(() => {
        throw Error(stderr)
      }),
    ])
    assert.match(stdout, /Thursday options/)
    assert.doesNotMatch(stdout, /Wednesday options/)
    child.stdin.end("/quit\n")
    assert.equal((await ended)[0], 0, stderr)
    assert.equal((stdout.match(/Thursday options/g) ?? []).length, 1)
  },
)

test("in a fresh terminal a party check survives reopening, distinguishes maybes and scales just the confirmed servings", (t) => {
  const root = directory(t)
  const first = cli(root, "Who’s coming to Open Studio?\nWho still hasn’t replied?")
  assert.equal(first.status, 0, first.stderr)
  assert.match(first.stdout, /5 confirmed · 2 RSVPs open/)
  assert.match(first.stdout, /Cameron — no RSVP recorded/)
  assert.equal(first.stdout.match(/Quinn \(row 2\) — maybe/g)?.length, 1)
  const second = cli(
    root,
    "Who is a maybe?\nHow many tacos if I plan two per guest?\n1/2 cup per person\nWho’s missing a food choice?\nWhat about drinks?\nWho’s doing the gift exchange?\nWho has a plus one?",
  )
  assert.equal(second.status, 0, second.stderr)
  assert.match(second.stdout, /Quinn \(row 2\) — maybe/)
  assert.match(second.stdout, /10 tacos \(5 × 2\)/)
  assert.match(second.stdout, /2 1\/2 US cups/)
  assert.match(second.stdout, /Jun — Food · no choice recorded/)
  assert.match(second.stdout, /Robin — Drinks · no choice recorded/)
  assert.match(second.stdout, /Jun — Gift exchange · out/)
  assert.match(second.stdout, /Quinn \(row 1\) — \+2/)
  assert.doesNotMatch(second.stdout, /This is the local fixture/)
})

test("a normal exit finishes queued lab builds in order and never fast-forwards a wake", (t) => {
  const root = directory(t)
  const first = cli(
    root,
    [
      "Make a page for Tuesday",
      "/queue Make a page for Saturday",
      "/queue 42*11",
      "/queue Remind me in one hour to grab my jacket",
      "/queue Make a page for Sunday",
      "/queue",
      "/quit",
    ].join("\n"),
  )
  assert.equal(first.status, 0, first.stderr)
  assert.match(
    first.stdout,
    /Queued here[\s\S]*Tuesday options[\s\S]*Saturday options[\s\S]*462[\s\S]*remind you[\s\S]*Sunday options/i,
  )
  assert.doesNotMatch(first.stdout, /fixture\.invalid\/result/)
  const files = readdirSync(join(root, "output"))
  assert.equal(files.filter((f) => f.endsWith("-work.html")).length, 3)
  const after = cli(root, "/queue\n/work\n/quit")
  assert.match(after.stdout, /Nothing queued here/)
  assert.match(after.stdout, /waiting · Remind me in one hour/)
  assert.doesNotMatch(after.stdout, /Sunday options|Saturday options|Tuesday options/)
})
