import { testBlockAt } from "./blocks.mjs"
import { javascriptImport } from "./profiles/javascript.mjs"
import { words } from "./search.mjs"
import { linkSpecs } from "./profiles/specs.mjs"

// Join syntax seen in the same read pass. No directory traversal or module execution.
export function associate(hits, profiles, facts) {
  const symbols = new Map()
  for (const h of hits) {
    profiles.describe(h)
    if ((!h.definitionLine && h.basis !== "definition") || !h.symbol) continue
    if (!symbols.has(h.symbol)) symbols.set(h.symbol, [])
    symbols.get(h.symbol).push(h)
  }
  for (const defs of symbols.values()) {
    if (defs.length > 1) for (const def of defs) def.ambiguous = true
  }
  for (const h of hits) {
    const info = facts.get(h)
    if (!info || h.definitionLine || h.basis === "definition") continue
    const candidates = new Set()
    for (const name of info.names) {
      for (const def of symbols.get(name) ?? []) {
        if (def.package === h.package) candidates.add(def)
      }
    }
    const modules = [...candidates].filter(def => {
      const module = def.path.replace(/\.(?:[cm]?[jt]sx?|pyi?)$/, "").replace(/\/(?:index|__init__)$/, "")
      const bound = info.bindings.has(def.symbol)
      const refs = bound ? [info.bindings.get(def.symbol)] : info.modules
      const linked = refs.some(ref => ref && (ref === module || (def.path.endsWith(".py") && module.endsWith("/" + ref))))
      if (bound && !linked) candidates.delete(def)
      return linked
    })
    const choices = modules.length ? modules : [...candidates]
    if (choices.length > 1) h.ambiguous = true
    if (choices.length !== 1) continue
    const def = choices[0]
    info.target = def
    if (!h.exact && h.kind === "test") {
      // A call bound by its own import outweighs two incidental lexical terms.
      const direct = modules.length && info.bindings.has(def.symbol) && h.role !== "import"
      h.score += direct ? 23 : modules.length ? 12 : 7
    }
  }
}

export function cite(sources, facts, profiles) {
  for (const h of sources) h.id = h.path + ":" + h.line
  for (const h of sources) {
    const target = facts.get(h)?.target
    if (target && sources.includes(target)) h.relatedTo = target.id
  }
  if (profiles.active.includes("specs")) linkSpecs(sources, facts)
}

function disabled(entry) {
  for (let p = entry.parent; p; p = p.parent) {
    const n = p.node
    if (n.type !== "CallExpression") continue
    const method = n.callee.type === "MemberExpression" && n.callee.property.name
    if (method === "skip" || method === "todo") return true
    const name = n.callee.type === "Identifier" ? n.callee.name : n.callee.object?.name
    if (["test", "it", "describe"].includes(name) && n.arguments.some(arg =>
      arg.type === "ObjectExpression" && arg.properties.some(prop => ["skip", "todo"].includes(prop.key?.name)))) return true
  }
  return false
}

// Only the actual operand supplies evidence. Messages and expected values are incidental.
function assertion(entry) {
  const { node, parent } = entry
  if (node.type !== "CallExpression" || !node.arguments.length) return
  const callee = node.callee
  if (callee.name === "assert" || (callee.object?.name === "assert" && !callee.computed &&
    /^(?:ok|equal|strictEqual|deepEqual|deepStrictEqual|notEqual|notStrictEqual|match)$/.test(callee.property.name))) return node
  if (callee.name !== "expect") return
  let matcher = parent
  while (matcher?.node.type === "MemberExpression" && !matcher.node.computed) {
    if (/^to[A-Z]/.test(matcher.node.property.name) && matcher.parent?.node.callee === matcher.node) return matcher.parent.node
    matcher = matcher.parent
  }
}

function unwrap(node) {
  while (node?.type === "AwaitExpression" || node?.type === "ChainExpression" || node?.type === "MemberExpression") {
    node = node.argument ?? node.expression ?? node.object
  }
  return node
}

// Restrict result tracking to a preceding const in the very same statement list.
function statementList(entry) {
  for (let p = entry.parent; p; p = p.parent) {
    if (/Function/.test(p.node.type)) return
    if (p.node.type === "BlockStatement" || p.node.type === "Program") return p.node
  }
}

export function assertionLead(hit, nodes, definitions, query, text, blocks) {
  const info = query.facts.get(hit)
  const bindings = new Map()
  for (const { node } of nodes) {
    if (node.type !== "ImportDeclaration") continue
    for (const spec of node.specifiers) {
      if (spec.type !== "ImportSpecifier") continue
      const name = spec.imported.name
      const module = javascriptImport(hit.path, "from " + JSON.stringify(node.source.value))
      if (!module) continue
      const target = definitions.find(d => d.symbol === name && d.package === hit.package &&
        d.path.replace(/\.[cm]?[jt]s$/, "").replace(/\/index$/, "") === module)
      if (target) bindings.set(spec.local.name, target)
    }
  }
  // A shadow anywhere in the file makes this shortcut too uncertain.
  for (const { node } of nodes) {
    if (node.type === "VariableDeclarator") bindings.delete(node.id.name)
    if (node.type === "CatchClause") bindings.delete(node.param?.name)
    if (node.params) for (const param of node.params) bindings.delete(param.name)
  }
  if (!bindings.size) return
  const results = new Map()
  for (const entry of nodes) {
    const { node, parent } = entry
    if (node.type !== "VariableDeclarator" || parent.node.kind !== "const" || !node.id.name) continue
    const call = node.init?.type === "AwaitExpression" ? node.init.argument : node.init
    if (call?.type !== "CallExpression" || !bindings.has(call.callee.name)) continue
    const block = statementList(entry)
    if (!block || parent.parent.node !== block) continue
    if (!results.has(block)) results.set(block, new Map())
    results.get(block).set(node.id.name, call)
  }
  let best
  for (const entry of nodes) {
    const check = assertion(entry)
    if (!check || disabled(entry)) continue
    const operand = entry.node.arguments[0]
    const actual = unwrap(operand)
    const call = actual.type === "Identifier" ? results.get(statementList(entry))?.get(actual.name) : actual
    if (call?.type !== "CallExpression" || call.start > actual.start) continue
    const target = bindings.get(call.callee.name)
    if (!target) continue
    const terms = new Set(words(text.slice(operand.start, Math.min(operand.end, operand.start + 512))))
    const name = new Set(words(target.symbol))
    const score = query.terms.filter(t => !name.has(t) && (terms.has(t) || terms.has(query.aliases.get(t)))).length
    // A specific test title can disambiguate two checks of the same import.
    const title = testBlockAt(blocks, check.loc.start.line)?.score ?? 0
    const priority = title >= 2 ? title : 0
    const direct = actual === call
    if (best && priority < best.priority) continue
    if (best && priority === best.priority && best.direct && !direct) continue
    if (!best || priority > best.priority || direct !== best.direct || score > best.score ||
      (score === best.score && check.start < best.check.start)) {
      best = { target, check, call, score, direct, operand, priority }
    }
  }
  if (!best) return
  info.target = best.target
  hit.line = best.operand.loc.start.line
  if (best.check.loc.start.line !== hit.line) hit.assertionLine = best.check.loc.start.line
  if (best.call.loc.start.line !== hit.line) hit.callLine = best.call.loc.start.line
  hit.role = "assertion"
  hit.matched = [best.target.symbol]
}
