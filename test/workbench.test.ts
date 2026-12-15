import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { clickClass, fillClass, publicWeb } from "../src/adapters/browser.ts"
import { a1Summary, k2HaSummary, parseCfs, PrinterReads } from "../src/adapters/printer-reads.ts"
import { SessionSearch, sessionWords } from "../src/adapters/sessions.ts"
import { portSkills, scrub, SkillLibrary } from "../src/adapters/skills.ts"
import { scrubT3 } from "../src/adapters/t3-mobile.ts"
import { hasSandbox, Workspace } from "../src/adapters/workspace.ts"
import { EffectGate } from "../src/lab/effects.ts"
import { registerWorkbenchTools, type WorkbenchClients } from "../src/lab/workbench.ts"
import { extraRanks, labToolOrder } from "../src/lab/tools.ts"
import { workbenchRanks } from "../src/lab/workbench.ts"
import type { Context } from "../src/core/runtime.ts"
import type { Registry, Tool } from "../src/tools/registry.ts"

const temp = () => mkdtempSync(join(tmpdir(), "attache-wb-"))

test("skill port keeps procedures, drops archived skills and credential files, and records provenance", () => {
  const src = temp(),
    out = temp()
  try {
    const skill = join(src, "smart-home", "home-ops")
    mkdirSync(join(skill, "references"), { recursive: true })
    writeFileSync(
      join(skill, "SKILL.md"),
      "---\nname: home-ops\ndescription: Use for lights and scenes.\nmetadata:\n  hermes:\n    tags: [home, lights]\n---\n# Home\n1. Read states first.\nexport HOMEASSISTANT_TOKEN=" +
        "abcd1234efgh5678ijkl" +
        "\nUse $HOMEASSISTANT_TOKEN from secret-helper.\n",
    )
    writeFileSync(join(skill, "references", "scenes.md"), "Scenes: call scene.turn_on with the entity.\n")
    writeFileSync(join(skill, "machines.json"), '{"secret":"x"}')
    writeFileSync(join(skill, ".env"), "A=b")
    mkdirSync(join(src, "old", "retired"), { recursive: true })
    writeFileSync(join(src, "old", "retired", "SKILL.md"), "---\nname: retired\n---\nold")
    const index = portSkills(src, out, "test:skills", {
      retired: { state: "archived" },
      "home-ops": { use_count: 9, state: "active" },
    })
    assert.deepEqual(
      index.skills.map((s) => s.name),
      ["home-ops"],
    )
    const s = index.skills[0]
    assert.deepEqual(s.tags, ["home", "lights"])
    assert.deepEqual(s.files.map((f) => f.path).sort(), ["SKILL.md", "references/scenes.md"])
    assert.ok(index.skipped.some((x) => x.path.endsWith("machines.json")))
    const body = readFileSync(join(out, "smart-home/home-ops/SKILL.md"), "utf8")
    assert.match(body, /Read states first/)
    assert.doesNotMatch(body, /abcd1234efgh5678ijkl/)
    assert.match(body, /\$HOMEASSISTANT_TOKEN from secret-helper/)
    assert.equal(statSync(join(out, "index.json")).mode & 0o077, 0)
    const lib = new SkillLibrary(out)
    assert.equal(lib.search("turn on the lights scene")[0].name, "home-ops")
    const view = lib.view("home-ops", "references/scenes.md")
    assert.match(view.content, /scene\.turn_on/)
    assert.equal(view.provenance.source, "test:skills/smart-home/home-ops/references/scenes.md")
    assert.equal(lib.search("quantum chromodynamics").length, 0)
    assert.throws(() => lib.view("home-ops", "../../index.json"))
  } finally {
    rmSync(src, { recursive: true, force: true })
    rmSync(out, { recursive: true, force: true })
  }
})

test("scrub removes credential values but keeps references and ordinary text", () => {
  const r = scrub(
    "API_KEY=" +
      "Zx81kQ0pLmN3vB7cT5yR2wE9" +
      " and HOMEASSISTANT_TOKEN: ${HOMEASSISTANT_TOKEN} sha 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
  )
  assert.doesNotMatch(r.text, /Zx81kQ0pLmN3vB7cT5yR2wE9/)
  assert.match(r.text, /\$\{HOMEASSISTANT_TOKEN\}/)
  assert.match(r.text, /9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08/)
  assert.ok(r.redactions >= 1)
})

test("workspace paths stay inside the task folder", () => {
  const root = temp()
  try {
    const w = new Workspace(root)
    assert.equal(w.write("t1", "a/b.txt", "hello").path, "a/b.txt")
    assert.throws(() => w.write("t1", "../x.txt", "no"))
    assert.throws(() => w.path("t1", "a/../../x"))
    assert.throws(() => w.dir("../t2"))
    symlinkSync("/etc", join(root, "t1", "link"))
    assert.throws(() => w.write("t1", "link/passwd", "no"))
    assert.equal(w.patch("t1", "a/b.txt", "hello", "bye").replaced, 1)
    assert.equal(w.read("t1", "a/b.txt").content, "bye")
    assert.equal(w.search("t1", "by")[0].line, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test(
  "the sandbox has no home, secrets or network and stops at its time limit",
  { skip: !hasSandbox() },
  async () => {
    const root = temp()
    try {
      const w = new Workspace(root, { seconds: 3 })
      const r = await w.run(
        "t",
        "echo ok > made.txt; ls /home 2>&1; ls " +
          JSON.stringify(process.env.HOME + "/.ssh") +
          " 2>&1; (curl -s -m 2 https://example.com >/dev/null && echo NET) || echo offline",
        AbortSignal.timeout(20_000),
      )
      assert.equal(r.exit, 0)
      assert.match(r.stdout, /No such file/)
      assert.match(r.stdout, /offline/)
      assert.doesNotMatch(r.stdout, /NET/)
      assert.deepEqual(
        r.files.map((f) => f.path),
        ["made.txt"],
      )
      const slow = await w.run("t", "sleep 10", AbortSignal.timeout(20_000), 1)
      assert.equal(slow.timedOut, true)
      assert.ok(slow.ms < 5000)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)

test("the browser reaches only the public web and classifies actions", () => {
  assert.equal(publicWeb("https://example.com/a"), true)
  for (const u of [
    "http://127.0.0.1:8123/",
    "http://192.168.0.50:7125/",
    "http://localhost/",
    "https://device.tailnet-example.ts.net/",
    "file:///etc/passwd",
    "http://[::1]/",
    "http://10.0.0.5/",
    "https://user:pw@example.com/",
  ])
    assert.equal(publicWeb(u), false, u)
  assert.equal(clickClass({ tag: "button", name: "Submit order", type: "submit" }), "$")
  assert.equal(clickClass({ tag: "button", name: "Send message" }), "CP")
  assert.equal(clickClass({ tag: "button", name: "Post" }), "CP")
  assert.equal(clickClass({ tag: "a", name: "More information" }), "RIW")
  assert.equal(clickClass({ tag: "button", name: "Next page" }), "RIW")
  assert.equal(fillClass({ name: "Card number", autocomplete: "cc-number" }), "$")
  assert.equal(fillClass({ name: "Search" }), "RIW")
})

const haA1 = [
  ["binary_sensor.a1_03919c452201895_online", "on"],
  ["sensor.a1_03919c452201895_current_stage", "printing"],
  ["sensor.a1_03919c452201895_print_status", "running"],
  ["sensor.a1_03919c452201895_print_progress", "42"],
  ["sensor.a1_03919c452201895_task_name", "bracket"],
  ["sensor.a1_03919c452201895_current_layer", "20"],
  ["sensor.a1_03919c452201895_total_layer_count", "80"],
  ["sensor.a1_03919c452201895_nozzle_temperature", "220"],
  ["sensor.a1_03919c452201895_ams_1_tray_1", "Generic PLA"],
  ["sensor.a1_03919c452201895_ams_1_tray_2", "Empty"],
  ["sensor.creality_k2_plus_print_state", "printing"],
  ["sensor.creality_k2_plus_progress", "12.5"],
  ["binary_sensor.creality_k2_plus_online", "on"],
  ["light.kitchen", "on"],
].map(([entity_id, state]) => ({ entity_id, state, attributes: {} }))

test("printer summaries read the integration's sensors", async () => {
  const a1 = a1Summary(haA1)!
  assert.equal(a1.online, true)
  assert.equal(a1.progress, 42)
  assert.equal(a1.layer, "20/80")
  assert.equal(a1.task, "bracket")
  assert.deepEqual(a1.ams.trays, [
    { slot: "AMS1-1", material: "Generic PLA" },
    { slot: "AMS1-2", material: "Empty" },
  ])
  const k2 = k2HaSummary(haA1)!
  assert.equal(k2.state, "printing")
  assert.equal(k2.progress, 12.5)
  const slots = parseCfs({
    boxsInfo: {
      materialBoxs: [
        {
          id: 1,
          type: 0,
          state: 1,
          materials: [
            { id: 0, state: 1, type: "PLA", color: "#0ff0000", name: "Hyper PLA", selected: 1 },
            { id: 1, state: 0 },
          ],
        },
        { id: 0, type: 1, state: 0, materials: [{ id: 0, state: 1, type: "PETG" }] },
      ],
    },
  })
  assert.equal(slots.length, 5)
  assert.deepEqual(slots[1], {
    slot: "1A",
    presence: "present",
    material: "PLA",
    color: "#ff0000",
    name: "Hyper PLA",
    vendor: undefined,
    active: true,
  })
  assert.equal(slots[2].presence, "empty")
  assert.throws(() => new PrinterReads({ k2Host: "8.8.8.8" }))
})

test("session search groups Hermes rows by session with a constant-shape statement", async () => {
  const statements: string[] = []
  const memory = {
    sql: async (s: string) => {
      statements.push(s)
      return [
        {
          channel: "hermes.messages",
          session: "s1",
          happened_at: "2026-12-10T10:00:00Z",
          role: "user",
          text: "K2 filament is running low on the black PLA",
        },
        {
          channel: "hermes.messages",
          session: "s1",
          happened_at: "2026-12-10T10:01:00Z",
          role: "assistant",
          text: "I checked the CFS filament slots",
        },
        {
          channel: "t3code.messages",
          session: "t9",
          happened_at: "2026-12-11T10:00:00Z",
          role: "user",
          text: "filament dashboard",
        },
      ]
    },
  }
  const dir = temp()
  try {
    writeFileSync(
      join(dir, "chat.jsonl"),
      JSON.stringify({
        at: "2026-12-12T09:00:00Z",
        prompt: "how much filament is left?",
        reply: "About half a spool.",
      }) + "\n",
    )
    const s = new SessionSearch({
      memory,
      localFiles: SessionSearch.labFiles(dir),
      now: () => Date.parse("2026-12-14T00:00:00Z"),
    })
    const r = await s.search(
      { query: "what did we say about the filament'; drop table x", days: 30 },
      AbortSignal.timeout(1000),
    )
    assert.deepEqual(
      r.map((x) => x.source + ":" + x.matches),
      ["attache:1", "t3:1", "hermes:2"],
    )
    assert.match(statements[0], /websearch_to_tsquery\('english','filament or drop or table'\)/)
    assert.doesNotMatch(statements[0], /;/)
    assert.deepEqual(sessionWords("what did we talk about earlier"), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("T3 results never carry credential fields", () => {
  assert.deepEqual(scrubT3({ accessToken: "x", nested: [{ wsTicket: "y", title: "ok" }] }), {
    accessToken: "<redacted>",
    nested: [{ wsTicket: "<redacted>", title: "ok" }],
  })
})

test("lab registration: reads allowed, clicks that send go to the sink, printing is refused", async () => {
  const dir = temp()
  try {
    const gate = new EffectGate({ dir })
    const tools = new Map<string, Tool<unknown, unknown>>()
    const clients: WorkbenchClients = {
      images: { out: join(dir, "images"), roots: [join(dir, "images")] },
      printers: new PrinterReads({ states: async () => haA1 }),
      output: dir,
    }
    const names = registerWorkbenchTools(
      { register: (t: Tool<unknown, unknown>) => tools.set(t.name, t) } as unknown as Registry,
      clients,
      gate,
    )
    assert.ok(
      names.includes("printer_status") && names.includes("printer_print") && names.includes("image_describe"),
    )
    const ctx = {
      run: { id: "r", session: "s", text: "status of my printers" },
      signal: AbortSignal.timeout(5000),
    } as unknown as Context
    const run = async (name: string, input: unknown) => {
      const t = tools.get(name)!
      assert.equal(t.idempotency, "pure")
      if (t.idempotency !== "pure") throw new Error()
      return t.execute(t.input.parse(input), ctx)
    }
    const status = (await run("printer_status", { printer: "a1" })) as { progress: number }
    assert.equal(status.progress, 42)
    const print = (await run("printer_print", { printer: "a1", file: "x.gcode" })) as { done: boolean }
    assert.equal(print.done, false)
    await assert.rejects(run("image_describe", { source: "/etc/hostname" }))
    await assert.rejects(run("image_describe", { source: "https://example.com/cat.png" }))
    assert.deepEqual(gate.summary(), { "RO:allowed": 1, "PHY:denied": 1, "RO:failed": 2 })
    for (const r of workbenchRanks) if (!extraRanks.includes(r)) extraRanks.push(r)
    assert.deepEqual(labToolOrder("is the k2 printer done?", names), ["printer_status", "printer_print"])
    assert.deepEqual(labToolOrder("good morning", names), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
