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
