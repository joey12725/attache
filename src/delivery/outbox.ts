import type { Delivery, Message, Origin, Media, Transport, Observed } from "../core/types.ts"
import type { Store } from "../core/store.ts"
import { destination, isVoice } from "../core/inbox.ts"
import { bounded, failure, key, Mutex, requireThat, sensitive, sha } from "../core/util.ts"
import { clean, splitChat } from "./render.ts"

export type Letter = {
  message: Message
  attempts: number
  state: "ready" | "sending" | "unknown" | "delivered" | "failed" | "stale"
  receipt?: Delivery
  reason?: string
  trimmed?: boolean
}
export type Publication = {
  ref: string
  revision: number
  origin: Origin
  text: string
  media?: Media[]
  kind?: Message["kind"]
  literals?: string[]
  edition?: string
}
export function matchesReceipt(m: Message, receipt: Delivery) {
  return (
    receipt.id === m.id &&
    receipt.ref === destination(m.origin) &&
    !!receipt.remote &&
    receipt.textDigest === sha(m.text) &&
    receipt.media.length === m.media.length &&
    receipt.media.every((file) => !!file.id) &&
    receipt.media
      .map((x) => x.digest)
      .sort()
      .join() ===
      m.media
        .map((x) => x.digest)
        .sort()
        .join()
  )
}
export function groupFor(p: Pick<Message, "ref" | "revision" | "origin" | "kind" | "edition">) {
  return key(p.ref, p.revision, destination(p.origin), p.kind, ...(p.edition ? [p.edition] : []))
}

export class Outbox {
  store: Store
  transport: Transport
  locks = new Mutex()
  constructor(store: Store, transport: Transport) {
    this.store = store
    this.transport = transport
  }
  stage(p: Publication) {
    const kind = p.kind ?? "answer"
    const group = groupFor({ ...p, kind })
    const text = clean(p.text, p.literals)
    requireThat(
      p.origin.audience !== "external" && p.origin.audience !== "internal" && !sensitive(text),
      "auth",
    )
    requireThat(text.length || p.media?.length)
    const parts = p.origin.surface === "discord" && text ? splitChat(text) : [text]
    return this.store.tx(() => {
      for (const [part, content] of parts.entries()) {
        const id = key(group, part)
        const message: Message = {
          id,
          ref: p.ref,
          revision: p.revision,
          origin: p.origin,
          text: content,
          part,
          kind,
          edition: p.edition,
          media: part === 0 ? (p.media ?? []) : [],
        }
        const prior = this.store.get<Letter>("outbox", id)
        if (prior)
          requireThat(key(prior.message) === key(message), "conflict", "Changed content needs a new revision")
        else {
          this.store.add("outbox", id, { message, attempts: 0, state: "ready" }, { group, status: "ready" })
          if (this.store.get("run", p.ref)) this.store.add("letter-index", id, group, { group: p.ref })
        }
      }
      return group
    })
  }
  save(letter: Letter) {
    this.store.put("outbox", letter.message.id, letter, {
      group: groupFor(letter.message),
      status: letter.state,
    })
  }
  letters(group: string) {
    return this.store.rows<Letter>("outbox", { group }).map((x) => x.data)
  }
  verified(group: string) {
    const letters = this.letters(group)
    return (
      letters.length > 0 &&
      letters.every(
        (x) =>
          x.state === "delivered" &&
          x.receipt &&
          (x.trimmed
            ? !!x.receipt.textDigest &&
              x.receipt.id === x.message.id &&
              x.receipt.ref === destination(x.message.origin)
            : matchesReceipt(x.message, x.receipt)),
      )
    )
  }
  async inspect(m: Message): Promise<Observed<Delivery>> {
    try {
      return await bounded(5_000, (s) => this.transport.inspect(m, s))
    } catch {
      return "unknown"
    }
  }
  async flush(group: string, eligible: (m: Message) => boolean) {
    return this.locks.with(group, async () => {
      for (const letter of this.letters(group)) {
        const m = letter.message
        if (letter.state === "delivered") continue
        if (letter.state === "failed" || letter.state === "stale") return letter.state
        let observed: Observed<Delivery> = letter.attempts ? await this.inspect(m) : "absent"
        if (observed === "absent") {
          if (!eligible(m)) {
            letter.state = "stale"
            this.save(letter)
            return letter.state
          }
          if (letter.attempts >= 3 || m.media.some((a) => a.expiresAt <= this.store.clock.now())) {
            letter.state = "failed"
            letter.reason = "No confirmed delivery or attachment expired"
            this.save(letter)
            return letter.state
          }
          letter.attempts++
          letter.state = "sending"
          this.save(letter)
          try {
            await bounded(isVoice(m.origin.surface) ? 30_000 : 8_000, (s) =>
              this.transport.send(
                m,
                s,
                () => eligible(m) && m.media.every((a) => a.expiresAt > this.store.clock.now()),
              ),
            )
          } catch (e) {
            if (failure(e) === "expired" && !eligible(m) && (await this.inspect(m)) === "absent") {
              letter.state = "stale"
              this.save(letter)
              return letter.state
            }
            if (isVoice(m.origin.surface) && failure(e) === "cancelled") {
              letter.state = "failed"
              letter.reason = "Playback interrupted"
              this.save(letter)
              return letter.state
            }
            if (isVoice(m.origin.surface) && failure(e) === "partial") {
              letter.state = "failed"
              letter.reason = "Speech unverified"
              this.save(letter)
              return letter.state
            }
            letter.state = "unknown"
            this.save(letter)
            return letter.state
          }
          observed = await this.inspect(m)
        }
        if (observed === "unknown" || observed === "absent") {
          letter.state = observed === "unknown" ? "unknown" : "ready"
          this.save(letter)
          return letter.state
        }
        if (!matchesReceipt(m, observed)) {
          letter.reason = "Remote text, destination or attachments did not match"
          letter.state = "failed"
          this.save(letter)
          return letter.state
        }
        this.store.tx(() => {
          letter.receipt = observed
          letter.state = "delivered"
          this.save(letter)
          const ref = key(
            m.origin.principal,
            m.origin.surface,
            m.origin.venue,
            m.origin.thread,
            observed.remote,
          )
          this.store.put("sent-message", ref, m.ref)
          this.store.put("sent-detail", ref, {
            run: m.ref,
            revision: m.revision,
            kind: m.kind,
            edition: m.edition,
          })
          this.store.metric(m.ref, "delivered", {
            part: m.part,
            revision: m.revision,
            surface: m.origin.surface,
          })
        })
      }
      return this.verified(group) ? "delivered" : "unknown"
    })
  }
}
