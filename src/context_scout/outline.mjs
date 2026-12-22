import path from "node:path"
import { declaration } from "./search.mjs"

// Lexical structure shared by both sides of a comparison. No module execution.
const method = /^\s+(?:(?:static|async|get|set|public|private|protected|override)\s+)*[*#]?([\w$]+)\s*\([^;]*\)\s*(?::[^={]+)?\{\s*(?:\/\/.*)?$/
const keywords = new Set(["if", "for", "while", "switch", "catch", "with", "function", "return", "constructor"])
const indentOf = line => line.match(/^\s*/)[0].length
const code = /\.(?:[cm]?[jt]sx?|pyi?)$/

export const isCode = file => code.test(file)
export const stem = file => file.replace(code, "").replace(/\/(?:index|__init__)$/, "")

// Top-level declarations and class members with their inclusive line extents.
export function outline(text) {
  const lines = text.split("\n")
  const rows = []
  const open = []
  function close(number, indent, line) {
    while (open.length) {
      const row = open.at(-1)
      if (indent > row.indent) return
      const closer = /^\s*[)\]}]/.test(line)
      if (closer && indent === row.indent) {
        row.end = number
        // A wrapped signature closes its parameters before the body opens.
        if (/(?:[{([:]|=>)\s*$/.test(line)) return
      }
      open.pop()
    }
  }
  lines.forEach((line, index) => {
    if (!line.trim()) return
    const number = index + 1
    const indent = indentOf(line)
    close(number, indent, line)
    const parent = open.at(-1)
    if (indent && !parent?.container) {
      if (parent) parent.end = number
      return
    }
    const name = line.match(declaration)?.[1] ?? (indent ? line.match(method)?.[1] : undefined)
    for (const row of open) row.end = number
    if (!name || keywords.has(name)) return
    const row = { name, line: number, end: number, indent, container: /^\s*(?:(?:export|default|abstract|declare)\s+)*class\s/.test(line),
      isDefault: /^\s*export\s+default\s/.test(line), ...(parent && { owner: parent.name }) }
    rows.push(row)
    open.push(row)
  })
  for (const row of rows) {
    if (!row.owner) continue
    const owner = rows.find(r => r.name === row.owner && r.line < row.line && r.container)
    if (owner && owner.end < row.end) owner.end = row.end
  }
  return rows
}

export function enclosing(rows, line) {
  return rows.filter(row => row.line <= line && line <= row.end)
}

function names(clause) {
  const found = new Map()
  let whole = null
  const braces = clause.match(/\{([^}]*)\}/)?.[1]
  for (const part of (braces ?? "").split(",")) {
    const [, imported, local] = part.trim().match(/^(?:type\s+)?([\w$]+)(?:\s*(?:as|:)\s*([\w$]+))?/) ?? []
    if (imported) found.set(imported, local ?? imported)
  }
  const rest = clause.replace(/\{[^}]*\}/, "").replace(/^\s*type\s/, "")
  const space = rest.match(/\*\s*as\s+([\w$]+)/)?.[1]
  const single = rest.replace(/\*\s*(?:as\s+[\w$]+)?/, "").match(/[\w$]+/)?.[0]
  if (space) whole = space
  else if (/^\s*\*/.test(rest)) whole = "*"
  if (single) found.set("default", single)
  return { names: found, whole }
}

const statements = /(?:^|\n)[ \t]*(import|export)\s+((?:type\s+)?[\w$*\s{},]+?)\s*from\s*["'](\.{1,2}\/[^"'\n]+)["']/g
const assigned = /\b(?:const|let|var)\s+(\{[^}]*\}|[\w$]+)\s*=\s*(?:await\s+)?(?:require|import)\(\s*["'](\.{1,2}\/[^"'\n]+)["']/g
const bare = /\b(?:import|require)\s*\(?\s*["'](\.{1,2}\/[^"'\n]+)["']/g
const pythonFrom = /(?:^|\n)[ \t]*from\s+([.\w]+)\s+import\s+(\([^)]*\)|[^\n#]+)/g
const pythonImport = /(?:^|\n)[ \t]*import\s+([\w.]+)(?:\s+as\s+(\w+))?/g

// Local module references only. Aliased or package-root specifiers stay unresolved.
export function imports(file, text) {
  const found = []
  const dir = path.posix.dirname(file)
  const lineAt = index => text.slice(0, index).split("\n").length
  // Keep the full statement extent. A name inside it is an import, not a use.
  function add(target, m, details) {
    const start = m.index + (m[0].startsWith("\n") ? 1 : 0)
    found.push({ target, line: lineAt(start), end: lineAt(m.index + m[0].length), names: new Map(), whole: null, ...details })
  }
  if (/\.pyi?$/.test(file)) {
    for (const m of text.matchAll(pythonFrom)) {
      const dots = m[1].match(/^\.*/)[0].length
      const parts = m[1].slice(dots).replaceAll(".", "/")
      const base = dots ? path.posix.join(dir, "../".repeat(dots - 1), parts) : parts
      const bound = new Map()
      for (const item of m[2].replace(/[()]/g, "").replace(/#[^\n]*/g, "").split(",")) {
        const [, name, local] = item.trim().match(/^(\w+)(?:\s+as\s+(\w+))?/) ?? []
        if (!name) continue
        bound.set(name, local ?? name)
        // The imported name can itself be a module.
        add(path.posix.join(base, name), m, { whole: local ?? name, loose: !dots })
      }
      add(base, m, { names: bound, loose: !dots, ...(m[2].includes("*") && { whole: "*" }) })
    }
    for (const m of text.matchAll(pythonImport)) {
      add(m[1].replaceAll(".", "/"), m, { whole: m[2] ?? m[1], loose: true })
    }
    return found
  }
  if (!isCode(file)) return found
  const seen = new Set()
  const resolve = name => stem(path.posix.join(dir, name))
  for (const m of text.matchAll(statements)) {
    const target = resolve(m[3])
    seen.add(target)
    add(target, m, { ...names(m[2]), ...(m[1] === "export" && { reexport: true }) })
  }
  for (const m of text.matchAll(assigned)) {
    const target = resolve(m[2])
    seen.add(target)
    const parsed = m[1].startsWith("{") ? names(m[1]) : { names: new Map(), whole: m[1] }
    add(target, m, parsed)
  }
  for (const m of text.matchAll(bare)) {
    const target = resolve(m[1])
    if (!seen.has(target)) add(target, m, {})
  }
  return found
}

const escape = name => name.replaceAll("$", "\\$")
export const token = list => new RegExp("(?<![\\p{L}\\p{N}_$])(?:" + list.map(escape).join("|") + ")(?![\\p{L}\\p{N}_$])", "u")

// Drop single-line comments and quoted text before counting a name as a reference.
export function bareCode(line, file) {
  if (/^\s*(?:\/\/|#(?!\w)|\*|\/\*)/.test(line)) return ""
  const text = line.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""')
  return /\.pyi?$/.test(file) ? text.replace(/#.*/, "") : text.replace(/\/\/.*/, "")
}
