// A small TOML reader for the router's owner files. It covers the subset those
// files use: comments, [dotted.tables] with bare or quoted keys, basic and
// literal strings (single and multi-line), integers, floats, booleans and
// arrays of those. Anything else is rejected rather than guessed. Key order is
// preserved, so a policy serializes in the same order as Python's tomllib.
export type TomlValue = string | number | boolean | TomlValue[] | TomlTable
export type TomlTable = { [key: string]: TomlValue }

export function parseToml(source: string): TomlTable {
  const root: TomlTable = {}
  let table = root,
    i = 0
  const fail = (what: string): never => {
    const line = source.slice(0, i).split("\n").length
    throw new Error("TOML " + what + " at line " + line)
  }
  const blank = () => {
    for (;;) {
      while (source[i] === " " || source[i] === "\t") i++
      if (source[i] === "#") while (i < source.length && source[i] !== "\n") i++
      else return
    }
  }
  const space = () => {
    for (;;) {
      blank()
      if (source[i] === "\n" || source[i] === "\r") i++
      else return
    }
  }
  const endLine = () => {
    blank()
    if (source[i] === "\r") i++
    if (i < source.length && source[i] !== "\n") fail("unexpected content")
    i++
  }
  const escape = () => {
    const c = source[i++]
    const simple: Record<string, string> = {
      n: "\n",
      t: "\t",
      r: "\r",
      b: "\b",
      f: "\f",
      '"': '"',
      "\\": "\\",
    }
    if (c in simple) return simple[c]
    if (c === "u" || c === "U") {
      const n = c === "u" ? 4 : 8,
        hex = source.slice(i, i + n)
      if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length !== n) fail("bad unicode escape")
      i += n
      return String.fromCodePoint(parseInt(hex, 16))
    }
    if (c === "\n" || c === " " || c === "\t" || c === "\r") {
      // Line-ending backslash in a multi-line basic string trims whitespace.
      while (/[\s]/.test(source[i] ?? "")) i++
      return ""
    }
    return fail("bad escape")
  }
  const string = (): string => {
    if (source.startsWith('"""', i) || source.startsWith("'''", i)) {
      const quote = source.slice(i, i + 3),
        literal = quote === "'''"
      i += 3
      if (source[i] === "\r") i++
      if (source[i] === "\n") i++
      let out = ""
      for (;;) {
        if (i >= source.length) fail("unterminated string")
        if (source.startsWith(quote, i)) {
          // Up to two quote characters may sit right before the closing delimiter.
          let extra = 0
          while (source[i + 3 + extra] === quote[0] && extra < 2) extra++
          out += quote[0].repeat(extra)
          i += 3 + extra
          return out
        }
        if (!literal && source[i] === "\\") {
          i++
          out += escape()
        } else out += source[i++]
      }
    }
    const quote = source[i++],
      literal = quote === "'"
    let out = ""
    for (;;) {
      const c = source[i]
      if (c === undefined || c === "\n") fail("unterminated string")
      if (c === quote) {
        i++
        return out
      }
      if (!literal && c === "\\") {
        i++
        out += escape()
      } else {
        out += c
        i++
      }
    }
  }
  const key = (): string => {
    blank()
    if (source[i] === '"' || source[i] === "'") return string()
    const m = /^[A-Za-z0-9_-]+/.exec(source.slice(i))
    if (!m) fail("bad key")
    i += m![0].length
    return m![0]
  }
  const value = (): TomlValue => {
    blank()
    const c = source[i]
    if (c === '"' || c === "'") return string()
    if (c === "[") {
      i++
      const items: TomlValue[] = []
      for (;;) {
        space()
        if (source[i] === "]") {
          i++
          return items
        }
        items.push(value())
        space()
        if (source[i] === ",") i++
        else if (source[i] !== "]") fail("bad array")
      }
    }
    const m = /^(?:true|false|[+-]?(?:\d[\d_]*)(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)(?=[\s,\]#]|$)/.exec(
      source.slice(i),
    )
    if (!m) return fail("unsupported value")
    i += m![0].length
    if (m![0] === "true" || m![0] === "false") return m![0] === "true"
    return Number(m![0].replace(/_/g, ""))
  }
  const descend = (path: string[]) => {
    let t = root
    for (const part of path) {
      const next = Object.hasOwn(t, part) ? t[part] : (t[part] = {})
      if (typeof next !== "object" || Array.isArray(next)) fail("table conflicts with a value")
      t = next as TomlTable
    }
    return t
  }
  for (;;) {
    space()
    if (i >= source.length) return root
    if (source[i] === "[") {
      i++
      if (source[i] === "[") fail("arrays of tables are unsupported")
      const path = [key()]
      blank()
      while (source[i] === ".") {
        i++
        path.push(key())
        blank()
      }
      if (source[i] !== "]") fail("bad table header")
      i++
      table = descend(path)
      endLine()
      continue
    }
    const name = key()
    blank()
    if (source[i] === ".") fail("dotted keys are unsupported")
    if (source[i] !== "=") fail("expected =")
    i++
    if (Object.hasOwn(table, name)) fail("duplicate key " + name)
    table[name] = value()
    endLine()
  }
}
