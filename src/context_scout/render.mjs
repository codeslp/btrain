// Do not echo whole source lines or the caller's raw question.
export function render(result) {
  const lines = [`Local leads · ${result.counts.scanned} files searched · behavior unverified`]
  for (const hit of result.sources) {
    const label = hit.symbol ? " · " + hit.symbol : ""
    lines.push(`${hit.path}:${hit.line}  [${hit.kind}]${label}`)
  }
  if (result.counts.matches > result.sources.length) {
    lines.push(`Showing ${result.sources.length} of ${result.counts.matches} matching files`)
  }
  for (const gap of result.gaps) lines.push("Gap: " + gap)
  return lines.join("\n")
}
