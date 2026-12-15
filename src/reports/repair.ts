import { day, instant, key, offsetDate, requireThat } from "../core/util.ts"
import type { Runtime } from "../core/runtime.ts"
import type { Run } from "../core/types.ts"
import { sections, type Compiled, type Section } from "./compiler.ts"
import type { DeliveryStatus } from "./output.ts"

// A repeated gap is an operations item for the assistant. Neither the missing
// story nor a worker's success claim is evidence that coverage came back.
export class ReportRepairs {
  runtime: Runtime
  constructor(runtime: Runtime) {
    this.runtime = runtime
  }
  open = async (section: Section, first: string, ref: string) => {
    const { store, plane, inbox, settings } = this.runtime
    const now = store.clock.now()
    const existing = inbox.get(ref)
    if (existing) {
      requireThat(
        existing.intent === "repair" &&
          existing.payload?.section === section &&
          existing.payload?.first === first,
        "conflict",
      )
      return
    }
    const run: Run = {
      id: ref,
      revision: 1,
      generation: 0,
      attempt: 0,
      session: key("repair", ref),
      focus: key("repair", section),
      source: ref,
      current: ref,
      intent: "repair",
      state: "waiting",
      created: now,
      updated: now,
      media: [],
      text: "Restore morning coverage for " + sections[section] + ". Degraded since " + first + ".",
      progress: "Two consecutive editions had a source gap.",
      remaining: "Verify this section in a fresh, delivered edition.",
      payload: { section, first },
      due: Math.max(
        now + day / 6,
        instant(offsetDate(first, 2), settings.morning.send, settings.profile.timeZone),
      ),
      origin: {
        principal: settings.profile.principalRef,
        installation: settings.installation,
        surface: "scheduled",
        venue: "morning",
        message: first,
        audience: "internal",
      },
    }
    store.tx(() => {
      inbox.save(run)
      plane.stage(run)
    })
    // The independent Plane lane reconciles this projection without holding
    // the alarm, delivery or a healthy report section open.
  }
  close = async (section: Section, ref: string, report: Compiled, status: DeliveryStatus) => {
    const { store, inbox, plane, retention } = this.runtime
    const run = inbox.get(ref)
    if (!run || run.state === "cancelled") return
    requireThat(
      run.intent === "repair" && run.payload?.section === section && run.origin.audience === "internal",
      "auth",
    )
    if (run.state === "done") return
    const facts = report.items.filter((i) => i.section === section)
    requireThat(
      run.payload?.first &&
        report.date > String(run.payload.first) &&
        report.sections[section] === "present" &&
        facts.length &&
        (status.dm || status.playing) &&
        status.id === report.id &&
        status.artifact &&
        status.markdown &&
        status.memory &&
        !status.linkGaps,
      "partial",
    )
    run.state = "done"
    run.updated = store.clock.now()
    run.due = undefined
    run.progress = "Verified " + sections[section] + " in the " + report.date + " edition."
    run.remaining = ""
    run.proof = key(
      report.id,
      facts.map((x) => x.factHash),
      status.dm,
      status.playing,
      status.artifact,
      status.memory,
    )
    store.tx(() => {
      inbox.save(run)
      plane.stage(run)
      retention.finish(run)
    })
  }
}
