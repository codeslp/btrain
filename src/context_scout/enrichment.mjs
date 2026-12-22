// A caller's hint may annotate an existing location only. Never trust supplied prose.
export function annotate(sources, leads) {
  for (const lead of leads.slice(0, 20)) {
    const hit = sources.find(h => h.path === lead?.path && h.line === lead.line &&
      h.symbol && h.symbol === lead.symbol && h.basis === "definition")
    if (hit) hit.hintMatched = true
  }
}
