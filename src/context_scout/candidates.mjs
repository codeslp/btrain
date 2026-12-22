import { words } from "./search.mjs"

// Reserve the existing anchor and spread the remaining slots across blocks
// before taking a second location from any one block.
export function attach(hit, groups) {
  const primary = { line: hit.line, role: hit.role ?? hit.basis }
  if (hit.block) primary.block = hit.block
  const selected = new Map([[hit.line, primary]])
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
