import { test } from "node:test"
import { pdf } from "./fixtures/pages.ts"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

test("a fresh local shell exercises private uploads, plans, a simulated send and a restart without live accounts", (t) => {
  const root = mkdtempSync(join(tmpdir(), "attache-cli-")),
    home = join(root, "home")
  t.after(() => rmSync(root, { force: true, recursive: true }))
  const run = (input: string, ...flags: string[]) => {
    const child = spawnSync(process.execPath, [resolve("src/main.ts"), ...flags], {
      cwd: root,
      timeout: 30000,
      encoding: "utf8",
      input,
      env: {
        ATTACHE_HOME: home,
        HOME: root,
        PATH: process.env.PATH,
      },
    })
    assert.equal(child.status, 0, child.stderr)
    assert.doesNotMatch(child.stderr, /Request failed/)
    return child
  }
  assert.match(run("", "--help").stdout, /\/attach/)
  assert.equal(existsSync(home), false)
  const text = "The label is terracotta.\n" + "A second run has a darker border.\n".repeat(90)
  const name = "samples with spaces.txt"
  writeFileSync(join(root, name), text)
  writeFileSync(join(root, "print.pdf"), pdf(["Skip this cover", "Half a roll of linen"]))
  symlinkSync(join(root, name), join(root, "symlink.txt"))
  mkdirSync(join(root, ".private"))
  writeFileSync(join(root, ".private", "archive.txt"), "archived-sample")
  const first = run(
    [
      "/help",
      "/attach print.pdf :: Read page 2",
      "/attach " + name + " :: Return the original text",
      "/attach symlink.txt :: Return the text",
      "/attach .private/archive.txt :: Return the text",
      "/voice",
      "/attach " + name + " :: Return the text",
      "/chat",
      "Set my community goal to Organize a craft night.",
      "Plan a hike tomorrow morning for 45 minutes",
      "Put the second one on my calendar.",
      "Draft a text to Example: Bring a pencil.",
      "Send it.",
      "/quit",
      "",
    ].join("\n"),
  )
  assert.match(first.stdout, /Half a roll of linen/)
  assert.doesNotMatch(first.stdout, /Skip this cover/)
  assert.match(first.stdout, /simulated calendar/i)
  assert.match(first.stdout, /Simulated send to Example Contact/)
  assert.match(first.stdout, /Use \/chat/)
  assert.doesNotMatch(first.stdout, /archived-sample/)
  assert.equal(first.stderr.match(/Could not open/g)?.length, 2)
  const files = readdirSync(join(home, "output"))
  assert.equal(files.length, 1)
  const file = join(home, "output", files[0])
  assert.equal(readFileSync(file, "utf8"), text)
  assert.equal(statSync(file).mode & 0o077, 0)
  const resumed = run("/goals\n/quit\n")
  assert.match(resumed.stdout, /Organize a craft night/)
  assert.doesNotMatch(resumed.stdout, /Simulated send/)
})
test("the lab displays its private goodnight message once and requires an explicit quoted calendar instruction", (t) => {
  const root = mkdtempSync(join(tmpdir(), "attache-night-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const child = spawnSync(process.execPath, [resolve("src/main.ts")], {
    cwd: root,
    timeout: 30000,
    encoding: "utf8",
    input: [
      "/voice",
      "/goodnight",
      "/chat",
      "/reply Put it on my calendar.",
      "/goodnight",
      "/reply yes",
      "/reply Put it on my calendar.",
      "/goodnight",
      "/quit",
      "",
    ].join("\n"),
    env: { ATTACHE_HOME: join(root, "fresh"), HOME: root, PATH: process.env.PATH },
  })
  assert.equal(child.status, 0, child.stderr)
  assert.doesNotMatch(child.stderr, /Request failed/)
  assert.match(child.stdout, /Use \/chat to check/)
  assert.match(child.stdout, /no decision message/)
  assert.equal(child.stdout.match(/studio scanner/gi)?.length, 1)
  assert.match(child.stdout, /left your calendar alone/)
  assert.equal(child.stdout.match(/Added to the simulated calendar/g)?.length, 1)
  assert.match(child.stdout, /delivered earlier/)
})
test("the local event links work before a morning edition has been produced", (t) => {
  const root = mkdtempSync(join(tmpdir(), "attache-events-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const child = spawnSync(process.execPath, [resolve("src/main.ts")], {
    cwd: root,
    timeout: 30000,
    encoding: "utf8",
    input: "Find me something free to do in the next seven days.\nPut it on my calendar.\n/quit\n",
    env: { ATTACHE_HOME: join(root, "fresh"), HOME: root, PATH: process.env.PATH },
  })
  assert.equal(child.status, 0, child.stderr)
  assert.doesNotMatch(child.stderr, /Request failed/)
  assert.match(child.stdout, /Acoustic trio · Free/)
  const path = child.stdout.split("\n").find((line) => line.endsWith("/sample-jazz.html"))
  assert.ok(path && path.startsWith(root))
  assert.match(readFileSync(path, "utf8"), /Eastside Listening Room/)
  assert.match(child.stdout, /Added to the simulated calendar.*Acoustic trio/)
})

test("the illustrated edition links a numbered story to a saved outing, place and travel time", (t) => {
  const root = mkdtempSync(join(tmpdir(), "attache-report-plan-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const child = spawnSync(process.execPath, [resolve("src/main.ts")], {
    cwd: root,
    timeout: 30000,
    encoding: "utf8",
    input: [
      "/morning",
      "Open number eleven from today’s report",
      "/sample show",
      "Put it on my calendar.",
      "Where is it?",
      "When should I leave for it?",
      "/quit",
      "",
    ].join("\n"),
    env: { ATTACHE_HOME: join(root, "fresh"), HOME: root, PATH: process.env.PATH },
  })
  assert.equal(child.status, 0, child.stderr)
  assert.doesNotMatch(child.stderr, /Request failed/)
  assert.match(child.stdout, /Illustrative edition/)
  assert.match(child.stdout, /Morning with Attaché · narrated example/)
  const recordings = existsSync(new URL("../config/assistant/recordings/player.m4a", import.meta.url))
  const files = child.stdout.split("\n").filter((line) => line.endsWith("/morning-mobile.html"))
  assert.equal(files.length, 2)
  for (const [i, file] of files.entries()) {
    assert.ok(file.startsWith(root))
    const html = readFileSync(file, "utf8")
    // The second page embeds the recorded sample edition only when one is installed.
    assert.equal(html.includes("data:audio/mp4"), i === 1 && recordings)
    assert.equal((html.match(/data-sample="/g) ?? []).length, 8)
  }
  const path = child.stdout.split("\n").find((line) => line.endsWith("/sample-jazz.html"))
  assert.ok(path && path.startsWith(root))
  assert.match(readFileSync(path, "utf8"), /Eastside Listening Room/)
  assert.match(
    child.stdout,
    /Added to the simulated calendar.*Acoustic trio.*\nEastside Listening Room\nLeave by .*22 min/,
  )
})
