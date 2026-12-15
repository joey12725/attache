import { DatabaseSync, backup } from "node:sqlite"
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs"
import { dirname } from "node:path"
import { day, requireThat, token, wallClock, type Clock } from "./util.ts"

// Only operational state and pending projections belong here. Each bucket has a
// domain-specific key. Row IDs give the original durable acceptance order even
// when the current status, deadline or payload changes.
export type Index = { status?: string; group?: string; due?: number }
export type Row<T> = {
  id: string
  data: T
  seq: number
  status: string
  group: string
  due: number | null
  updated: number
}
const schema = [
  "CREATE TABLE checkpoint (seq INTEGER PRIMARY KEY AUTOINCREMENT, bucket TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL CHECK(json_valid(data)), status TEXT NOT NULL, scope TEXT NOT NULL, due INTEGER, updated INTEGER NOT NULL, UNIQUE(bucket,id)) STRICT",
  "CREATE INDEX pending ON checkpoint(bucket,status,due)",
  "CREATE INDEX by_scope ON checkpoint(bucket,scope,seq)",
  "CREATE INDEX age ON checkpoint(bucket,updated)",
]

export class Store {
  db: DatabaseSync
  clock: Clock
  path: string
  cache = new Map<string, ReturnType<DatabaseSync["prepare"]>>()
  constructor(path = ":memory:", clock: Clock = wallClock) {
    this.path = path
    this.clock = clock
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(path)
    if (path !== ":memory:") chmodSync(path, 0o600)
    this.db.exec(
      "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON",
    )
    this.tx(() => {
      const version = Number(this.db.prepare("PRAGMA user_version").get()!.user_version)
      requireThat(version <= 1, "conflict", "Newer schema. Restore a compatible snapshot.")
      if (version === 0) {
        for (const sql of schema) this.db.exec(sql)
        this.db.exec("PRAGMA user_version=1")
      }
    })
  }
  sql(query: string) {
    let stmt = this.cache.get(query)
    if (!stmt) {
      stmt = this.db.prepare(query)
      this.cache.set(query, stmt)
    }
    return stmt
  }
  tx<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn()
    this.db.exec("BEGIN IMMEDIATE")
    try {
      const result = fn()
      requireThat(!(result instanceof Promise), "conflict", "No asynchronous work in a transaction")
      this.db.exec("COMMIT")
      return result
    } catch (e) {
      this.db.exec("ROLLBACK")
      throw e
    }
  }
  put(bucket: string, id: string, value: unknown, index: Index = {}, insertOnly = false) {
    const upsert = insertOnly
      ? "NOTHING"
      : "UPDATE SET data=excluded.data,status=excluded.status,scope=excluded.scope,due=excluded.due,updated=excluded.updated"
    return (
      this.sql(
        "INSERT INTO checkpoint(bucket,id,data,status,scope,due,updated) VALUES(?,?,?,?,?,?,?) ON CONFLICT(bucket,id) DO " +
          upsert,
      ).run(
        bucket,
        id,
        JSON.stringify(value),
        index.status ?? "",
        index.group ?? "",
        index.due ?? null,
        this.clock.now(),
      ).changes === 1
    )
  }
  add(bucket: string, id: string, value: unknown, index?: Index) {
    return this.put(bucket, id, value, index, true)
  }
  get<T>(bucket: string, id: string): T | undefined {
    const row = this.sql("SELECT data FROM checkpoint WHERE bucket=? AND id=?").get(bucket, id)
    return row ? JSON.parse(String(row.data)) : undefined
  }
  rows<T>(
    bucket: string,
    filter: Index & { limit?: number; newest?: boolean; after?: number } = {},
  ): Row<T>[] {
    const args: (string | number)[] = [bucket]
    let sql = 'SELECT seq,id,data,status,scope AS "group",due,updated FROM checkpoint WHERE bucket=?'
    for (const [clause, v] of [
      ["scope=?", filter.group],
      ["status=?", filter.status],
      ["due<=?", filter.due],
      ["seq>?", filter.after],
    ] as const) {
      if (v === undefined) continue
      sql += " AND " + clause
      args.push(v)
    }
    sql += filter.newest ? " ORDER BY seq DESC" : " ORDER BY seq"
    if (filter.limit !== undefined) {
      sql += " LIMIT ?"
      args.push(filter.limit)
    }
    return this.sql(sql)
      .all(...args)
      .map((row) => ({ ...row, data: JSON.parse(String(row.data)) }) as Row<T>)
  }
  remove(bucket: string, id: string) {
    return this.sql("DELETE FROM checkpoint WHERE bucket=? AND id=?").run(bucket, id).changes === 1
  }
  expire(bucket: string, at = this.clock.now()) {
    // These checkpoints are also the read-only reconciliation handles for
    // ambiguous writes. A wall-clock TTL cannot settle a remote operation.
    if (["print-job", "task-submit", "library-submitted", "calendar-submit"].includes(bucket)) {
      return this.sql(
        "DELETE FROM checkpoint AS c WHERE bucket=? AND due<=? AND NOT EXISTS (SELECT 1 FROM checkpoint AS e WHERE e.bucket='effect' AND e.id=c.id AND e.status IN ('submitted','ambiguous'))",
      ).run(bucket, at).changes
    }
    return this.sql("DELETE FROM checkpoint WHERE bucket=? AND due<=?").run(bucket, at).changes
  }
  maintain() {
    for (const kind of [
      "event-arrival",
      "outing",
      "outing-checked",
      "outing-wait",
      "outing-owner",
      "watch-choice",
      "itinerary-version",
      "read-version",
      "radar-option",
      "hours-answer",
      "guest-check",
      "room-choice",
      "wave-backup",
      "decision-source",
      "decision-answer",
      "goodnight-slot",
      "attention-uncertain",
      "attention-choice",
      "ask-ended",
      "print-answer",
      "print-form",
      "print-once",
      "print-job",
      "task-submit",
      "task-cache",
      "list-submit",
      "task-view",
      "task-binding",
      "library-watch",
      "library-submitted",
      "library-slot",
      "library-receipt",
      "calendar-submit",
      "calendar-owned",
      "calendar-choice",
      "calendar-slot",
      "screen",
      "display",
      "visible-selection",
      "speech",
      "voice-session",
      "speaker-proof",
      "speaker-proof-used",
      "outgoing-draft",
      "message-binding",
      "reply-target",
      "draft-send",
      "approved-source",
      "memo",
    ])
      this.expire(kind)
    for (const kind of [
      "adjustment",
      "adjustment-version",
      "owner-pass",
      "radar-offset",
      "radar-fact",
      "radar-claim",
      "shared-read",
      "shared-context",
      "shared-lead",
      "radar-goal",
      "radar-offer",
    ])
      this.expire(kind)
    for (const kind of [
      "consultation",
      "device-transport",
      "note-change",
      "note-choice",
      "recall-choice",
      "peer-question",
      "goal-change",
      "worker-input",
      "review-pending",
      "review-result",
      "source-view",
      "result-event",
      "event-watch",
      "button",
      "mirror",
      "decision",
      "history",
      "follow-topic",
      "follow-reference",
      "feedback-reaction",
    ])
      this.expire(kind)
    for (const kind of [
      "public-hit",
      "spill",
      "selection",
      "prepared",
      "replay",
      "link",
      "session",
      "projection",
      "sample",
      "resolution-sample",
      "confirmation",
      "confirmation-receipt",
      "peer-availability",
      "hypothesis",
      "affinity",
      "hypothesis-review",
      "tv-stage",
      "clock-armed",
      "alarm-mode",
      "alarm-submitted",
      "report-route",
      "report-path",
      "taste",
      "memory-receipt",
      "source-receipt",
      "incident-history",
      "repair-audit",
      "shadow",
      "occurrence",
      "brief-draft",
      "link-verified",
      "false-positive",
    ])
      this.expire(kind)
    for (const kind of ["metric", "event-detail", "handoff", "postmortem-sent", "context-volume"]) {
      this.sql("DELETE FROM checkpoint WHERE bucket=? AND updated<?").run(kind, this.clock.now() - 14 * day)
    }
  }
  metric(subject: string, name: string, fields: Record<string, string | number | boolean> = {}) {
    this.add("metric", token(), { name, ...fields }, { group: subject })
  }
  async snapshot(path: string) {
    requireThat(!existsSync(path), "conflict", "Snapshot already exists")
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const temp = path + "." + token() + ".tmp"
    try {
      await backup(this.db, temp)
      chmodSync(temp, 0o600)
      verifySnapshot(temp)
      renameSync(temp, path)
    } finally {
      rmSync(temp, { force: true })
    }
  }
  close() {
    this.db.close()
  }
}

export function verifySnapshot(path: string) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    requireThat(db.prepare("PRAGMA integrity_check").get()?.integrity_check === "ok", "conflict")
    requireThat(db.prepare("PRAGMA user_version").get()?.user_version === 1, "conflict")
    return Number(db.prepare("SELECT count(*) AS n FROM checkpoint").get()!.n)
  } finally {
    db.close()
  }
}
