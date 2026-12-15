import {
  constants,
  closeSync,
  openSync,
  fstatSync,
  readFileSync,
  mkdirSync,
  renameSync,
  writeFileSync,
  rmSync,
} from "node:fs"
import { dirname } from "node:path"
import { requireThat, sha, token } from "./util.ts"
export function readPrivate(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
  try {
    const stat = fstatSync(fd)
    requireThat(
      stat.isFile() && stat.size < 2_000_000 && !(stat.mode & 0o077),
      "auth",
      "Use a private configuration file",
    )
    return JSON.parse(readFileSync(fd, "utf8")) as unknown
  } finally {
    closeSync(fd)
  }
}

export function atomic(path: string, content: string | Uint8Array) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = path + "." + token() + ".tmp"
  try {
    writeFileSync(tmp, content, { mode: 0o600, flag: "wx", flush: true })
    requireThat(sha(readFileSync(tmp)) === sha(content), "partial")
    renameSync(tmp, path)
    requireThat(sha(readFileSync(path)) === sha(content), "partial")
    return sha(content)
  } finally {
    rmSync(tmp, { force: true })
  }
}
