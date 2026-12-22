export function linkSpecs(sources, facts) {
  const specs = sources.filter(h => h.spec && !/-(?:tasks|implementation-plan|plan)\.md$/.test(h.path))
  for (const hit of sources) {
    const number = hit.spec ?? facts.get(hit)?.spec
    if (!number) continue
    const candidates = specs.filter(h => h.spec === number && h !== hit)
    if (candidates.length === 1) hit.specRef = candidates[0].id
  }
}
