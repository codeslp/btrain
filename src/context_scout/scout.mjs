import { limits, schemaVersion, trackedText } from "./contract.mjs"
import { checkStandalone, eligible, scopePath } from "./policy.mjs"
import { inventory } from "./git.mjs"
import { readText } from "./reads.mjs"
import { bestMatch, queryFor, rank } from "./search.mjs"

export function scout({ repo = ".", task, scope = [], limit = 5, signal }) {
  checkStandalone(process.env)
  const query = queryFor(task)
  const scopes = scope.map(scopePath)
  const deadline = Date.now() + limits.timeoutMs
  const { root, files, conflicts } = inventory(repo, deadline)
  const hits = []
  const gaps = new Set()
  let bytes = 0
  let scanned = 0
  if (conflicts) gaps.add("Unmerged entries skipped")
  for (const file of files) {
    if (signal?.aborted || Date.now() >= deadline) {
      gaps.add("Search interrupted or timed out")
      break
    }
    if (!eligible(file, scopes)) continue
    const result = readText(root, file, limits, limits.totalBytes - bytes)
    bytes += result.bytes || 0
    if (result.gap) gaps.add("Skipped input: " + result.gap)
    if (!result.text) continue
    scanned++
    const hit = bestMatch(file, result.text, query, gaps)
    if (hit) hits.push(hit)
  }
  const sources = rank(hits, limit)
  if (!sources.length) gaps.add("No matching tracked text in scope")
  return {
    schemaVersion, operation: "scout", mode: "local", persisted: false, source: trackedText.id,
    scope: scopes, limits: { ...limits, results: limit },
    counts: { scanned, bytes, matches: hits.length, externalCalls: 0 },
    coverage: sources.length ? "leads" : "unknown", sources, gaps: [...gaps],
  }
}
