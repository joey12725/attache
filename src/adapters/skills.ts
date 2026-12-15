import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, normalize, relative, sep } from "node:path"
import { z } from "zod"
import { Fault, redact, requireThat } from "../core/util.ts"

// The assistant's skill library, which can be imported from a Hermes-agent skills
// tree (tools/skills-port.ts). A skill is a
// procedure with optional references and scripts. The library is a private,
// local directory with an index that keeps where each file came from, the
// source digest and how many credential-like values were removed. The model
// looks skills up on demand: search by words, then view one skill or file.
export const skillsDir = () =>
  process.env.ATTACHE_SKILLS_DIR ?? join(homedir(), ".local/share/attache/skills")

const file = z
  .object({
    path: z.string(),
    bytes: z.int().nonnegative(),
    source_sha256: z.string().regex(/^[a-f0-9]{64}$/),
    redactions: z.int().nonnegative(),
  })
  .strict()
const skill = z
  .object({
    name: z.string(),
    category: z.string(),
    description: z.string(),
    tags: z.array(z.string()),
    dir: z.string(),
    files: z.array(file),
    usage: z
      .object({
        use_count: z.number().optional(),
        view_count: z.number().optional(),
        last_used_at: z.string().nullish(),
        state: z.string().optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
export const skillIndex = z
  .object({
    version: z.literal(1),
    ported_at: z.string(),
    source: z.string(),
    skills: z.array(skill),
    skipped: z.array(z.object({ path: z.string(), reason: z.string() }).strict()),
  })
  .strict()
export type SkillIndex = z.infer<typeof skillIndex>
export type SkillEntry = z.infer<typeof skill>

// Names of values that are credentials whatever their spelling.
const secretName =
  /\b([A-Z][A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|ACCESS_KEY|ACCESS_CODE|PRIVATE_KEY|AUTH_KEY|CLIENT_SECRET|WEBHOOK_URL|COOKIE))(\s*[=:]\s*)("[^"\n]*"|'[^'\n]*'|[^\s"'`,;)]+)/g
// A value that only names where the secret lives is kept: $VAR, ${VAR}, <placeholder>, a command.
const reference =
  /^["']?(?:\$\{?[A-Z_]|<|\[|\{\{|\$\(|secret-helper|infisical|env:|xxx|\.\.\.|changeme|example)/i
// Long opaque runs that mix letters and digits, not pure hex digests, words, paths or UUIDs.
const opaque =
  /(?<![\w/.-])(?=[A-Za-z0-9_-]{32,}(?![\w/.-]))(?=[^\s]*[a-z])(?=[^\s]*[A-Z])(?=[^\s]*\d)[A-Za-z0-9_-]{32,}/g
export function scrub(text: string) {
  let n = 0
  let out = text.replace(secretName, (m, name: string, sep: string, value: string) => {
    if (reference.test(value) || value.length < 6) return m
    n++
    return name + sep + "[removed]"
  })
  out = out.replace(opaque, () => {
    n++
    return "[opaque value removed]"
  })
  const redacted = redact(out)
  if (redacted !== out) n += Math.max(1, (redacted.match(/\[(?:[a-z ]*removed|removed)\]/g) ?? []).length)
  return { text: redacted, redactions: n }
}

// Files and folders that never enter the library.
const neverFile =
  /(?:^|\/)(?:machines\.json|\.env[^/]*|[^/]*\.(?:pem|key|p12|pfx|sqlite3?|db)|[^/]*(?:credentials?|secrets?)\.(?:json|ya?ml|toml|txt)|id_(?:rsa|ed25519)[^/]*)$/i
const textFile = /\.(?:md|py|sh|mjs|js|ts|json|ya?ml|toml|txt)$/i
function frontmatter(text: string) {
  const m = /^---\n([\s\S]*?)\n---/.exec(text)
  const head = m?.[1] ?? ""
  const field = (name: string) => {
    const f = new RegExp("^" + name + ":\\s*(.*)$", "m").exec(head)?.[1]?.trim() ?? ""
    return f.replace(/^["']|["']$/g, "")
  }
  const tags = /tags:\s*\[([^\]]*)\]/.exec(head)?.[1]
  return {
    name: field("name"),
    description: field("description"),
    tags: tags
      ? tags
          .split(",")
          .map((t) => t.trim().replace(/^["']|["']$/g, ""))
          .filter(Boolean)
      : [],
  }
}
function walk(root: string, at = root): string[] {
  return readdirSync(at, { withFileTypes: true }).flatMap((d) => {
    if (d.name.startsWith(".") || d.name === "node_modules" || d.name === "__pycache__") return []
    const p = join(at, d.name)
    if (d.isSymbolicLink()) return []
    return d.isDirectory() ? walk(root, p) : d.isFile() ? [relative(root, p)] : []
  })
}
type Usage = Record<
  string,
  {
    use_count?: number
    view_count?: number
    last_used_at?: string | null
    state?: string
    archived_at?: string | null
  }
>

// Port a copied Hermes-agent skills tree into the library. `source` names where the
// tree came from, for provenance. Archived skills and anything that may hold
// a credential are left out; the rest is scrubbed and written mode 0600.
export function portSkills(tree: string, out: string, source: string, usage: Usage = {}, now = new Date()) {
  const files = walk(tree)
  const skipped: SkillIndex["skipped"] = []
  const skillDirs = files
    .filter((f) => f.endsWith("/SKILL.md") || f === "SKILL.md")
    .map((f) => dirname(f))
    .filter((d) => !d.split("/").some((p) => p === ".archive" || p.startsWith(".")))
    .sort((a, b) => b.length - a.length)
  const owner = (f: string) => skillDirs.find((d) => f === d + "/SKILL.md" || f.startsWith(d + "/"))
  mkdirSync(out, { recursive: true, mode: 0o700 })
  chmodSync(out, 0o700)
  const skills = new Map<string, SkillEntry>()
  for (const d of skillDirs) {
    const raw = readFileSync(join(tree, d, "SKILL.md"), "utf8")
    const fm = frontmatter(raw)
    const name = (fm.name || d.split("/").at(-1) || d).replace(/[^\w.-]+/g, "-").slice(0, 80)
    const parts = d.split("/")
    const u = usage[name]
    if (u?.state === "archived" || u?.archived_at) {
      skipped.push({ path: d, reason: "state " + u.state })
      continue
    }
    skills.set(d, {
      name,
      category: parts.length > 1 ? parts[0] : "general",
      description: scrub(fm.description).text.slice(0, 600),
      tags: fm.tags.slice(0, 20),
      dir: d,
      files: [],
      ...(u
        ? {
            usage: {
              use_count: u.use_count,
              view_count: u.view_count,
              last_used_at: u.last_used_at ?? null,
              state: u.state,
            },
          }
        : {}),
    })
  }
  for (const f of files) {
    const d = owner(f)
    const entry = d ? skills.get(d) : undefined
    if (!entry) {
      if (d) continue
      skipped.push({ path: f, reason: "outside a skill" })
      continue
    }
    if (neverFile.test(f)) {
      skipped.push({ path: f, reason: "may hold a credential" })
      continue
    }
    if (!textFile.test(f)) {
      skipped.push({ path: f, reason: "not text" })
      continue
    }
    const bytes = readFileSync(join(tree, f))
    if (bytes.length > 160_000 || bytes.includes(0)) {
      skipped.push({ path: f, reason: "too large or binary" })
      continue
    }
    const { text, redactions } = scrub(bytes.toString("utf8"))
    const rel = relative(d!, f)
    const target = join(out, entry.dir, rel)
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    writeFileSync(target, text, { mode: 0o600 })
    entry.files.push({
      path: rel,
      bytes: Buffer.byteLength(text),
      source_sha256: createHash("sha256").update(bytes).digest("hex"),
      redactions,
    })
  }
  const index: SkillIndex = {
    version: 1,
    ported_at: now.toISOString(),
    source,
    skills: [...skills.values()]
      .map((s) => ({ ...s, files: s.files.sort((a, b) => a.path.localeCompare(b.path)) }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    skipped,
  }
  writeFileSync(join(out, "index.json"), JSON.stringify(index, null, 1), { mode: 0o600 })
  return index
}

const stop = new Set(
  "the and for with you your from that this what how who when where can does have about into page use using".split(
    " ",
  ),
)
const words = (s: string): string[] => s.toLowerCase().match(/[a-z0-9]{2,}/g) ?? []
export class SkillLibrary {
  dir: string
  index: SkillIndex
  private bodies = new Map<string, string>()
  constructor(dir = skillsDir()) {
    this.dir = dir
    requireThat(existsSync(join(dir, "index.json")), "missing-capability", "Port the skills first")
    this.index = skillIndex.parse(JSON.parse(readFileSync(join(dir, "index.json"), "utf8")))
  }
  static open(dir = skillsDir()) {
    return existsSync(join(dir, "index.json")) ? new SkillLibrary(dir) : undefined
  }
  get size() {
    return this.index.skills.length
  }
  private body(s: SkillEntry) {
    let b = this.bodies.get(s.dir)
    if (b === undefined) {
      try {
        b = readFileSync(join(this.dir, s.dir, "SKILL.md"), "utf8").toLowerCase()
      } catch {
        b = ""
      }
      this.bodies.set(s.dir, b)
    }
    return b
  }
  // Words in the name, description and tags count most, then the procedure text and file names.
  search(query: string, limit = 8) {
    const q = [...new Set(words(query.replace(/\./g, " ")))].filter(
      (w) => (w.length > 2 && !stop.has(w)) || /\d/.test(w),
    )
    const flat = " " + words(query.replace(/\./g, " ")).join(" ") + " "
    const stem = (w: string) => w.slice(0, Math.max(4, Math.min(w.length, 5)))
    const scored = this.index.skills.map((s) => {
      const name = words(s.name.replace(/-/g, " "))
      const head = words([s.description, s.tags.join(" "), s.category].join(" "))
      const files = s.files.map((f) => f.path.toLowerCase()).join(" ")
      const body = this.body(s)
      let score = flat.includes(" " + name.join(" ") + " ") ? 12 : 0
      for (const w of q) {
        if (name.includes(w)) score += 8
        else if (name.some((h) => h.length >= 4 && w.length >= 4 && stem(h) === stem(w))) score += 5
        if (head.includes(w)) score += 4
        else if (head.some((h) => h.length >= 4 && w.length >= 4 && stem(h) === stem(w))) score += 2
        if (files.includes(w)) score += 1
        const hits = body.split(w).length - 1
        score += Math.min(4, hits) * 0.5
      }
      if (score > 0) score += Math.log10(1 + (s.usage?.use_count ?? 0)) * 0.5
      return { s, score }
    })
    return scored
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.max(1, Math.min(limit, 20)))
      .map(({ s, score }) => ({
        name: s.name,
        category: s.category,
        description: s.description,
        score: Math.round(score * 10) / 10,
        files: s.files.length,
      }))
  }
  find(name: string) {
    const n = name.trim().toLowerCase()
    return (
      this.index.skills.find((s) => s.name.toLowerCase() === n) ??
      this.index.skills.find((s) => s.dir.toLowerCase() === n || s.dir.toLowerCase().endsWith("/" + n))
    )
  }
  // One skill's procedure, or one of its files. Provenance travels with the text.
  view(name: string, path = "SKILL.md") {
    const s = this.find(name)
    if (!s) {
      const near = this.search(name, 5).map((x) => x.name)
      throw new Fault(
        "missing-capability",
        "No skill named " + name + (near.length ? ". Near: " + near.join(", ") : ""),
      )
    }
    const f = s.files.find((x) => x.path === normalize(path))
    requireThat(
      f && !normalize(path).startsWith(".." + sep),
      "missing-capability",
      "No such file in " + s.name,
    )
    const full = join(this.dir, s.dir, f.path)
    requireThat(statSync(full).isFile(), "missing-capability")
    return {
      name: s.name,
      category: s.category,
      file: f.path,
      content: readFileSync(full, "utf8"),
      files: s.files.map((x) => x.path),
      provenance: {
        source: this.index.source + "/" + s.dir + "/" + f.path,
        source_sha256: f.source_sha256,
        ported_at: this.index.ported_at,
        redactions: f.redactions,
      },
    }
  }
}
