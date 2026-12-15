import { spawn, spawnSync } from "node:child_process"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, join, normalize, relative, resolve, sep } from "node:path"
import { Fault, requireThat } from "../core/util.ts"

// The assistant's workbench: a scratch folder per task with shell, file and code
// execution inside a bubblewrap sandbox. The sandbox sees the system's
// programs read-only, its own folder read-write at /work and a private /tmp.
// It has no network, no home folder, no secrets folder, no other process and
// no Docker socket. A systemd scope caps memory, tasks and CPU; a wall clock
// kills the whole group. Everything it does stays inside its folder (RIW).
export const workspaceRoot = () =>
  process.env.ATTACHE_WORKSPACE_DIR ?? join(homedir(), ".local/share/attache/workspace")

export type RunResult = {
  exit: number | null
  signal: string | null
  timedOut: boolean
  ms: number
  stdout: string
  stderr: string
  truncated: boolean
  files: { path: string; bytes: number }[]
}
export type Limits = {
  seconds: number
  memoryMb: number
  tasks: number
  cpuPercent: number
  diskMb: number
  outputKb: number
}
export const defaultLimits: Limits = {
  seconds: 120,
  memoryMb: 1024,
  tasks: 128,
  cpuPercent: 200,
  diskMb: 512,
  outputKb: 64,
}
const taskName = /^[a-z0-9][a-z0-9_-]{0,63}$/

// Interpreters outside /usr that the sandbox may use, mounted read-only under /opt.
function runtimes() {
  const out: [string, string][] = []
  const node = realpathSync(process.execPath)
  const nodeHome = dirname(dirname(node))
  if (!nodeHome.startsWith("/usr")) out.push([nodeHome, "/opt/node"])
  return out
}
let scopeWorks: boolean | undefined
function canScope() {
  if (scopeWorks === undefined) {
    const r = spawnSync("systemd-run", ["--user", "--scope", "--quiet", "-p", "TasksMax=8", "--", "true"], {
      timeout: 5000,
      stdio: "ignore",
    })
    scopeWorks = r.status === 0
  }
  return scopeWorks
}
export function hasSandbox() {
  return spawnSync("bwrap", ["--version"], { stdio: "ignore", timeout: 3000 }).status === 0
}

export class Workspace {
  root: string
  limits: Limits
  constructor(root = workspaceRoot(), limits: Partial<Limits> = {}) {
    this.root = root
    this.limits = { ...defaultLimits, ...limits }
    mkdirSync(root, { recursive: true, mode: 0o700 })
  }
  dir(task: string) {
    requireThat(taskName.test(task), "bad-input", "A task name is lowercase letters, digits, - or _")
    const d = join(this.root, task)
    mkdirSync(d, { recursive: true, mode: 0o700 })
    return d
  }
  // A path inside the task folder. Symlinks may not lead out.
  path(task: string, p: string) {
    const d = this.dir(task)
    const clean = normalize(p.replace(/^\/work\/?/, "").replace(/^\/+/, ""))
    requireThat(
      clean && clean !== "." && !clean.startsWith(".." + sep) && clean !== "..",
      "auth",
      "Stay inside the task folder",
    )
    const full = resolve(d, clean)
    requireThat(full.startsWith(d + sep), "auth", "Stay inside the task folder")
    // Every existing ancestor must be a real folder in the task, not a link out.
    let at = d
    for (const part of relative(d, full).split(sep).slice(0, -1)) {
      at = join(at, part)
      if (existsSync(at)) requireThat(!lstatSync(at).isSymbolicLink() && lstatSync(at).isDirectory(), "auth")
    }
    if (existsSync(full)) requireThat(!lstatSync(full).isSymbolicLink(), "auth", "Links are not followed")
    return full
  }
  usage(task: string) {
    const d = this.dir(task)
    let bytes = 0
    const files: { path: string; bytes: number }[] = []
    const walk = (at: string) => {
      for (const e of readdirSync(at, { withFileTypes: true })) {
        const p = join(at, e.name)
        if (e.isDirectory()) walk(p)
        else if (e.isFile()) {
          const n = statSync(p).size
          bytes += n
          files.push({ path: relative(d, p), bytes: n })
        }
      }
    }
    walk(d)
    return { bytes, files }
  }
  write(task: string, p: string, content: string, append = false) {
    const full = this.path(task, p)
    const size = Buffer.byteLength(content)
    requireThat(size <= 2_000_000, "bad-input", "At most 2 MB per write")
    requireThat(
      this.usage(task).bytes + size <= this.limits.diskMb * 1024 * 1024,
      "quota",
      "The task folder is full",
    )
    mkdirSync(dirname(full), { recursive: true, mode: 0o700 })
    writeFileSync(full, content, { flag: append ? "a" : "w", mode: 0o600 })
    return { path: relative(this.dir(task), full), bytes: statSync(full).size }
  }
  read(task: string, p: string, offset = 0, limit = 60_000) {
    const full = this.path(task, p)
    requireThat(existsSync(full) && statSync(full).isFile(), "missing-capability", "No such file")
    const buf = readFileSync(full)
    requireThat(!buf.subarray(0, 8000).includes(0), "bad-input", "Binary file")
    const text = buf.toString("utf8")
    return {
      path: relative(this.dir(task), full),
      size: buf.length,
      offset,
      content: text.slice(offset, offset + limit),
      more: text.length > offset + limit,
    }
  }
  // Replace one exact, unique occurrence. Like Hermes-agent's `patch`.
  patch(task: string, p: string, find: string, replace: string) {
    const full = this.path(task, p)
    requireThat(existsSync(full), "missing-capability", "No such file")
    const text = readFileSync(full, "utf8")
    const at = text.indexOf(find)
    requireThat(find && at >= 0, "bad-input", "The text to replace was not found")
    requireThat(text.indexOf(find, at + 1) < 0, "conflict", "The text to replace occurs more than once")
    writeFileSync(full, text.slice(0, at) + replace + text.slice(at + find.length), { mode: 0o600 })
    return { path: relative(this.dir(task), full), replaced: 1 }
  }
  // Lines matching a pattern under the task folder. Like Hermes-agent's `search_files`.
  search(task: string, pattern: string, limit = 80) {
    const d = this.dir(task)
    let re: RegExp
    try {
      re = new RegExp(pattern, "i")
    } catch {
      throw new Fault("bad-input", "Not a valid pattern")
    }
    const hits: { path: string; line: number; text: string }[] = []
    for (const f of this.usage(task).files) {
      if (hits.length >= limit || f.bytes > 2_000_000) continue
      const buf = readFileSync(join(d, f.path))
      if (buf.subarray(0, 8000).includes(0)) continue
      buf
        .toString("utf8")
        .split("\n")
        .forEach((line, i) => {
          if (hits.length < limit && re.test(line))
            hits.push({ path: f.path, line: i + 1, text: line.slice(0, 300) })
        })
    }
    return hits
  }
  // The command line that runs `script` with bash inside the sandbox.
  argv(task: string, script: string, seconds: number) {
    const d = this.dir(task)
    const l = this.limits
    const box = [
      "bwrap",
      "--unshare-all",
      "--die-with-parent",
      "--new-session",
      "--ro-bind",
      "/usr",
      "/usr",
      "--symlink",
      "usr/bin",
      "/bin",
      "--symlink",
      "usr/bin",
      "/sbin",
      "--symlink",
      "usr/lib",
      "/lib",
      "--symlink",
      "usr/lib",
      "/lib64",
      "--ro-bind-try",
      "/etc/ssl",
      "/etc/ssl",
      "--ro-bind-try",
      "/etc/ca-certificates",
      "/etc/ca-certificates",
      "--ro-bind-try",
      "/etc/alternatives",
      "/etc/alternatives",
      "--ro-bind-try",
      "/etc/ld.so.cache",
      "/etc/ld.so.cache",
      "--ro-bind-try",
      "/etc/localtime",
      "/etc/localtime",
      ...runtimes().flatMap(([from, to]) => ["--ro-bind", from, to]),
      "--proc",
      "/proc",
      "--dev",
      "/dev",
      "--tmpfs",
      "/tmp",
      "--bind",
      d,
      "/work",
      "--chdir",
      "/work",
      "--clearenv",
      "--setenv",
      "HOME",
      "/work",
      "--setenv",
      "PATH",
      "/opt/node/bin:/usr/local/bin:/usr/bin",
      "--setenv",
      "LANG",
      "C.UTF-8",
      "--setenv",
      "TMPDIR",
      "/tmp",
      "--setenv",
      "PYTHONDONTWRITEBYTECODE",
      "1",
      "--",
      "prlimit",
      "--fsize=" + l.diskMb * 1024 * 1024,
      "--nofile=1024",
      "--core=0",
      "--",
      "bash",
      "--noprofile",
      "--norc",
      "-c",
      script,
    ]
    if (!canScope())
      return ["prlimit", "--as=" + l.memoryMb * 4 * 1024 * 1024, "--cpu=" + (seconds + 5), "--", ...box]
    return [
      "systemd-run",
      "--user",
      "--scope",
      "--quiet",
      "--collect",
      "-p",
      "MemoryMax=" + l.memoryMb + "M",
      "-p",
      "MemorySwapMax=0",
      "-p",
      "TasksMax=" + l.tasks,
      "-p",
      "CPUQuota=" + l.cpuPercent + "%",
      "-p",
      "RuntimeMaxSec=" + (seconds + 5),
      "--",
      ...box,
    ]
  }
  run(task: string, script: string, signal: AbortSignal, seconds = this.limits.seconds, stdin?: string) {
    requireThat(script.length > 0 && script.length <= 100_000, "bad-input")
    const limit = Math.max(1, Math.min(seconds, this.limits.seconds))
    const [cmd, ...args] = this.argv(task, script, limit)
    const cap = this.limits.outputKb * 1024
    const start = performance.now()
    return new Promise<RunResult>((done, fail) => {
      if (signal.aborted) return fail(new Fault("cancelled"))
      const child = spawn(cmd, args, {
        stdio: ["pipe", "pipe", "pipe"],
        detached: true,
        env: {
          PATH: process.env.PATH,
          XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
          DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
          HOME: process.env.HOME,
        },
      })
      let out = "",
        err = "",
        truncated = false,
        timedOut = false
      const kill = () => {
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL")
        } catch {
          /* gone */
        }
      }
      const timer = setTimeout(() => {
        timedOut = true
        kill()
      }, limit * 1000)
      const abort = () => kill()
      signal.addEventListener("abort", abort, { once: true })
      child.stdout.setEncoding("utf8").on("data", (s: string) => {
        if (out.length < cap) out += s.slice(0, cap - out.length)
        else truncated = true
      })
      child.stderr.setEncoding("utf8").on("data", (s: string) => {
        if (err.length < cap / 4) err += s.slice(0, cap / 4 - err.length)
        else truncated = true
      })
      child.once("error", (e) => {
        clearTimeout(timer)
        fail(new Fault("unavailable", "The sandbox did not start: " + e.message))
      })
      child.stdin.on("error", () => {})
      child.stdin.end(stdin ?? "")
      child.once("close", (code, sig) => {
        clearTimeout(timer)
        signal.removeEventListener("abort", abort)
        if (signal.aborted) return fail(new Fault("cancelled"))
        const files = this.usage(task).files.slice(0, 200)
        done({
          exit: code,
          signal: sig,
          timedOut,
          ms: Math.round(performance.now() - start),
          stdout: out,
          stderr: err,
          truncated,
          files,
        })
      })
    })
  }
}
