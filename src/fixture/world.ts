import { samplePage } from "./day-page.ts"
import { localPatch } from "./build.ts"
import { destination } from "../core/inbox.ts"
import type {
  Artifact,
  Board,
  Child,
  Delivery,
  Input,
  Issue,
  Message,
  Projection,
  Run,
  Runner,
  Transport,
  WorkerBrief,
} from "../core/types.ts"
import { Store } from "../core/store.ts"
import { Fault, key, requireThat, sha, token, type Clock } from "../core/util.ts"
import { verifyDevice, type DeviceState, type HomePort, type Room } from "../surfaces/home.ts"
import type { Operation, Proof } from "../work/authority.ts"

export class FixtureTransport implements Transport {
  db: Store
  disconnect = 0
  unavailable = false
  drop = 0
  omitMedia = false
  sends = 0
  onSend?: (m: Message) => void
  constructor(db: Store) {
    this.db = db
  }
  messages(ref?: string) {
    return this.db
      .rows<{ message: Message; delivery: Delivery }>("delivered", { group: ref })
      .map((x) => x.data.message)
  }
  async send(m: Message) {
    this.sends++
    if (this.drop > 0) {
      this.drop--
      return
    }
    const d: Delivery = {
      remote: token(),
      id: m.id,
      ref: destination(m.origin),
      textDigest: sha(m.text),
      media: this.omitMedia ? [] : m.media.map((a) => ({ digest: a.digest, id: token() })),
      at: this.db.clock.now(),
    }
    this.db.add("delivered", m.id, { message: m, delivery: d }, { group: m.ref })
    this.onSend?.(m)
    if (this.disconnect > 0) {
      this.disconnect--
      throw new Fault("unknown")
    }
  }
  async inspect(m: Message) {
    if (this.unavailable) return "unknown" as const
    return this.db.get<{ delivery: Delivery }>("delivered", m.id)?.delivery ?? ("absent" as const)
  }
}
export class FixtureBoard implements Board {
  db: Store
  loseAck = 0
  offline = false
  creates = 0
  constructor(db: Store) {
    this.db = db
  }
  items() {
    return this.db.rows<{ issue: Issue; projection: Projection }>("issues").map((x) => x.data)
  }
  async lookup(request: string) {
    if (this.offline) return "unknown" as const
    return this.db.get<{ issue: Issue }>("issues", request)?.issue ?? ("absent" as const)
  }
  async upsert(p: Projection, previous: Issue | undefined) {
    if (this.offline) throw new Fault("unavailable")
    const existing = await this.lookup(p.request)
    requireThat(
      existing === "absent"
        ? !previous
        : typeof existing !== "string" && previous?.id === existing.id && existing.revision <= p.revision,
      "conflict",
    )
    if (!previous) this.creates++
    const name = previous?.key ?? "LAB-" + (this.items().length + 1)
    const issue: Issue = {
      request: p.request,
      id: previous?.id ?? token(),
      key: name,
      url: "https://fixture.invalid/lab/browse/" + name + "/",
      revision: p.revision,
      version: p.version,
    }
    this.db.put("issues", p.request, { issue, projection: p })
    if (this.loseAck > 0) {
      this.loseAck--
      throw new Fault("unknown")
    }
  }
}
export class FixtureHome implements HomePort {
  db: Store
  writes = 0
  failPlayback = false
  rooms: Room[] = ["Bedroom", "Living room", "Kitchen"].map((name) => {
    const id = name.toLowerCase().replaceAll(" ", "_")
    return {
      name,
      lights: [id + "_lamp", id + "_ceiling"],
      tv: id + "_tv",
      player: id + "_speaker",
      dinner: id + "_scene",
      playlist: "Evening mix",
      mixes: [
        { name: "Evening walk", id: "lab:evening-walk" },
        { name: "Sunday jazz", id: "lab:sunday-jazz" },
      ],
    }
  })
  onChange?: (target: string) => void
  constructor(db: Store) {
    this.db = db
    for (const room of this.rooms) {
      for (const id of [...room.lights, room.tv!, room.player!, room.dinner!]) {
        this.db.add("devices", id, {
          on: true,
          volume: 0.4,
          position: 40,
          playing: id === room.player,
          at: db.clock.now(),
          paused: false,
          muted: false,
          title: id === room.tv ? "A Field Guide to Color" : id === room.player ? "Morning Light" : undefined,
          artist: id === room.player ? "Summer Days" : undefined,
        })
      }
    }
  }
  async read(id: string) {
    const state = this.db.get<DeviceState>("devices", id)
    requireThat(state, "missing-capability")
    return state
  }
  async commit(id: string, op: Operation) {
    if (this.db.get("device-write", id)) return
    const before = await this.read(op.target)
    const state = { ...before, at: this.db.clock.now() }
    switch (op.action) {
      case "light":
      case "tv":
        state.on = Boolean(op.args.on)
        break
      case "volume":
        state.volume = Number(op.args.volume)
        break
      case "pause":
        state.playing = false
        state.paused = true
        break
      case "mute":
      case "unmute":
        state.muted = op.action === "mute"
        break
      case "skip":
      case "previous":
        if (!this.failPlayback) {
          const demo = ["Morning Light", "Evening Star", "Lake at Dawn"]
          state.title =
            demo[
              (demo.indexOf(state.title ?? "") + (op.action === "skip" ? 1 : 2) + demo.length) % demo.length
            ]
          state.position = 1
        }
        break
      case "resume":
        if (!this.failPlayback) {
          state.playing = true
          state.paused = false
          state.position = (state.position ?? 0) + 1
        }
        break
      case "scene":
        state.scene = String(op.args.scene)
        break
      case "play":
        state.on = true
        state.playing = true
        state.paused = false
        state.playlist = String(op.args.playlist)
        if (!this.failPlayback) state.position = (state.position ?? 0) + 1
        break
      default:
        throw new Fault("missing-capability")
    }
    this.db.tx(() => {
      this.db.put("devices", op.target, state)
      this.db.add("device-write", id, before)
    })
    this.writes++
    this.onChange?.(op.target)
  }
  async reconcile(id: string, op: Operation) {
    const proof = this.db.get<Proof>("device-receipt", id)
    if (proof) return proof
    const before = this.db.get<DeviceState>("device-write", id)
    if (!before) return "absent" as const
    const snapshot = await this.read(op.target)
    const sample = ["skip", "previous"].includes(op.action) ? { ...snapshot, position: 0 } : before
    const result = verifyDevice(id, op, sample, snapshot)
    if (result !== "unknown") this.db.add("device-receipt", id, result)
    return result
  }
}

export type FixtureBrief = WorkerBrief & { request: string }
export class FixtureRunner implements Runner {
  db: Store
  starts = 0
  automatic = false
  reviewHook?: (artifact: Artifact, run: Run) => Promise<boolean>
  constructor(db: Store) {
    this.db = db
  }
  async start(id: string, brief: FixtureBrief) {
    const child: Child = {
      id: token(),
      key: id,
      owner: brief.request,
      at: this.db.clock.now(),
      state: "running",
      progress: "Inputs checked",
    }
    if (this.db.add("workers", id, child)) {
      this.starts++
      this.db.add("brief", id, brief)
    }
    if (this.automatic) this.complete(id)
  }
  async read(id: string) {
    return this.db.get<Child>("workers", id) ?? ("absent" as const)
  }
  change(id: string, data: Partial<Child>) {
    const child = this.db.get<Child>("workers", id)
    requireThat(child, "conflict")
    this.db.put("workers", id, {
      ...child,
      ...data,
      instance: data.instance ?? (data.state ? token() : child.instance),
      at: this.db.clock.now(),
    })
  }
  complete(id: string) {
    const brief = this.db.get<FixtureBrief>("brief", id)!
    const page = /\b(?:site|website|page)\b/i.test(brief.ownerGoal)
    const known = Date.parse(brief.inputRefs[0]?.knownAt ?? "")
    const content = page
      ? samplePage(brief, Number.isFinite(known) ? known : this.db.clock.now())
      : localPatch()
    const digest = sha(content)
    const url = "https://fixture.invalid/result/" + id
    this.db.put("artifacts", url, content)
    const summary = page
      ? (brief.ownerGoal.match(/\b(?:mon|tues|wednes|thurs|fri|satur|sun)day\b/gi)?.at(-1) ?? "Weekend") +
        " options"
      : "Local fixture result"
    this.change(id, {
      state: "complete",
      progress: "Artifact ready",
      artifact: { summary, kind: page ? "page" : "build", url, digest, revision: brief.revision },
    })
  }
  async control(
    id: string,
    op: "answer" | "settle" | "cancel" | "revise",
    _s: AbortSignal,
    detail?: string,
    expected?: string,
  ) {
    if (expected) requireThat(this.db.get<Child>("workers", id)?.instance === expected, "conflict")
    this.db.put("worker-op", key(id, op), { op, detail })
    this.change(id, {
      state: op === "settle" ? "settled" : op === "cancel" ? "cancelled" : "running",
      progress: op,
    })
  }
  async review(a: Artifact, r: Run) {
    const content = this.db.get<string>("artifacts", a.url)
    const ok =
      !!content &&
      sha(content) === a.digest &&
      a.revision === r.revision &&
      (a.kind !== "page" || (content.includes("<main>") && content.includes("<button"))) &&
      (!this.reviewHook || (await this.reviewHook(a, r)))
    return {
      ok,
      proof: ok ? key(a.url, a.digest, r.current) : "",
      defect: ok ? undefined : "The artifact failed readback.",
    }
  }
}
export class World {
  db: Store
  board: FixtureBoard
  runner: FixtureRunner
  transport: FixtureTransport
  home: FixtureHome
  constructor(clock: Clock, path = ":memory:") {
    this.db = new Store(path, clock)
    this.board = new FixtureBoard(this.db)
    this.runner = new FixtureRunner(this.db)
    this.transport = new FixtureTransport(this.db)
    this.home = new FixtureHome(this.db)
  }
  turn(text: string, extra: Partial<Input> = {}): Input {
    const id = token()
    return {
      actor: "fixture:owner",
      source: "discord",
      venue: "owner-dm",
      thread: "main",
      message: id,
      event: id,
      text,
      at: this.db.clock.now(),
      ...extra,
    }
  }
  close() {
    this.db.close()
  }
}
