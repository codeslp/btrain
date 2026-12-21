import { javascriptImport } from "./profiles/javascript.mjs"
import { linkSpecs } from "./profiles/specs.mjs"

// Join syntax seen in the same read pass. No directory traversal or module execution.
export function associate(hits, profiles, facts) {
  const symbols = new Map()
  for (const h of hits) {
    profiles.describe(h)
    if (h.basis !== "definition" || !h.symbol) continue
    if (!symbols.has(h.symbol)) symbols.set(h.symbol, [])
    symbols.get(h.symbol).push(h)
  }
  for (const defs of symbols.values()) {
    if (defs.length > 1) for (const def of defs) def.ambiguous = true
  }
  for (const h of hits) {
    const info = facts.get(h)
    if (!info || h.basis === "definition") continue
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

function isAssertion(entry) {
  let asserted = false
  for (let p = entry.parent; p; p = p.parent) {
    const n = p.node
    if (!asserted && /Function/.test(n.type)) return false
    if (n.type !== "CallExpression") continue
    const method = n.callee.type === "MemberExpression" && n.callee.property.name
    if (method === "skip" || method === "todo") return false
    const name = n.callee.type === "Identifier" ? n.callee.name : n.callee.object?.name
    if (["test", "it", "describe"].includes(name) && n.arguments.some(arg =>
      arg.type === "ObjectExpression" && arg.properties.some(prop => ["skip", "todo"].includes(prop.key?.name)))) return false
    if (name === "assert" || (name === "expect" && p.parent?.node.type === "MemberExpression")) asserted = true
  }
  return asserted
}

// Require a named import of the selected definition and a direct call inside an
// assertion. A file title, setup call or matching name in a different package is insufficient.
export function assertionLead(hit, nodes, definitions, facts) {
  const info = facts.get(hit)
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
  for (const entry of nodes) {
    const { node } = entry
    if (node.type !== "CallExpression" || node.callee.type !== "Identifier") continue
    const target = bindings.get(node.callee.name)
    if (!target || !isAssertion(entry)) continue
    info.target = target
    hit.line = node.loc.start.line
    hit.role = "assertion"
    hit.matched = [target.symbol]
    break
  }
}
