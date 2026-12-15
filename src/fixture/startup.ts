import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { loadSettings } from "../core/settings.ts"
import { key, requireThat, token, Fault } from "../core/util.ts"

function existing(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info) return false
  requireThat(info.isFile() && info.nlink === 1 && !(info.mode & 0o077), "auth")
  return true
}

function checkIdentity(root: string) {
  const path = join(root, "attache.sqlite")
  if (!existing(path)) return
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const row = db.prepare("SELECT data FROM checkpoint WHERE bucket='installation' AND id='principal'").get()
    const settings = loadSettings()
    requireThat(
      row &&
        JSON.parse(String(row.data)) === key(settings.installation, settings.profile.principalRef, "fixture"),
      "auth",
    )
  } finally {
    db.close()
  }
}

// A second local terminal must not run boot recovery over active effects.
// Keep this transaction on a separate file. Neither a long model call nor
// a long-running speech connection can block normal state transactions.
// SQLite closes the lock with the process, even on an unclean exit.
export function openLab(home: string | undefined, fresh = false) {
  const parent = resolve(home ?? (fresh ? ".state/tours" : ".state/local"))
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  const root = fresh ? mkdtempSync(join(parent, "attache-")) : parent
  const dir = lstatSync(root)
  requireThat(dir.isDirectory() && !(dir.mode & 0o077), "auth")
  const file = join(root, "writer.sqlite")
  for (const db of ["writer.sqlite", "world.sqlite", "attache.sqlite"]) {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) existing(join(root, db + suffix))
  }
  checkIdentity(root)
  const db = new DatabaseSync(file)
  try {
    chmodSync(file, 0o600)
    db.exec("PRAGMA busy_timeout=0; PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE")
  } catch (e) {
    db.close()
    if ((e as { errcode?: number }).errcode === 5) throw new Fault("conflict")
    throw e
  }
  let closed = false
  return {
    root,
    close() {
      if (!closed) {
        db.close()
        closed = true
      }
    },
  }
}

export function initDevices(root: string) {
  for (const role of ["device", "display"]) {
    const path = join(root, role)
    if (!existing(path)) writeFileSync(path, token() + "\n", { mode: 0o600, flag: "wx", flush: true })
    requireThat(readFileSync(path, "utf8").trim().length >= 16, "auth")
  }
}

export function localStartup(home: string | undefined, options: { fresh?: boolean; init?: boolean } = {}) {
  try {
    const lab = openLab(home, options.fresh)
    if (options.init) initDevices(lab.root)
    return lab
  } catch (e) {
    process.stderr.write(
      e instanceof Fault && e.code === "conflict"
        ? "Another Attaché process is using this lab. Stop it or use npm run try for a separate lab.\n"
        : "Could not open the local lab. Choose a private directory for this fixture with ATTACHE_HOME or use npm run try.\n",
    )
    process.exit(2)
  }
}
