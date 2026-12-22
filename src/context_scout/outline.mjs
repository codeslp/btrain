import path from "node:path"

// Lexical structure for JavaScript, TypeScript and Python. One linear scan, no module execution.
const code = /\.(?:[cm]?[jt]sx?|pyi?)$/
const python = /\.pyi?$/
const word = /[\p{L}\p{N}_$]+/uy
const space = /[^\S\n]+/y
const isWord = text => /^[\p{L}\p{N}_$]/u.test(text ?? "")
const set = text => new Set(text.split(" "))

export const isCode = file => code.test(file)
export const isPython = file => python.test(file)
export const token = list => new RegExp("(?<![\\p{L}\\p{N}_$])(?:" + list.map(name => name.replaceAll("$", "\\$")).join("|") + ")(?![\\p{L}\\p{N}_$])", "u")

const beforeRegex = set("return typeof case in of delete void throw new else do await yield instanceof")
const pairs = new Map([[")", "("], ["]", "["], ["}", "{"]])

// Tokens carry text, line and column. Comments and quoted text never become words.
function scan(text, py) {
  const t = [], line = [], lastLine = [], column = [], values = new Map(), notes = new Set()
  let at = 0, row = 1, start = 0
  const templates = []
  let braces = 0
  // A quote or slash without a partner on its line is punctuation for the rest of that line.
  const failed = { "'": -1, "\"": -1, "/": -1 }
  const emit = value => { t.push(value); line.push(row); lastLine.push(row); column.push(at - start); return t.length - 1 }
  function newlines(from, to, note) {
    if (note) notes.add(row)
    for (let i = from; i < to; i++) {
      if (text.charCodeAt(i) !== 10) continue
      row++
      start = i + 1
      if (note) notes.add(row)
    }
  }
  function lineEnd() {
    const end = text.indexOf("\n", at)
    return end < 0 ? text.length : end
  }
  function closing(quote) {
    if (failed[quote] >= at) return -1
    let inClass = false
    for (let i = at + 1; i < text.length && text[i] !== "\n"; i++) {
      if (text[i] === "\\") { if (text[i + 1] === "\n" && quote === "/") break; i++; continue }
      if (quote === "/" && text[i] === "[") inClass = true
      else if (quote === "/" && text[i] === "]") inClass = false
      else if (text[i] === quote && !inClass) return i
    }
    failed[quote] = lineEnd()
    return -1
  }
  // Skip template text up to its end or the next interpolation.
  function template() {
    let i = at
    for (; i < text.length; i++) {
      if (text[i] === "\\") i++
      else if (text[i] === "`" || (text[i] === "$" && text[i + 1] === "{")) break
    }
    newlines(at, Math.min(i, text.length))
    lastLine[t.length - 1] = row
    at = Math.min(i, text.length)
    if (at >= text.length) return
    if (text[at] === "$") {
      at++
      emit("{")
      templates.push(braces++)
    }
    at++
  }
  while (at < text.length) {
    const c = text[at]
    if (c === "\n") { at++; row++; start = at; continue }
    space.lastIndex = at
    if (space.test(text)) { at = space.lastIndex; continue }
    if (py ? c === "#" : c === "/" && text[at + 1] === "/" && text[at - 1] !== ":") {
      notes.add(row)
      at = lineEnd()
      continue
    }
    if (!py && c === "/" && text[at + 1] === "*") {
      const found = text.indexOf("*/", at + 2)
      const end = found < 0 ? text.length : found + 2
      newlines(at, end, true)
      at = end
      continue
    }
    if (c === "\"" || c === "'") {
      const triple = c + c + c
      if (py && text.startsWith(triple, at)) {
        const found = text.indexOf(triple, at + 3)
        const end = found < 0 ? text.length : found + 3
        const index = emit("\"")
        newlines(at, end, true)
        lastLine[index] = row
        at = end
        continue
      }
      const end = closing(c)
      if (end < 0) { emit("'"); at++; continue }
      const index = emit("\"")
      if (end - at <= 512) values.set(index, text.slice(at + 1, end))
      newlines(at, end)
      lastLine[index] = row
      at = end + 1
      continue
    }
    if (!py && c === "`") { emit("\""); at++; template(); continue }
    word.lastIndex = at
    if (word.test(text)) {
      emit(text.slice(at, word.lastIndex))
      at = word.lastIndex
      continue
    }
    if (!py && c === "/") {
      const last = t.at(-1)
      const operand = last !== undefined && (last === "<" || last === ")" || last === "]" || last === "}" || last === "\"" || (isWord(last) && !beforeRegex.has(last)))
      const end = operand ? -1 : closing("/")
      if (end >= 0) { emit("\""); at = end + 1; continue }
    }
    if (!py && c === "}" && templates.length && templates.at(-1) === braces - 1) {
      emit("}")
      braces--
      templates.pop()
      at++
      template()
      continue
    }
    if (c === "{") braces++
    else if (c === "}") braces = Math.max(0, braces - 1)
    const long = ["...", "=>", "?.", "++", "--", "=="].find(x => text.startsWith(x, at))
    emit(long ?? c)
    at += (long ?? c).length
  }
  // Pair brackets. `up` is the innermost bracket around each token.
  const mate = new Int32Array(t.length).fill(-1), up = new Int32Array(t.length).fill(-1), stack = []
  let balanced = true
  t.forEach((value, i) => {
    if (pairs.has(value)) {
      if (stack.length && t[stack.at(-1)] === pairs.get(value)) {
        const open = stack.pop()
        mate[open] = i
        mate[i] = open
      } else balanced = false
    }
    up[i] = stack.at(-1) ?? -1
    if (value === "(" || value === "[" || value === "{") stack.push(i)
  })
  return { t, line, lastLine, column, values, notes, mate, up, balanced: balanced && !stack.length }
}

const blockWords = set("function class enum interface namespace module if for while try switch do")
const hard = set("export const let var function class import interface type enum")
const joins = set("export default async declare abstract")
const lastJoins = set("= + - * / % & | ^ < ? : , . ?. ( [ { ! ~ => == extends implements new typeof in of instanceof await async export default const let var function class type enum interface namespace abstract declare import from as")
const nextJoins = set(". ?. ( [ { + - * / % & | ^ < > = == ? : , ) ] } => instanceof in as satisfies extends implements from of else catch finally")

// Split one nesting level into statements, or a class body into members.
function split(s, from, to, members) {
  const found = []
  let first = from, assigned = false, block = false
  for (let i = from; i < to; i++) {
    const v = s.t[i]
    if (i === first) { assigned = false; block = members || v === "{" }
    if (v === "=" || v === "=>") assigned = true
    if (!assigned && blockWords.has(v)) block = true
    if (s.mate[i] > i) i = s.mate[i]
    const last = s.t[i], next = s.t[i + 1]
    let end = i + 1 >= to || last === ";"
    if (!end) {
      const newline = s.line[i + 1] > s.lastLine[i]
      if (last === "}" && block && !assigned) end = !["{", "else", "catch", "finally", "|", "&", "["].includes(next)
      else if (newline && s.t[first] === "@") end = false
      else if (newline && hard.has(next) && s.column[i + 1] === 0 && s.t[i + 2] !== "(") end = !joins.has(last)
      else if (newline) end = !lastJoins.has(last) && !nextJoins.has(next)
    }
    if (end) { found.push([first, i + 1]); first = i + 1 }
  }
  return found
}

// Names bound by a pattern such as { a, b: c, ...d } or [a, b].
function pattern(s, open) {
  const found = []
  for (let i = open + 1; i < s.mate[open]; i++) {
    if (s.t[i] === "=") { while (i + 1 < s.mate[open] && s.t[i + 1] !== ",") i = Math.max(i + 1, s.mate[i + 1]); continue }
    if (s.t[i] === "{" || s.t[i] === "[") { if (s.mate[i] > i) { found.push(...pattern(s, i)); i = s.mate[i] } continue }
    if (isWord(s.t[i]) && s.t[i + 1] !== ":") found.push(s.t[i])
  }
  return found
}

// { a, b as c, d: e } as [outside, inside] pairs.
function clause(s, open) {
  const found = []
  for (let i = open + 1; i < s.mate[open]; i++) {
    if (s.t[i] === "type" && isWord(s.t[i + 1]) && s.t[i + 1] !== "as") i++
    if (!isWord(s.t[i])) continue
    const renamed = (s.t[i + 1] === "as" || s.t[i + 1] === ":") && isWord(s.t[i + 2])
    found.push([s.t[i], renamed ? s.t[i + 2] : s.t[i]])
    while (i + 1 < s.mate[open] && s.t[i + 1] !== ",") i = Math.max(i + 1, s.mate[i + 1])
  }
  return found
}

function javascript(s) {
  const rows = [], links = [], exported = new Map(), skip = new Uint8Array(s.t.length)
  const { t, mate } = s
  const share = (name, as) => { if (!exported.has(name)) exported.set(name, new Set()); exported.get(name).add(as) }
  const declare = (name, from, to, more) => rows.push({ name, line: s.line[from], end: s.lastLine[to - 1], from, to, ...more })

  function object(open, from, to) {
    let first = open + 1
    for (let i = open + 1; i <= mate[open]; i++) {
      if (i < mate[open] && t[i] !== ",") { if (mate[i] > i) i = mate[i]; continue }
      let key = first
      while (["async", "get", "set", "*"].includes(t[key]) && t[key + 1] !== ":" && t[key + 1] !== "(" && key + 1 < i) key++
      if (key < i && isWord(t[key])) {
        if (key + 1 === i) share(t[key], t[key])
        else if (t[key + 1] === ":" && key + 3 === i && isWord(t[key + 2])) share(t[key + 2], t[key])
        else { declare(t[key], first, i); share(t[key], t[key]) }
      } else if (key < i) { declare("default", from, to); share("default", "default") }
      first = i + 1
    }
  }

  for (const [from, to] of split(s, 0, t.length, false)) {
    let i = from
    while (t[i] === "@" && i < to) { i += 2; while (t[i] === ".") i += 2; if (t[i] === "(" && mate[i] > i) i = mate[i] + 1 }
    const open = t[i] === "export"
    if (open) i++
    if (open && (t[i] === "{" || t[i] === "*" || (t[i] === "type" && t[i + 1] === "{"))) {
      const brace = t[i] === "type" ? i + 1 : i
      if (t[brace] === "{" && mate[brace] > 0 && t[mate[brace] + 1] !== "from") {
        for (const [local, as] of clause(s, brace)) share(local, as)
      }
      skip.fill(1, from, to)
      continue
    }
    if (open && t[i] === "=" && isWord(t[i + 1])) { share(t[i + 1], "default"); continue }
    const isDefault = open && t[i] === "default"
    if (isDefault) i++
    while (["async", "abstract", "declare"].includes(t[i]) && isWord(t[i + 1]) && i + 1 < to) i++
    if (t[i] === "const" && t[i + 1] === "enum") i++
    const kind = t[i]
    if (["const", "let", "var"].includes(kind)) {
      for (let k = i + 1, start = true; k < to; k++) {
        if (start) {
          const names = isWord(t[k]) ? [t[k]] : (t[k] === "{" || t[k] === "[") && mate[k] > k ? pattern(s, k) : []
          for (const name of names) { declare(name, from, to); if (open) share(name, name) }
          start = false
        }
        if (mate[k] > k) k = mate[k]
        if (t[k] === ",") start = true
      }
    } else if (["function", "class", "enum", "interface", "type", "namespace", "module"].includes(kind) && (isWord(t[i + 1]) || t[i + 1] === "*" || isDefault)) {
      const at = t[i + 1] === "*" ? i + 2 : i + 1
      const named = isWord(t[at]) && t[at] !== "extends"
      if (!named && !isDefault) continue
      const name = named ? t[at] : "default"
      declare(name, from, to)
      if (open) share(name, isDefault ? "default" : name)
      if (kind === "class") {
        let body = at
        while (body < to && t[body] !== "{") body = t[body] === "(" && mate[body] > body ? mate[body] + 1 : body + 1
        if (body < to && mate[body] > body) {
          for (const [a, b] of split(s, body + 1, mate[body], true)) {
            let k = a
            while (k < b && (["*", "#", "@"].includes(t[k]) || (/^(?:static|async|get|set|public|private|protected|readonly|override|abstract|declare|accessor)$/.test(t[k]) && (isWord(t[k + 1]) || ["*", "#"].includes(t[k + 1]))))) {
              if (t[k] === "@") { k += 2; while (t[k] === ".") k += 2; if (t[k] === "(" && mate[k] > k) k = mate[k] + 1 } else k++
            }
            if (k < b && isWord(t[k]) && t[k] !== "constructor") declare(t[k], a, b, { owner: name })
          }
        }
      }
    } else if (isDefault) {
      if (isWord(t[i]) && (i + 1 === to || t[i + 1] === ";")) share(t[i], "default")
      else if (i < to) { declare("default", from, to); share("default", "default") }
    } else {
      const base = t[i] === "module" && t[i + 1] === "." && t[i + 2] === "exports" ? i + 3 : t[i] === "exports" ? i + 1 : -1
      if (base < 0) continue
      const member = t[base] === "." && isWord(t[base + 1]) && t[base + 2] === "=" ? t[base + 1] : null
      const value = member ? base + 3 : t[base] === "=" ? base + 1 : -1
      if (value < 0) continue
      const lone = isWord(t[value]) && (value + 1 === to || t[value + 1] === ";")
      if (lone) share(t[value], member ?? "default")
      else if (!member && t[value] === "{" && mate[value] > value) object(value, from, to)
      else { declare(member ?? "default", from, to); share(member ?? "default", member ?? "default") }
    }
  }

  const link = (from, to, target, details) => links.push({ target, from, to, line: s.line[from], names: [], whole: null, ...details })
  for (let i = 0; i < t.length; i++) {
    if ((t[i] !== "import" && t[i] !== "export" && t[i] !== "require") || t[i - 1] === "." || t[i + 1] === ":") continue
    // require("x") and import("x"), with an optional binding or member.
    if (t[i + 1] === "(" && s.values.has(i + 2)) {
      if (t[i] === "export") continue
      const target = s.values.get(i + 2)
      let after = i + 4, left = i - 1
      if (t[left] === "await") left--
      if (t[left] === "(" && t[after] === ")") { left--; after++ }
      const member = (t[after] === "." || t[after] === "?.") && isWord(t[after + 1]) ? t[after + 1] : null
      const more = member === "then" && t[i] === "import" ? {} : member ? { member, at: after + 1 } : t[after] === "(" && t[i] === "require" ? { member: "default", at: i } : {}
      if (t[left] === "=" && t[left - 1] === "}" && mate[left - 1] >= 0 && !member) {
        const open = mate[left - 1]
        skip.fill(1, open, after)
        link(open, after, target, { names: clause(s, open), commonjs: true })
      } else if (t[left] === "=" && isWord(t[left - 1]) && ["const", "let", "var", "import"].includes(t[left - 2])) {
        skip.fill(1, left - 1, after)
        link(left - 1, after, target, member && !["(", ".", "?."].includes(t[after + 2]) ? { names: [[member, t[left - 1]]] } : member ? more : { whole: [t[left - 1]], commonjs: t[i] === "require" })
      } else link(i, after, target, more)
      continue
    }
    if (t[i] === "require" || t[i + 1] === "(" || t[i + 1] === ".") continue
    if (s.values.has(i + 1)) { if (t[i] === "import") link(i, i + 2, s.values.get(i + 1), {}); continue }
    let k = i + 1, brace = -1
    const names = []
    let whole = null, star = false
    if (t[k] === "type" && t[k + 1] !== "from" && t[k + 1] !== ",") k++
    for (; k < t.length && t[k] !== "from"; k++) {
      if (t[k] === "{" && mate[k] > k && brace < 0) { brace = k; k = mate[k] }
      else if (t[k] === "*") { if (t[k + 1] === "as") { whole = [t[k + 2]]; k += 2 } else star = true }
      else if (isWord(t[k]) && !hard.has(t[k]) && t[i] === "import" && !names.length) names.push(["default", t[k]])
      else if (t[k] !== ",") break
    }
    if (t[k] !== "from" || !s.values.has(k + 1)) continue
    if (brace >= 0) names.push(...clause(s, brace))
    skip.fill(1, i, k + 2)
    link(i, k + 2, s.values.get(k + 1), { names, whole, star, ...(t[i] === "export" && { reexport: true }) })
    i = k + 1
  }
  return { rows, links, exported, skip }
}

function pythonic(s, file) {
  const { t, mate } = s
  const rows = [], links = [], skip = new Uint8Array(t.length)
  // Logical lines with their indentation.
  const logical = []
  for (let i = 0; i < t.length;) {
    let k = i
    for (; k < t.length; k++) {
      if (mate[k] > k) k = mate[k]
      if (k + 1 >= t.length || (s.line[k + 1] > s.lastLine[k] && t[k] !== "\\") || t[k] === ";") break
    }
    logical.push({ from: i, to: Math.min(k + 1, t.length), indent: i && t[i - 1] === ";" ? logical.at(-1).indent : s.column[i] })
    i = k + 1
  }
  // Each block ends before the next line indented no deeper than its header.
  const open = []
  logical.forEach((row, i) => {
    while (open.length && logical[open.at(-1)].indent >= row.indent) logical[open.pop()].until = i
    open.push(i)
  })
  for (const i of open) logical[i].until = logical.length
  const scopes = []
  let owner = null, decorated = -1
  logical.forEach((row, i) => {
    let k = row.from
    if (t[k] === "@") { if (decorated < 0) decorated = k; return }
    const from = decorated < 0 ? row.from : decorated
    decorated = -1
    if (t[k] === "async") k++
    const to = logical[row.until - 1].to
    const defines = t[k] === "def" || t[k] === "class"
    if (t[k] === "def" && t[k + 2] === "(") scopes.push({ open: k + 2, from: k + 2, to })
    if (owner && (row.indent <= owner.indent || i >= owner.until)) owner = null
    const member = owner && row.indent === owner.inner
    if (!row.indent || member) {
      const name = defines ? t[k + 1] : isWord(t[k]) && ["=", ":"].includes(t[k + 1]) ? t[k] : null
      if (name && !/^(?:else|try|finally|__init__)$/.test(name)) rows.push({ name, line: s.line[from], end: s.lastLine[to - 1], from, to, ...(member && { owner: owner.name }) })
      if (!row.indent && t[k] === "class") owner = { name: t[k + 1], indent: 0, inner: logical[i + 1]?.indent, until: row.until }
    }
    const link = (dots, parts, details) => links.push({ dots, parts, from: row.from, to: row.to, line: s.line[row.from], names: [], whole: null, ...details })
    if (t[k] === "from") {
      let dots = 0
      const parts = []
      for (k++; k < row.to && t[k] !== "import"; k++) { if (t[k] === "...") dots += 3; else if (t[k] === ".") { if (!parts.length) dots++ } else if (isWord(t[k])) parts.push(t[k]) }
      if (t[k] !== "import") return
      skip.fill(1, row.from, row.to)
      const names = []
      let star = false
      for (k++; k < row.to; k++) {
        if (t[k] === "*") star = true
        if (!isWord(t[k])) continue
        const local = t[k + 1] === "as" ? t[k + 2] : t[k]
        names.push([t[k], local])
        if (t[k + 1] === "as") k += 2
      }
      link(dots, parts, { names, star, ...(/(?:^|\/)__init__\.pyi?$/.test(file) && { reexport: true }) })
      // The imported name can itself be a module.
      for (const [name, local] of names) link(dots, [...parts, name], { whole: [local], module: true })
    } else if (t[k] === "import") {
      skip.fill(1, row.from, row.to)
      for (k++; k < row.to; k++) {
        const parts = []
        for (; k < row.to && t[k] !== "," && t[k] !== "as"; k++) if (isWord(t[k])) parts.push(t[k])
        const as = t[k] === "as" ? t[k + 1] : null
        if (as) k += 2
        if (parts.length) link(0, parts, { whole: as ? [as] : parts })
      }
    }
  })
  const exported = new Map(rows.filter(row => !row.owner).map(row => [row.name, new Set([row.name])]))
  return { rows, links, exported, skip, scopes }
}

const controls = set("if for while switch with")

// Ranges where a Python parameter or local assignment hides a module-level name.
function pythonShadows(s, scopes, spots) {
  const { t, up } = s
  const found = [], bindings = new Set()
  let steps = 0
  for (const i of spots) {
    // The innermost function decides. Scopes are listed in source order.
    let scope
    for (const row of scopes) {
      if (row.from > i || ++steps > 2e6) break
      if (i < row.to) scope = row
    }
    if (!scope) continue
    const last = t[i - 1]
    const parameter = up[i] === scope.open && ["(", ",", "*"].includes(last)
    const startsLine = s.line[i - 1] < s.line[i]
    const assigned = up[i] < 0 && ((t[i + 1] === "=" && startsLine) || last === "for" || last === "as")
    if (!parameter && !assigned) continue
    bindings.add(i)
    found.push([scope.from, scope.to])
  }
  return { found, bindings }
}

// Ranges where a nested declaration or parameter hides a module-level name.
function scriptShadows(s, spots) {
  const { t, mate, up } = s
  const found = [], bindings = new Set()
  const block = i => { let b = up[i]; while (b >= 0 && t[b] !== "{") b = up[b]; return b < 0 ? null : [b, mate[b] < 0 ? t.length : mate[b]] }
  // The separator ending the expression at each token, computed once from the right.
  let ends
  function expressionEnd(i) {
    if (!ends) {
      ends = new Int32Array(t.length)
      const near = new Map()
      for (let k = t.length - 1; k >= 0; k--) {
        const level = up[k]
        const line = level < 0 || t[level] === "{"
        if (line && k + 1 < t.length && s.line[k + 1] > s.lastLine[k] && !lastJoins.has(t[k]) && !nextJoins.has(t[k + 1])) near.set(level, k + 1)
        if (t[k] === "," || t[k] === ";") near.set(level, k)
        ends[k] = near.get(level) ?? (level >= 0 && mate[level] > 0 ? mate[level] : t.length)
      }
    }
    return i < t.length ? ends[i] : t.length
  }
  for (const i of spots) {
    const last = t[i - 1], next = t[i + 1]
    if (next === "=>") {
      bindings.add(i)
      found.push([i, t[i + 2] === "{" && mate[i + 2] > 0 ? mate[i + 2] : expressionEnd(i + 2)])
      continue
    }
    // Climb out of a destructuring pattern to whatever introduces it.
    let outer = i, open = up[i]
    const key = next === ":" && t[open] === "{"
    for (let depth = 0; depth < 32 && open >= 0 && (t[open] === "{" || t[open] === "[") && ["(", ",", "const", "let", "var", "{", "[", ":", "..."].includes(t[open - 1]); depth++) { outer = open; open = up[open] }
    const nested = outer !== i
    const head = t[outer - 1]
    if (["const", "let", "var", "function", "class"].includes(head) || (head === "*" && t[outer - 2] === "function")) {
      if (key || (nested && !["{", "[", ",", ":", "..."].includes(last))) continue
      bindings.add(i)
      if (open >= 0 && t[open] === "(" && mate[open] > 0) {
        const body = mate[open] + 1
        found.push([open, t[body] === "{" ? mate[body] : body + 64])
      } else {
        // A module-level declaration is the name itself, not a hidden copy.
        const inside = block(outer)
        if (inside) found.push(inside)
      }
      continue
    }
    if (open < 0 || t[open] !== "(" || mate[open] < 0 || key || controls.has(t[open - 1])) continue
    if (!["(", ",", "...", "{", "[", ...(nested ? [":"] : [])].includes(last)) continue
    let body = mate[open] + 1
    if (t[body] === ":") for (let n = 0; n < 64 && body < t.length && t[body] !== "=>" && t[body] !== ";" && !(t[body] === "{" && t[body - 1] !== ":"); n++) body = Math.max(body + 1, t[body] === "{" ? mate[body] + 1 : 0)
    if (t[body] !== "{" && t[body] !== "=>") continue
    bindings.add(i)
    if (t[body] === "=>") body++
    const end = t[body] === "{" ? mate[body] : expressionEnd(body)
    found.push([open, end < 0 ? t.length : end])
  }
  return { found, bindings }
}

// Describe one file. Reference lookups are indexed by name on first use.
export function analyze(text, file) {
  const py = isPython(file)
  const s = scan(text, py)
  const facts = py ? pythonic(s, file) : javascript(s)
  const { t } = s
  const tops = facts.rows.filter(row => !row.owner).sort((a, b) => a.from - b.from)
  let index
  function spots(name) {
    if (!index) {
      index = new Map()
      t.forEach((value, i) => { if (isWord(value)) { const list = index.get(value); if (list) list.push(i); else index.set(value, [i]) } })
    }
    return index.get(name) ?? []
  }
  function property(i) {
    const last = t[i - 1], next = t[i + 1]
    if (last === "." || last === "?." || last === "#") return true
    if (py) return next === "=" && t[s.up[i]] === "("
    if (next === ":" && (last === "{" || last === ",")) return true
    return next === "(" && ["{", ",", ";", "}", "async", "get", "set", "static", "*"].includes(last) && s.mate[i + 1] > 0 && t[s.mate[i + 1] + 1] === "{"
  }
  // Uses of a module-level name, excluding members, keys, imports and shadowed scopes.
  function references(name) {
    const all = spots(name).filter(i => !facts.skip[i] && !property(i))
    const { found, bindings } = py ? pythonShadows(s, facts.scopes, all) : scriptShadows(s, all)
    found.sort((a, b) => a[0] - b[0])
    let at = 0, until = -1
    return all.filter(i => {
      while (at < found.length && found[at][0] <= i) until = Math.max(until, found[at++][1])
      return i >= until && !bindings.has(i)
    })
  }
  // Uses of parts such as ns or pkg.module. A member name restricts the match.
  function members(parts, name) {
    return references(parts[0]).filter(i => parts.slice(1).every((part, n) => t[i + 1 + 2 * n] === "." && t[i + 2 + 2 * n] === part))
      .map(i => i + 2 * parts.length - 1)
      .filter(i => ["?.", "."].includes(t[i]) && t[i + 1] === name).map(i => i + 1)
  }
  const escapes = part => references(part).filter(i => t[i + 1] !== "." && t[i + 1] !== "?.")
  function around(i) {
    let low = 0, high = tops.length
    while (low < high) { const mid = (low + high) >> 1; if (tops[mid].from <= i) low = mid + 1; else high = mid }
    const found = []
    for (let k = low - 1; k >= 0 && tops[k].from >= tops[low - 1].from; k--) if (i < tops[k].to) found.push(tops[k])
    return found
  }
  const codeLines = new Set()
  t.forEach((_, i) => { for (let n = s.line[i]; n <= s.lastLine[i]; n++) codeLines.add(n) })
  const importLines = new Set()
  t.forEach((_, i) => { if (facts.skip[i]) importLines.add(s.line[i]) })
  return { rows: facts.rows, links: facts.links, exported: facts.exported, balanced: s.balanced, notes: s.notes, codeLines, importLines,
    lineOf: i => s.line[i], anywhere: spots, references, members, escapes, around, defines: name => tops.some(row => row.name === name) }
}

const scripts = [".ts", ".tsx", ".mts", ".cts", ".d.ts", ".js", ".jsx", ".mjs", ".cjs", ".json"]
const emitted = { ".js": [".ts", ".tsx", ".jsx"], ".jsx": [".tsx"], ".mjs": [".mts"], ".cjs": [".cts"] }

// Resolve an import to one known file, or say why it stays open.
export function resolver(known) {
  const modules = new Map(), roots = new Set()
  for (const file of known) {
    if (file.includes("/")) roots.add(file.split("/")[0])
    if (!isPython(file)) continue
    const module = file.replace(python, "").replace(/(?:^|\/)__init__$/, "")
    const last = module.split("/").at(-1)
    modules.set(last, [...(modules.get(last) ?? []), { module, file }])
  }
  function script(base) {
    if (known.has(base)) return base
    const ext = path.posix.extname(base)
    for (const other of emitted[ext] ?? []) if (known.has(base.slice(0, -ext.length) + other)) return base.slice(0, -ext.length) + other
    for (const other of scripts) if (known.has(base + other)) return base + other
    for (const other of scripts) if (known.has(path.posix.join(base, "index" + other))) return path.posix.join(base, "index" + other)
  }
  return (file, link) => {
    const dir = path.posix.dirname(file)
    if (link.parts) {
      const rows = modules.get(link.parts.at(-1) ?? path.posix.join(dir, "../".repeat(link.dots - 1)).replace(/\/$/, "").split("/").at(-1)) ?? []
      if (link.dots) {
        const base = path.posix.join(dir, "../".repeat(link.dots - 1), ...link.parts).replace(/\/$/, "")
        return { path: rows.find(row => row.module === (base === "." ? "" : base))?.file }
      }
      // An absolute module may sit below a source root. Accept a unique suffix only.
      const name = link.parts.join("/")
      const fits = rows.filter(row => row.module === name || row.module.endsWith("/" + name))
      return fits.length > 1 ? { several: fits.map(row => row.file) } : { path: fits[0]?.file }
    }
    if (/^\.{1,2}(?:\/|$)/.test(link.target)) return { path: script(path.posix.join(dir, link.target).replace(/\/$/, "") || ".") }
    // A project alias is only a hint. Its mapping lives in tool configuration.
    const [head, ...tail] = link.target.split("/")
    if (tail.length && (/^(?:@|~|[#$].*)$/.test(head) || roots.has(head))) return { alias: tail.join("/").replace(code, "") }
    return {}
  }
}
