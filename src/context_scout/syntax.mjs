import { javascriptChoices, localWindow } from "./candidates.mjs"
import { citeBlock, sourceBlock, testBlocks, testBlockAt, pythonBlock } from "./blocks.mjs"
import { createRequire } from "node:module"
import { words } from "./search.mjs"
import { limits } from "./contract.mjs"
import { assertionLead } from "./verification.mjs"

const require = createRequire(import.meta.url)
const maxBytes = 64 * 1024
const maxFiles = 3
const maxNodes = 16000

// Large modules get a single bounded top-level declaration, never a second read.
// The parser must still accept the complete window before a location can move.
function windowFor(hit, result) {
  if (result.bytes <= maxBytes) return { text: result.text, offset: 0 }
  if (hit.kind !== "source" || hit.path.endsWith(".py")) return
  let start = 0
  for (let i = 1; i < hit.line; i++) start = result.text.indexOf("\n", start) + 1
  const prefix = result.text.slice(start, start + maxBytes)
  if (!/^(?:export |async |function |const )/.test(prefix)) return
  const end = prefix.indexOf("\n}")
  if (end < 0) return
  const text = prefix.slice(0, end + 2)
  if (Buffer.byteLength(text) <= maxBytes) return { text, offset: hit.line - 1 }
}

// Keep the highest lexical candidates during the existing scan. Never reopen a file.
export function shortlist(query, collect) {
  if (query.exact || query.phrases.length) return
  const buckets = { source: [], test: [] }
  function consider(hit, result) {
    if (collect && hit.kind === "source" && /\.(?:[cm]?[jt]sx?|py)$/.test(hit.path)) {
      const rows = localWindow(hit, result.text.split("\n"), query)
      if (rows.length) hit.candidates = [{ line: hit.line, role: hit.role ?? hit.basis }, ...rows]
    }
    const bucket = buckets[hit.kind]
    if (!bucket || !/\.(?:[cm]?[jt]s|py)$/.test(hit.path)) return
    if (bucket.length === maxFiles && hit.score <= bucket.at(-1).hit.score) return
    const window = windowFor(hit, result)
    if (!window) return
    bucket.push({ hit, ...window })
    bucket.sort((a, b) => b.hit.score - a.hit.score)
    if (bucket.length > maxFiles) bucket.pop()
  }
  function refine(kind, stop) {
    const definitions = buckets.source.map(x => x.hit).filter(h => h.symbol && !h.ambiguous && !h.path.endsWith(".py"))
    for (const { hit, text, offset } of buckets[kind]) {
      if (stop()) break
      if (text.split("\n").some(line => line.length > limits.lineChars)) continue
      if (hit.path.endsWith(".py")) {
        pythonBlock(hit, text, query, collect)
        continue
      }
      const parsed = parse(text, hit.path)
      if (!parsed) {
        hit.syntax = "fallback"
        continue
      }
      const nodes = walk(parsed.tree, stop)
      if (!nodes) {
        hit.syntax = "fallback"
        continue
      }
      if (kind === "test") {
        const blocks = testBlocks(nodes, query)
        if (definitions.length) assertionLead(hit, nodes, definitions, query, parsed.code, blocks)
        citeBlock(hit, testBlockAt(blocks, hit.line))
        if (collect) javascriptChoices(hit, nodes, blocks, parsed.code, query, offset)
      } else {
        const groups = collect ? [] : undefined
        const block = sourceBlock(hit, nodes, parsed.code, query, offset, groups)
        statement(hit, nodes, parsed.code, query, offset)
        citeBlock(hit, block)
        if (collect) javascriptChoices(hit, nodes, groups, parsed.code, query, offset)
      }
    }
  }
  return { consider, refine }
}

function parse(text, file) {
  let parse
  try { parse = require("acorn").parse } catch { return }
  const options = { ecmaVersion: "latest", sourceType: "module", locations: true, allowReturnOutsideFunction: true }
  // Keep offsets and newlines intact. Never score words in comments or stripped types.
  function parseCode(source) {
    const comments = []
    const tree = parse(source, { ...options, onComment: comments })
    if (!comments.length) return { tree, code: source }
    const chars = source.split("")
    for (const { start, end } of comments) {
      for (let i = start; i < end; i++) if (chars[i] !== "\n" && chars[i] !== "\r") chars[i] = " "
    }
    return { tree, code: chars.join("") }
  }
  try {
    return parseCode(text)
  } catch {
    if (!file.endsWith("ts")) return
    try {
      const strip = require("node:module").stripTypeScriptTypes
      if (strip) return parseCode(strip(text, { mode: "strip" }))
    } catch {
      // Unsupported TS syntax retains the original lexical candidate.
    }
  }
}

function walk(root, stop) {
  const queue = [{ node: root }]
  for (let i = 0; i < queue.length; i++) {
    if (queue.length > maxNodes || (i % 128 === 0 && stop())) return
    const parent = queue[i]
    for (const value of Object.values(parent.node)) {
      if (Array.isArray(value)) {
        for (const node of value) if (node?.type) queue.push({ node, parent })
      } else if (value?.type) queue.push({ node: value, parent })
    }
  }
  return queue
}

function enclosing(entry) {
  for (let p = entry.parent; p; p = p.parent) {
    if (/^(?:ArrowFunctionExpression|FunctionDeclaration|FunctionExpression)$/.test(p.node.type)) return p
  }
}

// A predicate controls its consequent. Do not borrow a stronger match from a
// neighboring or nested function, or cite a declaration as an executed branch.
function statement(hit, nodes, text, query, offset) {
  if (!hit.symbol || hit.basis !== "definition") return
  const fn = nodes.find(({ node, parent }) => node.loc.start.line + offset === hit.line &&
    ((node.type === "FunctionDeclaration" && node.id?.name === hit.symbol) ||
     (parent?.node.type === "VariableDeclarator" && parent.node.id.name === hit.symbol &&
      ["ArrowFunctionExpression", "FunctionExpression"].includes(node.type))))
  if (!fn) return
  const name = new Set(words(hit.symbol))
  const weight = terms => terms.reduce((sum, t) => sum + (name.has(t) ? 1 : 3), 0)
  let best
  const returned = new Set(nodes.filter(e => e.node.type === "ReturnStatement" &&
    e.node.argument?.type === "Identifier" && e.parent?.node === fn.node.body).map(e => e.node.argument.name))
  for (const entry of nodes) {
    const { node } = entry
    const guard = ["IfStatement", "ConditionalExpression", "SwitchCase", "WhileStatement"].includes(node.type)
    let action = node.type === "ExpressionStatement" ? node.expression : null
    if (action?.type === "AwaitExpression") action = action.argument
    let expr, role
    if (guard) { expr = node.test; role = "guard" }
    else if (node.type === "ThrowStatement") { expr = node.argument; role = "throw" }
    else if (node.type === "ReturnStatement") { expr = node.argument; role = "return" }
    else if (node.type === "VariableDeclarator" && node.init && !/Function/.test(node.init.type)) {
      const returnedBinding = entry.parent.node.kind === "const" && entry.parent.parent?.node === fn.node.body &&
        returned.has(node.id.name) && words(node.id.name).filter(t => !name.has(t) && query.terms.includes(t)).length >= 2
      expr = returnedBinding ? node : node.init
      role = "initializer"
    } else if (action?.type === "AssignmentExpression") {
      // Score both the destination and the computed value, but not a deferred body.
      expr = /Function/.test(action.right.type) ? action.left : action
      role = "write"
    }
    else if (action?.type === "CallExpression") {
      expr = action.callee
      // Only simple arguments with two distinctive terms can move a citation.
      for (const arg of action.arguments) {
        if (!["Identifier", "MemberExpression"].includes(arg.type) || arg.end - arg.start > 128) continue
        const value = text.slice(arg.start, arg.end)
        if (!/^[\w$.]+$/.test(value)) continue
        const tokens = new Set(words(value))
        if (query.terms.filter(t => !name.has(t) && tokens.has(t)).length >= 2) {
          expr = arg
          break
        }
      }
      role = "call"
    }
    if (!expr || node.loc.start.line + offset === hit.line || expr.end - expr.start > 512 || enclosing(entry) !== fn) continue
    // Repeating the declaration name is weaker than matching the requested behavior.
    const lines = text.slice(expr.start, expr.end).split("\n")
    const matches = lines.map(line => {
      const tokens = new Set(words(line))
      return query.terms.filter(t => tokens.has(t) || tokens.has(query.aliases.get(t)))
    })
    const matched = [...new Set(matches.flat())]
    if (!matched.length) continue
    const score = weight(matched) + (guard ? 2 : 0)
    const strongest = matches.reduce((i, terms, j) => weight(terms) > weight(matches[i]) ? j : i, 0)
    const parent = entry.parent.node.type === "BlockStatement" ? entry.parent.parent?.node : entry.parent.node
    const controlled = !guard && parent?.type === "IfStatement" &&
      (parent.consequent === node || parent.consequent === entry.parent.node)
    const line = controlled ? parent.loc.start.line : expr.loc.start.line + strongest
    if (!best || score > best.score || (score === best.score && line < best.line)) {
      best = { line, score, matched, effect: controlled && node.loc.start.line, role: controlled ? "guard" : role }
    }
  }
  if (!best && query.terms.includes("return")) {
    const exits = nodes.filter(e => e.node.type === "ReturnStatement" && enclosing(e) === fn)
    const line = exits[0]?.node.loc.start.line
    if (exits.length === 1 && line + offset !== hit.line) best = { line, role: "return", matched: ["return"] }
  }
  if (!best) return
  if (best.effect && best.effect !== best.line) hit.effectLine = best.effect + offset
  hit.definitionLine = hit.line
  hit.line = best.line + offset
  hit.basis = "statement"
  hit.role = best.role
  hit.matched = best.matched
}
