import { javascriptImport } from "./profiles/javascript.mjs"
import { pythonImport } from "./profiles/python.mjs"

const comment = /^\s*(?:\/\/|#|\*|\/\*)/
const importing = /^\s*(?:import\s|from\s.+\simport\s|(?:const|let|var)\s+.+?=\s*require\()/
const guard = /^\s*(?:if\s*[(\w]|elif\s|case\s|throw\s|raise\s|assert\b|switch\s*\()/
const call = /\b([a-zA-Z_$][\w$]*)\s*\(/g
const noise = new Set(["if", "for", "while", "switch", "return", "catch", "test", "it", "describe", "expect"])

export function relation(line, symbol, query, kind) {
  if (kind === "documentation") return
  if (comment.test(line)) return "comment"
  if (symbol) return "definition"
  if (importing.test(line)) return "import"
  if (guard.test(line)) return "guard"
  if (query.token && line.includes(query.literal + "(")) return "caller"
  if (/^\s*(?:const|let|var)\s+\w+\s*=\s*["'`]/.test(line)) return "literal"
  if (/^\s*(?:async\s+)?(?:test|it|describe|def test_)\w*\s*\(/.test(line)) return "test"
  if (/(?:^|\s|\.)[a-zA-Z_$][\w$]*\s*\(/.test(line)) return "call"
}

// Keep only bounded identifiers and paths from the current file. Never return raw lines.
export function evidence(file, selected, imports, role) {
  const names = new Set()
  if (!["literal", "comment"].includes(role)) {
    for (const m of selected.matchAll(call)) {
      if (!noise.has(m[1])) names.add(m[1])
      if (names.size === 8) break
    }
  }
  const modules = []
  const bindings = new Map()
  for (const line of imports) {
    const ref = file.endsWith(".py") ? pythonImport(file, line) : javascriptImport(file, line)
    if (ref) modules.push(ref)
    for (const name of names) {
      const words = line.match(/[a-zA-Z_$][\w$]*/g)
      if (words?.includes(name)) bindings.set(name, ref)
    }
  }
  if (role === "import") {
    for (const name of selected.match(/[a-zA-Z_$][\w$]*/g) ?? []) {
      if (!["import", "from", "as", "const", "require"].includes(name)) names.add(name)
      if (names.size === 8) break
    }
  }
  return { names, modules, bindings, spec: selected.match(/\bspec[ -]?(\d{3,})\b/i)?.[1] }
}
