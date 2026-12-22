import { words } from "./search.mjs"

// A lexical fallback is never a verified statement or a reason to move an anchor.
export function localWindow(hit, lines, query) {
  const rows = []
  for (let i = Math.max(0, hit.line - 13); i < Math.min(lines.length, hit.line + 12); i++) {
    const body = lines[i].trim()
    if (i + 1 === hit.line || body.length > 240) continue
    const branch = /^(?:if|elif|return|throw|raise|case|while)\b/.test(body)
    if (!branch && !/^[\w.$]+\s*(?:=(?!=)|\()/.test(body)) continue
    const tokens = new Set(words(body))
    const score = query.terms.filter(t => tokens.has(t)).length * 2 + Number(branch)
    rows.push({ line: i + 1, role: "lexical", score })
  }
  return rows.sort((a, b) => b.score - a.score).slice(0, 2).map(({ line, role }) => ({ line, role }))
}

// Keep two local production alternatives before diversifying across blocks.
// Test selection remains independent, including the original assertion anchor.
export function attach(hit, groups) {
  const primary = { line: hit.line, role: hit.role ?? hit.basis }
  if (hit.block) primary.block = hit.block
  const selected = new Map([[hit.line, primary]])
  if (hit.kind === "source") {
    const local = hit.block && groups.find(g => g.start === hit.block.start && g.end === hit.block.end)
    if (local) {
      const score = row => 2 * row.score + Number(["guard", "return", "throw"].includes(row.role))
      const rows = local.rows.filter(r => r.role !== "function").sort((a, b) => score(b) - score(a) || a.line - b.line)
      for (const { line, role } of rows) {
        if (!selected.has(line)) selected.set(line, { line, role, block: hit.block })
        if (selected.size === 3) break
      }
    } else {
      for (const row of hit.candidates ?? []) if (row.role === "lexical") selected.set(row.line, row)
    }
  }
  const ranked = groups.filter(g => g.score || g.start === hit.block?.start)
    .sort((a, b) => b.score - a.score || a.start - b.start).slice(0, 8)
  for (const group of ranked) {
    group.rows.sort((a, b) => b.score - a.score || a.line - b.line)
  }
  for (let i = 0; selected.size < 8 && ranked.some(g => i < g.rows.length); i++) {
    for (const { kind, start, end, rows } of ranked) {
      const row = rows[i]
      if (!row || selected.has(row.line)) continue
      selected.set(row.line, { line: row.line, role: row.role, block: { kind, start, end } })
      if (selected.size === 8) break
    }
  }
  hit.candidates = [...selected.values()]
}

const roles = {
  IfStatement: "guard", SwitchCase: "guard", ConditionalExpression: "guard",
  ReturnStatement: "return", ThrowStatement: "throw", VariableDeclarator: "initializer",
  AssignmentExpression: "write", ExpressionStatement: "call",
}

export function javascriptChoices(hit, nodes, blocks, code, query, offset) {
  const groups = new Map()
  for (const { owner, kind, start, end, score } of blocks) {
    if (!owner) continue
    groups.set(owner, { kind, start, end, score, rows: [{ line: start, role: kind, score: 0 }] })
  }
  // The AST walk is parent-first. A nested callback resets the owner.
  const owners = new Map()
  for (const entry of nodes) {
    const { node, parent } = entry
    if (/Function/.test(node.type)) {
      owners.set(entry, groups.get(node))
      continue
    }
    const group = owners.get(parent)
    if (!group) continue
    owners.set(entry, group)
    let role = roles[node.type]
    if (!role) continue
    const text = code.slice(node.start, Math.min(node.end, node.start + 512)).split("\n", 1)[0]
    if (group.kind === "test") {
      if (!/^(?:await\s+)?(?:assert|expect)\b/.test(text)) continue
      role = "check"
    } else if (role === "call" && !["CallExpression", "AwaitExpression"].includes(node.expression.type)) continue
    const tokens = new Set(words(text))
    const score = query.terms.filter(t => tokens.has(t) || tokens.has(query.aliases.get(t))).length
    group.rows.push({ line: node.loc.start.line + offset, role, score: score + 1 })
    group.score = Math.max(group.score, score)
  }
  attach(hit, [...groups.values()])
}
