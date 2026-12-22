import { attach } from "./candidates.mjs"
import { words } from "./search.mjs"

function overlap(text, query) {
  const tokens = new Set(words(text))
  return query.terms.filter(t => tokens.has(t) || tokens.has(query.aliases.get(t))).length
}

const contains = (range, line) => range.start <= line && line <= range.end

// A block is navigation metadata. Only the short span counts as cited evidence.
export function citeBlock(hit, block) {
  if (!block || !contains(block, hit.line)) return
  const { kind, start, end } = block
  hit.block = { kind, start, end }
  const first = Math.max(start, Math.min(hit.line - 3, end - 6))
  hit.span = { start: first, end: Math.min(first + 6, end) }
}

function choose(blocks, hit) {
  const current = blocks.find(b => contains(b, hit.line))
  let best = current
  for (const block of blocks) {
    if (block.score >= 2 && (!best || block.score > best.score)) best = block
  }
  return best
}

export function sourceBlock(hit, nodes, text, query, offset, groups) {
  const blocks = []
  const original = new Set(hit.symbol ? words(hit.symbol) : [])
  const required = query.terms.filter(t => original.has(t))
  const explicit = query.literal.split(/[^\w$]+/).includes(hit.symbol)
  for (const { node, parent } of nodes) {
    let name, owner
    if (node.type === "FunctionDeclaration") {
      name = node.id?.name
      owner = parent
    } else if (parent?.node.type === "VariableDeclarator" && /FunctionExpression$/.test(node.type)) {
      name = parent.node.id.name
      owner = parent.parent.parent
    }
    if (!name || !["Program", "ExportNamedDeclaration", "ExportDefaultDeclaration"].includes(owner?.node.type)) continue
    const start = node.loc.start.line + offset
    const end = node.loc.end.line + offset
    groups?.push({ owner: node, kind: "function", start, end, score: overlap(name, query) })
    // Only substitute a sibling sharing the original name's query terms.
    const sameBlock = start <= hit.line && hit.line <= end
    if (!sameBlock) {
      if (explicit || hit.basis !== "definition" || !required.length) continue
      const tokens = new Set(words(name))
      if (!required.every(t => tokens.has(t))) continue
    }
    const score = overlap(name, query)
    blocks.push({ kind: "function", start, end, name,
      score: score * 2 + overlap(text.slice(node.start, node.end), query) })
  }
  const block = choose(blocks, hit)
  if (block && hit.basis === "definition" && !contains(block, hit.line)) {
    hit.line = block.start
    hit.symbol = block.name
  }
  return block
}

export function testBlocks(nodes, query) {
  const blocks = []
  for (const { node } of nodes) {
    if (node.type !== "CallExpression" || !["it", "test"].includes(node.callee.name)) continue
    const [title, options] = node.arguments
    if (typeof title?.value !== "string" || options?.properties?.some(p => ["skip", "todo"].includes(p.key?.name))) continue
    blocks.push({ owner: node.arguments.at(-1), kind: "test", start: node.loc.start.line, end: node.loc.end.line,
      score: overlap(title.value, query) })
  }
  return blocks
}

export function testBlockAt(blocks, line) {
  return blocks.find(b => contains(b, line))
}

// Python support is deliberately lexical. Never infer an imported assertion binding.
export function pythonBlock(hit, text, query, collect) {
  const lines = text.split("\n")
  const blocks = []
  for (let i = 0; i < lines.length; i++) {
    const header = /^( *)(?:async )?def (\w+)\s*\(/.exec(lines[i])
    if (!header || (hit.kind === "test" && !header[2].startsWith("test"))) continue
    let disabled = false
    for (let j = i - 1; j >= 0 && lines[j].trim().startsWith("@"); j--) {
      if (/\bskip(?:if|unless)?\b/i.test(lines[j])) disabled = true
    }
    if (disabled) continue
    let end = i + 1
    while (end < lines.length && (!lines[end].trim() || lines[end].search(/\S/) > header[1].length)) end++
    while (end > i + 1 && !lines[end - 1].trim()) end--
    blocks.push({ start: i + 1, end, kind: hit.kind === "test" ? "test" : "function",
      score: overlap(header[2], query) })
    i = end - 1
  }
  const block = hit.kind === "test" ? choose(blocks, hit) : blocks.find(b => contains(b, hit.line))
  if (collect) {
    for (const b of blocks) {
      b.rows = [{ line: b.start, role: b.kind, score: 0 }]
      pythonStatement(hit, b, lines, query, b.rows)
    }
  }
  if (!block) {
    if (collect) attach(hit, blocks)
    return
  }
  if (hit.kind === "test") {
    let best = -1
    for (let line = block.start + 1; line <= block.end; line++) {
      const body = lines[line - 1].trim()
      if (!/^(?:assert\b|self\.assert\w+\()/.test(body)) continue
      const score = overlap(body, query)
      if (score > best) {
        best = score
        hit.line = line
        hit.role = "check"
      }
    }
  }
  if (hit.kind === "source") pythonStatement(hit, block, lines, query)
  citeBlock(hit, block)
  if (collect) attach(hit, blocks)
}

// Stay inside a lexical Python definition and require evidence beyond its name.
// Prefer leaving the declaration alone when a multiline string obscures the body.
function pythonStatement(hit, block, lines, query, rows) {
  if (!rows && (hit.basis !== "definition" || hit.line !== block.start || !hit.symbol)) return
  const name = new Set(rows ? [] : words(hit.symbol))
  const terms = query.terms.filter(term => !name.has(term))
  if (!terms.length) return
  let best, nestedIndent, quote
  for (let line = block.start + 1; line <= block.end; line++) {
    const raw = lines[line - 1]
    const body = raw.trim()
    if (!body || body.startsWith("#")) continue
    if (quote) {
      if (body.includes(quote)) quote = undefined
      continue
    }
    const triple = body.match(/"""|'''/)
    if (triple) {
      if (!body.includes(triple[0], triple.index + 3)) quote = triple[0]
      continue
    }
    const indent = raw.search(/\S/)
    if (nestedIndent !== undefined && indent > nestedIndent) continue
    nestedIndent = undefined
    if (/^(?:async )?(?:def|class)\s/.test(body)) {
      nestedIndent = indent
      continue
    }
    const code = body.split("#", 1)[0]
    const guard = /^(?:if|elif|while|case)\b/.test(code)
    let role
    if (rows && block.kind === "test") {
      if (/^(?:assert\b|self\.assert\w+\()/.test(code)) rows.push({ line, role: "check", score: 1 + overlap(code, query) })
      continue
    }
    if (guard) role = "guard"
    else if (/^return\b/.test(code)) role = "return"
    else if (/^raise\b/.test(code)) role = "throw"
    else if (/^[\w.]+\s*=(?!=)/.test(code)) role = "write"
    else if (/^(?:await )?[\w.]+\s*\(/.test(code)) role = "call"
    else continue
    const tokens = new Set(words(code))
    const matched = terms.filter(t => tokens.has(t) || tokens.has(query.aliases.get(t)))
    if (rows) {
      rows.push({ line, role, score: 1 + matched.length })
      continue
    }
    if (!matched.length) continue
    const score = matched.length * 3 + Number(guard)
    if (!best || score > best.score) best = { line, matched, role, score }
  }
  if (!best) return
  hit.definitionLine = hit.line
  hit.line = best.line
  hit.matched = best.matched
  hit.role = best.role
  hit.basis = "statement"
}
