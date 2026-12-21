import { setImmediate as yieldTurn } from "node:timers/promises"
import { limits, schemaVersion, ScoutError, trackedText } from "./contract.mjs"
import { checkStandalone, eligible, scopePath } from "./policy.mjs"
import { inventory } from "./git.mjs"
import { readText } from "./reads.mjs"
import { bestMatch, queryFor, rank } from "./search.mjs"

export async function scout({ repo = ".", task, scope = [], limit = 5, signal,
  timeoutMs = limits.timeoutMs, mode = "auto", explain = false }) {
  checkStandalone(process.env)
  const query = queryFor(task, mode)
  const scopes = scope.map(scopePath)
  const deadline = Date.now() + timeoutMs
  const hits = []
  const suggestions = []
  const gaps = new Set()
  const counts = { scanned: 0, skipped: 0, excluded: 0, bytes: 0, matches: 0, externalCalls: 0 }
  function stop() {
    if (signal?.aborted) gaps.add("Search cancelled")
    else if (Date.now() >= deadline) gaps.add("Search timed out")
    else return false
    return true
  }
  let listing
  if (!stop()) {
    try {
      listing = inventory(repo, deadline)
    } catch (err) {
      if (!(err instanceof ScoutError) || !stop()) throw err
    }
  }
  if (listing?.conflicts) gaps.add("Unmerged entries skipped")
  let nextYield = performance.now() + 20
  for (const file of listing?.files ?? []) {
    if (performance.now() >= nextYield) {
      await yieldTurn()
      nextYield = performance.now() + 20
    }
    if (stop()) break
    if (!eligible(file, scopes)) {
      counts.excluded++
      continue
    }
    const result = readText(listing.root, file, limits, limits.totalBytes - counts.bytes)
    counts.bytes += result.bytes || 0
    if (result.gap) gaps.add("Skipped input: " + result.gap)
    if (!result.text) {
      counts.skipped++
      continue
    }
    counts.scanned++
    const hit = bestMatch(file, result.text, query, gaps, stop)
    if (!hit) continue
    if (query.exact && !hit.exact) suggestions.push(hit)
    else {
      hits.push(hit)
      query.suggest = false
    }
  }
  stop()
  const partial = gaps.size > 0
  const sources = rank(hits, limit)
  const alternatives = !hits.length ? rank(suggestions, limit) : []
  counts.matches = hits.length
  if (!sources.length) {
    if (partial) gaps.add("Incomplete scan without a match")
    else if (!counts.scanned) gaps.add("No eligible tracked text in scope")
    else gaps.add(query.exact ? "No exact match in scanned text" : "No matching tracked text in scope")
  }
  return {
    schemaVersion, operation: "scout", mode: "local", persisted: false, source: trackedText.id,
    searchMode: query.exact ? "exact" : "discover", partial, verified: false,
    scope: scopes, limits: { ...limits, timeoutMs, results: limit }, counts,
    coverage: sources.length ? "leads" : "unknown", sources, alternatives, gaps: [...gaps],
    ...(explain && { explanation: "Lexical matches in tracked working files. Definition matches are syntactic. No execution or history checks." }),
  }
}
