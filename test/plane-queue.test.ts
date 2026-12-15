import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Http, type Fetcher } from "../src/adapters/http.ts"
import { PlaneWorkspace, planeHtml, planeText } from "../src/adapters/plane-workspace.ts"
import { configureIntake, quotedRequest, queueTask, serverWork, maxOpen } from "../src/work/plane-intake.ts"
import { PlaneWorker, retryDelay, workInterval, type Outcome } from "../src/work/plane-worker.ts"
import { Fault, minute } from "../src/core/util.ts"

const BOT = "assistant-id",
  OWNER = "owner-id",
  P = "proj-lab",
  OTHER = "proj-demo"
type Row = Record<string, unknown> & { id: string; project: string; sequence_id: number }
// An in-memory Plane covering the v1 routes the queue uses.
function fakePlane() {
  const states = ["Backlog", "In Progress", "Done", "Cancelled", "Needs owner", "Failed"].map((name, i) => ({
    id: "s" + i,
    name,
    group: ["backlog", "started", "completed", "cancelled", "started", "cancelled"][i],
  }))
  const items: Row[] = [],
    comments = new Map<string, Record<string, unknown>[]>(),
    links = new Map<string, Record<string, unknown>[]>()
  const labels: { id: string; name: string }[] = []
  const writes: string[] = []
  let failCreate = 0
  const projects = [
    { id: P, identifier: "ALAB", name: "Attaché Lab" },
    { id: OTHER, identifier: "DEMO", name: "Demo Ops" },
  ]
  const fetcher: Fetcher = async (url, init) => {
    const path = url.pathname.replace(/^\/api\/v1\//, "")
    const method = init.method ?? "GET"
    const body = init.body ? JSON.parse(String(init.body)) : undefined
    const page = (rows: unknown[]) => Response.json({ results: rows, next_page_results: false })
    if (path === "users/me/") return Response.json({ id: BOT, display_name: "Assistant" })
    if (path === "workspaces/ws/members/")
      return Response.json([
        { id: BOT, display_name: "Assistant" },
        { id: OWNER, display_name: "Owner" },
      ])
    if (path === "workspaces/ws/projects/") return page(projects)
    let m = /^workspaces\/ws\/work-items\/([A-Z]+)-(\d+)\/$/.exec(path)
    if (m) {
      const p = projects.find((x) => x.identifier === m![1])!
      const row = items.find((i) => i.project === p.id && i.sequence_id === Number(m![2]))
      return row ? Response.json(row) : new Response("", { status: 404 })
    }
    m =
      /^workspaces\/ws\/projects\/([\w-]+)\/(states|labels|work-items)\/(?:([\w-]+)\/)?(?:(comments|links)\/)?$/.exec(
        path,
      )
    if (!m) return new Response("", { status: 404 })
    const [, project, kind, id, sub] = m
    if (kind === "states") return page(states)
    if (kind === "labels") {
      if (method === "POST") {
        const l = { id: "l" + labels.length, name: body.name }
        labels.push(l)
        return Response.json(l)
      }
      return page(labels)
    }
    if (method !== "GET") writes.push(method + " " + project + " " + (sub ?? kind))
    if (!id) {
      if (method === "POST") {
        if (failCreate-- > 0) {
          // The item lands but the acknowledgement is lost.
          items.push(newRow(project, body))
          return new Response("", { status: 502 })
        }
        const row = newRow(project, body)
        items.push(row)
        return Response.json(row)
      }
      return page(items.filter((i) => i.project === project))
    }
    const row = items.find((i) => i.id === id)!
    if (sub) {
      const store = sub === "comments" ? comments : links
      const list = store.get(id) ?? []
      store.set(id, list)
      if (method === "POST") {
        const c = { id: sub + list.length, created_at: new Date().toISOString(), created_by: BOT, ...body }
        list.push(c)
        return Response.json(c)
      }
      return page(list)
    }
    if (method === "PATCH") Object.assign(row, body, { updated_at: new Date().toISOString() })
    return Response.json(row)
  }
  function newRow(project: string, body: Record<string, unknown>): Row {
    const n = items.filter((i) => i.project === project).length + 1
    return {
      id: "item" + items.length,
      project,
      sequence_id: n,
      created_at: new Date(Date.UTC(2026, 11, 1, 0, n)).toISOString(),
      updated_at: new Date().toISOString(),
      assignees: [],
      labels: [],
      ...body,
    }
  }
  const ws = new PlaneWorkspace({
    api: new Http("http://127.0.0.1:9/api/v1", undefined, fetcher),
    workspace: "ws",
    writable: (p) => p.id === P,
    backoff: [0, 0],
    pace: 0,
  })
  return {
    ws,
    items,
    comments,
    links,
    writes,
    states,
    lost: () => (failCreate = 1),
    project: { id: P, identifier: "ALAB", name: "Attaché Lab" },
  }
}
const sig = () => AbortSignal.timeout(5000)
const task = (title: string, extra = {}) => ({
  title,
  goal: "Find the answer to this question from official sources.",
  done: "A grounded answer with links in the Plane comment.",
  ...extra,
})

test("intake files the assistant's item with the request block, then dedupes by source and title", async () => {
  const f = fakePlane()
  const q = { ws: f.ws, project: f.project, web: "https://plane.example" }
  const r = await queueTask(
    q,
    task("Answer: which Wi-Fi does it use?", {
      sourceKey: "discord:1",
      request: { quote: "does it do 6 GHz?", source: "Discord DM", at: "2026-12-14" },
    }),
    sig(),
  )
  assert.equal(r.status, "created")
  const row = f.items[0]
  assert.deepEqual(row.assignees, [BOT])
  assert.equal(row.state, "s0")
  assert.deepEqual(quotedRequest(String(row.description_html)), {
    quote: "does it do 6 GHz?",
    source: "Discord DM",
    at: "2026-12-14",
  })
  assert.equal(
    (await queueTask(q, task("Something else entirely", { sourceKey: "discord:1" }), sig())).status,
    "duplicate",
  )
  assert.equal((await queueTask(q, task("answer — which wi-fi does it use"), sig())).status, "duplicate")
})

test("intake refuses unquoted server work and protected organisations, and caps the queue at 15", async (t) => {
  const f = fakePlane()
  const q = { ws: f.ws, project: f.project, web: "https://plane.example" }
  configureIntake({ protected: ["Example Corp"], serverWords: ["nimbus"] })
  t.after(() => configureIntake())
  assert.equal(serverWork("Restart the Plex container on the home server"), true)
  // An installation's own host names count as server vocabulary.
  assert.equal(serverWork("Reboot nimbus tonight"), true)
  assert.equal(
    serverWork("Reboot nimbus tonight", { protected: [], serverWords: [], serverLabel: "server-work" }),
    false,
  )
  assert.equal(serverWork("Request the movie Dune Part Two"), false)
  assert.equal(serverWork("Compare three label printers for the garage"), false)
  const server = await queueTask(q, task("Restart the Plex container on the home server"), sig())
  assert.equal(server.status, "refused")
  const quoted = await queueTask(
    q,
    task("Restart the Plex container on the home server", {
      request: { quote: "please restart plex on the home server", source: "Discord DM", at: "2026-12-14" },
    }),
    sig(),
  )
  assert.equal(quoted.status, "created")
  assert.equal((await queueTask(q, task("Fix the Example Corp deploy pipeline"), sig())).status, "refused")
  for (let i = 1; i < maxOpen; i++) await queueTask(q, task("Research topic number " + i), sig())
  assert.deepEqual(await queueTask(q, task("One more research topic"), sig()), {
    status: "queue_full",
    open: 15,
  })
})

test("a lost create acknowledgement is recovered by source key, not filed twice", async () => {
  const f = fakePlane()
  f.lost()
  const q = { ws: f.ws, project: f.project, web: "https://plane.example" }
  const r = await queueTask(q, task("Answer a question", { sourceKey: "lens:9" }), sig())
  assert.equal(r.status, "created")
  assert.equal(f.items.length, 1)
})

test("writes outside the admitted project are refused before any request", async () => {
  const f = fakePlane()
  const other = { id: OTHER, identifier: "DEMO", name: "Demo Ops" }
  await assert.rejects(f.ws.create(other, { name: "x" }, sig()), (e: Fault) => e.code === "auth")
  assert.equal(f.writes.length, 0)
})

function worker(
  f: ReturnType<typeof fakePlane>,
  execute: () => Promise<Outcome>,
  now = { t: Date.UTC(2026, 11, 14) },
) {
  const dir = mkdtempSync(join(tmpdir(), "attache-plane-worker-"))
  const w = new PlaneWorker({
    ws: f.ws,
    projects: [f.project],
    web: "https://plane.example",
    stateFile: join(dir, "state.json"),
    execute,
    now: () => now.t,
  })
  return { w, now, done: () => rmSync(dir, { recursive: true, force: true }) }
}

test("pacing: 24 hours per open item, clamped from 15 minutes to a week", () => {
  assert.equal(workInterval(0), 7 * 24 * 60 * minute)
  assert.equal(workInterval(4), 6 * 60 * minute)
  assert.equal(workInterval(200), 15 * minute)
  assert.equal(retryDelay(1), 15 * minute)
  assert.equal(retryDelay(10), 6 * 60 * minute)
})

test("the worker resumes In Progress first, claims, comments with links and closes with readback", async () => {
  const f = fakePlane()
  const q = { ws: f.ws, project: f.project, web: "https://plane.example" }
  await queueTask(q, task("Low item", { priority: "low" }), sig())
  await queueTask(q, task("Urgent item", { priority: "urgent" }), sig())
  await queueTask(q, task("Resumed item", { priority: "low" }), sig())
  f.items[2].state = "s1"
  const seen: string[] = []
  const { w, now, done } = worker(f, async () => {
    seen.push("run")
    return {
      state: "Done",
      comment: "Bottom line first. [Source](https://example.com/a)",
      artifacts: [{ title: "Comparison", url: "https://x.here.now/", verified: true }],
    }
  })
  try {
    const first = await w.tick(sig())
    assert.equal(first.status, "dispatched")
    assert.equal(first.status === "dispatched" && first.key, "ALAB-3")
    assert.equal(f.items[2].state, "s2")
    const c = f.comments.get(f.items[2].id)!
    assert.equal(c.length, 1)
    assert.match(String(c[0].comment_html), /x\.here\.now/)
    assert.equal(c[0].external_source, "attache-worker")
    assert.equal(f.links.get(f.items[2].id)!.length, 1)
    // Two open items left: twelve hours between dispatches.
    assert.equal((await w.tick(sig())).status, "workload_cooldown")
    now.t += 12 * 60 * minute
    const second = await w.tick(sig())
    assert.equal(second.status === "dispatched" && second.key, "ALAB-2")
    // Claimed from Backlog: the claim went through In Progress before Done.
    assert.equal(f.items[1].state, "s2")
  } finally {
    done()
  }
})

test("a transient failure retries with backoff, then fails with an honest comment", async () => {
  const f = fakePlane()
  await queueTask({ ws: f.ws, project: f.project, web: "https://p" }, task("Flaky item"), sig())
  const { w, now, done } = worker(f, async () => {
    throw new Fault("unavailable", "search proxy down")
  })
  try {
    const a = await w.tick(sig(), true)
    assert.equal(a.status === "dispatched" && a.final, "retry")
    assert.equal(f.items[0].state, "s1")
    assert.equal((await w.tick(sig(), true)).status, "no_eligible_work")
    now.t += 16 * minute
    await w.tick(sig(), true)
    now.t += 31 * minute
    const c = await w.tick(sig(), true)
    assert.equal(c.status === "dispatched" && c.final, "Failed")
    assert.equal(f.items[0].state, "s5")
    assert.match(planeText(String(f.comments.get(f.items[0].id)![0].comment_html)), /3 attempts/)
  } finally {
    done()
  }
})

test("server work without the owner's quote goes to the owner unexecuted", async () => {
  const f = fakePlane()
  f.items.push({
    id: "srv",
    project: P,
    sequence_id: 1,
    name: "Restart the Plex container on the home server",
    state: "s0",
    assignees: [BOT],
    labels: [],
    created_at: "2026-12-01T00:00:00Z",
    description_html: "<p>Plex is slow</p>",
  })
  let ran = 0
  const { w, done } = worker(f, async () => {
    ran++
    return { state: "Done", comment: "done", artifacts: [] }
  })
  try {
    const r = await w.tick(sig(), true)
    assert.equal(r.status === "dispatched" && r.final, "Needs owner")
    assert.equal(ran, 0)
    assert.equal(f.items[0].state, "s4")
    assert.match(planeText(String(f.comments.get("srv")![0].comment_html)), /quoted request/)
  } finally {
    done()
  }
})

test("an unverified deliverable is never closed as Done", async () => {
  const f = fakePlane()
  await queueTask({ ws: f.ws, project: f.project, web: "https://p" }, task("Make a comparison"), sig())
  const { w, done } = worker(f, async () => ({
    state: "Done",
    comment: "Here it is.",
    artifacts: [{ title: "Page", url: "https://x.here.now/", verified: false }],
  }))
  try {
    const r = await w.tick(sig(), true)
    assert.equal(r.status === "dispatched" && r.final, "Failed")
    assert.equal(f.links.get(f.items[0].id), undefined)
  } finally {
    done()
  }
})

test("planeHtml and planeText round-trip paragraphs, lists and links", () => {
  const h = planeHtml("Bottom line.\n\n- one\n- two\n\nSee [docs](https://example.com/x?a=1&b=2).")
  assert.match(h, /<ul><li>one<\/li><li>two<\/li><\/ul>/)
  assert.match(h, /<a href="https:\/\/example.com\/x\?a=1&amp;b=2">docs<\/a>/)
  assert.match(planeText(h), /Bottom line\.\n- one\n- two/)
})

test("the protected-organisation boundary ignores Plane links, whose workspace slug may name one", async () => {
  const { hardBoundary, defaultIntakePolicy } = await import("../src/work/plane-intake.ts")
  const policy = { ...defaultIntakePolicy, protected: ["Contoso"] }
  assert.equal(hardBoundary("See https://plane.example/contoso-ops/projects/x/issues/y", policy), false)
  assert.equal(hardBoundary("Draft a proposal for Contoso", policy), true)
  // With nothing configured, no organisation is protected.
  assert.equal(hardBoundary("Draft a proposal for Contoso", defaultIntakePolicy), false)
})

test("a protected organisation's item goes to the owner unexecuted", async (t) => {
  configureIntake({ protected: ["Contoso"] })
  t.after(() => configureIntake())
  const f = fakePlane()
  f.items.push({
    id: "org",
    project: P,
    sequence_id: 1,
    name: "Update the Contoso billing export",
    state: "s0",
    assignees: [BOT],
    labels: [],
    created_at: "2026-12-01T00:00:00Z",
    description_html: "<p>Their export broke</p>",
  })
  let ran = 0
  const { w, done } = worker(f, async () => {
    ran++
    return { state: "Done", comment: "done", artifacts: [] }
  })
  try {
    const r = await w.tick(sig(), true)
    assert.equal(r.status === "dispatched" && r.final, "Needs owner")
    assert.equal(ran, 0)
    assert.equal(f.items[0].state, "s4")
  } finally {
    done()
  }
})
