// Do not echo whole source lines or the caller's raw question.
function formatHit(hit, explain) {
  const label = hit.symbol ? " · " + hit.symbol : ""
  const detail = [hit.span && "lines " + hit.span.start + "–" + hit.span.end, hit.package, hit.role, hit.effectLine && "exit line " + hit.effectLine,
    hit.definitionLine && "definition line " + hit.definitionLine, hit.syntax && "lexical fallback", hit.ambiguous && "ambiguous"].filter(Boolean).join(" · ")
  const location = `${hit.path}:${hit.line}  [${hit.kind}]${label}` + (detail ? " · " + detail : "")
  if (!explain) return location
  return location + `\n  ${hit.basis} · ${hit.exact ? "literal" : "related terms"} · ${hit.matched.join(", ")}`
}

export function render(result) {
  const { counts, explanation } = result
  const lines = [`Local ${result.searchMode} · ${counts.scanned} files searched · behavior unverified`]
  if (result.action === "skip") lines.push(result.reason)
  if (explanation) lines.push(explanation)
  for (const hit of result.sources) lines.push((result.compact ? hit.id + " " : "") + formatHit(hit, explanation))
  if (counts.matches > result.sources.length) {
    lines.push(`Showing ${result.sources.length} of ${counts.matches} matching files`)
  }
  for (const c of result.commits ?? []) lines.push("History lead " + (c.id ? c.id + " " : "") + c.sha + " · " + c.basis.join(", "))
  for (const c of result.criteria) {
    lines.push(c.key + " · " + (c.gap ? c.gap + ". " + c.next : c.leads.join(", ")))
  }
  for (const gap of result.gaps) lines.push("Gap: " + gap)
  if (result.alternatives.length) {
    lines.push("Related alternatives only (no exact hit observed)")
    for (const hit of result.alternatives) lines.push(formatHit(hit, explanation))
  }
  return lines.join("\n")
}

// Short handles are local to one result. Keep the actual locators on their rows.
export function compactResult(result) {
  const ids = new Map()
  result.sources.forEach((h, i) => ids.set(h.id, "s" + (i + 1)))
  result.commits?.forEach((c, i) => ids.set(c.sha, "h" + (i + 1)))
  const ref = id => ids.get(id) ?? id
  function lead(hit) {
    const { score, matched, ...rest } = hit
    for (const key of ["id", "relatedTo", "specRef"]) {
      if (rest[key]) rest[key] = ref(rest[key])
    }
    return rest
  }
  return {
    ...result, compact: true,
    sources: result.sources.map(lead), alternatives: result.alternatives.map(lead),
    criteria: result.criteria.map(c => ({ ...c, leads: c.leads.map(ref) })),
    ...(result.commits && { commits: result.commits.map(({ sha, basis }) => ({ id: ref(sha), sha, basis })) }),
  }
}

export function renderCoverage(report, tier = "briefing") {
  if (!["briefing", "sources", "audit"].includes(tier)) throw new RangeError("Unknown evidence view")
  const lines = [report.complete ? "Coverage complete" : "Coverage incomplete"]
  for (const item of report.criteria) lines.push([item.id, item.state, ...item.checks].join(" · "))
  for (const item of report.gaps) lines.push("Gap · " + item.criterion + " · " + item.reason)
  for (const key of ["contrary", "stale", "support"]) {
    if (report[key].length) lines.push(key + " · " + report[key].join(", "))
  }
  if (tier !== "briefing") {
    for (const source of report.sources) {
      lines.push(source.id + " · " + source.locator)
      if (tier === "audit") lines.push(JSON.stringify(source))
    }
  }
  if (tier === "audit") lines.push("Selections examined · " + report.attempts)
  return lines.join("\n")
}

export function renderInvestigation(report, detail) {
  if (report.forgotten) return "Private investigation removed."
  const lines = [report.id + " · revision " + report.revision + " · behavior unverified", ...report.gaps]
  for (const source of report.sources) lines.push(source.id + " " + source.path + ":" + source.line +
    (detail === "briefing" ? "" : " · " + source.kind + " · " + source.keys.join(", ")))
  if (report.audit) lines.push(JSON.stringify(report.audit))
  return lines.join("\n")
}
