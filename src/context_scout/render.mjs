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

const titles = { dependencies: "Direct dependencies", obligations: "Documented obligations",
  verification: "Suggested verification (not run)", history: "Historical associations" }
const outcomes = { empty: "No changes in this comparison", unavailable: "Comparison unavailable. Impact unknown",
  "no-analyzable-changes": "Changes exist but none could be analyzed. Impact unknown",
  "no-observed-links": "No links observed. This does not establish safety", partial: "Partial analysis. Impact incomplete",
  analyzed: "Observed links only. Behavior unverified" }

export function renderImpact(report) {
  const { comparison: c, findings, totals, unresolved } = report
  const lines = [outcomes[report.outcome]]
  if (c?.prospective) lines.push("Prospective trace of the current file. No change compared")
  else if (c && !c.unavailable) lines.push(`Compared ${c.unborn ? "the empty tree" : c.from.slice(0, 12)} to ${c.to}`)
  for (const file of report.changed) {
    const names = file.symbols.map(s => s.name + (s.removed ? " (removed)" : ""))
    lines.push(`${file.status} ${file.oldPath ? file.oldPath + " → " : ""}${file.path}` +
      (names.length ? " · " + names.slice(0, 8).join(", ") + (names.length > 8 ? ` and ${names.length - 8} more` : "") : ""))
  }
  for (const [reason, count] of Object.entries(report.excluded)) lines.push(`Excluded · ${count} ${reason}`)
  for (const group of Object.keys(titles)) {
    const rows = findings.filter(row => row.group === group)
    if (!rows.length) continue
    lines.push("", titles[group] + (totals[group] > rows.length ? ` · ${rows.length} of ${totals[group]}` : ""))
    for (const row of rows) {
      const [first] = row.explanations
      lines.push(`${row.id} ${row.path ? row.path + ":" + row.line : row.sha} · ${row.basis}` + (row.inDiff ? " · in this change" : ""))
      const chain = [first.changed + (first.symbol ? " " + first.symbol : "") + (first.removed ? " (removed)" : ""),
        ...first.chain.map(step => step.relation + " " + step.at)]
      lines.push("  " + chain.join(" → ") + (first.joint ? ` · ${first.joint} of ${first.commits} commits` : ""))
      const more = row.explanations.length - 1 + (row.moreExplanations ?? 0)
      if (more) lines.push(`  ${more} more explanation${more > 1 ? "s" : ""} in --json`)
    }
  }
  if (unresolved.count) {
    lines.push("", `Unresolved name matches · ${unresolved.count}`)
    for (const edge of unresolved.edges) lines.push(`  ${edge.path}:${edge.line} ${edge.symbol} · ${edge.reason}`)
  }
  for (const gap of report.gaps) lines.push("Gap: " + gap)
  return lines.join("\n")
}
