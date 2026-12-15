import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { day, hour, key, requireThat, sensitive, sha, token } from "../core/util.ts"
import type { Media, Selection, Turn } from "../core/types.ts"
import type { Store } from "../core/store.ts"
import type { SourceRecord } from "../core/inbox.ts"

type FileInfo = {
  name: string
  type: string
  message: string
  revision: number
  actor: string
  expiry?: number
  bytes?: number
  digest?: string
}
type Entry = { media: Media; actor: string }
export class MediaVault {
  store: Store
  root: string
  constructor(store: Store, root: string) {
    this.store = store
    this.root = root
    mkdirSync(root, { recursive: true, mode: 0o700 })
  }
  put(bytes: Uint8Array, info: FileInfo) {
    requireThat(
      info.name && info.name.length <= 240 && !/[\x00-\x1f/\\]/.test(info.name) && !sensitive(info.name),
      "bad-input",
    )
    requireThat(
      /^[\w.+-]+\/[\w.+-]+$/.test(info.type) && bytes.length > 0 && bytes.length <= 500 * 1024 * 1024,
      "bad-input",
    )
    const digest = sha(bytes),
      ref = token()
    requireThat(
      (info.bytes === undefined || info.bytes === bytes.length) && (!info.digest || digest === info.digest),
      "partial",
    )
    const expiresAt = info.expiry ?? this.store.clock.now() + day
    requireThat(expiresAt > this.store.clock.now(), "expired")
    const media: Media = {
      digest,
      ref,
      bytes: bytes.length,
      expiresAt,
      name: info.name,
      type: info.type,
      message: info.message,
      revision: info.revision,
    }
    writeFileSync(join(this.root, ref), bytes, { mode: 0o600, flag: "wx" })
    try {
      this.store.add("media", ref, { media, actor: info.actor }, { group: info.actor, due: expiresAt })
    } catch (err) {
      rmSync(join(this.root, ref))
      throw err
    }
    return media
  }
  read(media: Media, actor: string) {
    const entry = this.store.get<Entry>("media", media.ref)
    requireThat(entry && entry.actor === actor && key(entry.media) === key(media), "auth")
    requireThat(media.expiresAt > this.store.clock.now(), "expired")
    const bytes = readFileSync(join(this.root, media.ref))
    requireThat(bytes.length === media.bytes && sha(bytes) === media.digest, "partial")
    return bytes
  }
  resolve(turn: Turn, depth = 6): Media[] {
    const seen = new Set<string>()
    let current: Turn | undefined = turn
    for (let i = 0; current && i < depth; i++) {
      const usable = current.media.filter((m) => {
        try {
          this.read(m, turn.actor)
          return true
        } catch {
          return false
        }
      })
      if (current.media.length || current.attachmentCount !== undefined) return usable
      const reply: Turn["reply"] = current.reply
      if (!reply) return []
      const id = key(turn.actor, turn.source, reply.venue, reply.thread, reply.message)
      if (seen.has(id)) return []
      seen.add(id)
      const message = this.store.get<{ event: string; revision: number }>("message", id)
      if (!message || (reply.revision !== undefined && reply.revision !== message.revision)) return []
      current = this.store.get<SourceRecord>("inbox", message.event)?.turn
      if (current?.actor !== turn.actor || current.audience !== turn.audience) return []
    }
    return []
  }
  expire() {
    for (const { id } of this.store.rows<Entry>("media", { due: this.store.clock.now() })) {
      rmSync(join(this.root, id), { force: true })
      this.store.remove("media", id)
    }
  }
}
export class Selections {
  store: Store
  constructor(store: Store) {
    this.store = store
  }
  show(actor: string, s: Selection) {
    const now = this.store.clock.now()
    requireThat(
      s.at <= now &&
        s.expires > now &&
        s.expires <= now + (s.kind === "view" ? 5 * 60_000 : hour) &&
        !sensitive(JSON.stringify(s)),
      "bad-input",
    )
    const id = key(actor, s.ref, s.device)
    const old = this.store.get<Selection>("selection", id)
    if (!old || old.revision < s.revision || (old.revision === s.revision && old.at < s.at))
      this.store.put("selection", id, s, { group: actor, due: s.expires })
  }
  withdraw(actor: string, device: string, source: string) {
    for (const { id, data } of this.store.rows<Selection>("selection", { group: actor }))
      if (data.device === device && data.source === source) this.store.remove("selection", id)
  }
  resolve(
    actor: string,
    options: { ref?: string; device?: string; kind?: Selection["kind"]; revision?: number } = {},
  ) {
    const rows = this.store
      .rows<Selection>("selection", { group: actor })
      .map((x) => x.data)
      .filter(
        (s) =>
          s.expires > this.store.clock.now() &&
          (!options.ref || s.ref === options.ref) &&
          (!options.kind || s.kind === options.kind) &&
          (!options.revision || s.revision === options.revision) &&
          (s.kind !== "view" || options.device === s.device),
      )
      .sort((a, b) => b.at - a.at || b.revision - a.revision)
    if (!rows.length) return
    const best = rows[0]
    if (rows.some((x) => x.ref !== best.ref && x.at === best.at)) return
    return best
  }
}
