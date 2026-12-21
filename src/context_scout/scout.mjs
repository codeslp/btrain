import { shortlist } from "./syntax.mjs"
import { createHash } from "node:crypto"
import { setImmediate as yieldTurn } from "node:timers/promises"
import { limits, schemaVersion, ScoutError, trackedText } from "./contract.mjs"
import { checkStandalone, eligible, scopePath } from "./policy.mjs"
import { inventory } from "./git.mjs"
import { annotate } from "./enrichment.mjs"
import { questions, briefing } from "./questions.mjs"
import { associate, cite } from "./verification.mjs"
import { profiles } from "./profiles.mjs"
import { historyLeads } from "./history.mjs"
import { readText } from "./reads.mjs"
import { bestMatch, queryFor, rank } from "./search.mjs"

export async function scout({ repo = ".", task, scope = [], limit = 5, signal,
  timeoutMs = limits.timeoutMs, mode = "auto", explain = false, profile = [], history = false,
  kind, criterion = [], leads = [], syntax = true }) {
  checkStandalone(process.env)
  const query = queryFor(task, mode)
  query.facts = new WeakMap()
  const plan = questions(task, kind, criterion, history, mode)
  history ||= criterion.includes("history")
  const scopes = scope.map(scopePath)
  const deadline = Date.now() + timeoutMs
  const candidates = syntax ? shortlist(query) : null
  const hits = []
  const suggestions = []
  const gaps = new Set()
  const counts = { scanned: 0, skipped: 0, excluded: 0, bytes: 0, matches: 0, externalCalls: 0 }
  if (query.narrowed) gaps.add("Limited search terms")
  if (!plan.keys.length) {
    return { schemaVersion, operation: "scout", mode: "local", persisted: false, source: trackedText.id,
      searchMode: query.exact ? "exact" : "discover", partial: false, verified: false, scope: scopes,
      profiles: profiles([], profile).active, limits: { ...limits, timeoutMs, results: limit }, counts,
      action: "skip", reason: plan.reason, tier: plan.tier, kind: plan.kind, criteria: [],
      coverage: "unknown", sources: [], alternatives: [], gaps: [] }
  }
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
  const files = []
  const blobs = new Map()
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
    files.push(file)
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
    if (history && hit.kind === "source") {
      const header = "blob " + result.bytes + "\0"
      blobs.set(file, createHash("sha1").update(header).update(result.text).digest("hex"))
    }
    if (query.exact && !hit.exact) suggestions.push(hit)
    else {
      candidates?.consider(hit, result)
      hits.push(hit)
      query.suggest = false
    }
  }
  stop()
  const detected = profiles(files, profile)
  associate(hits, detected, query.facts)
  candidates?.refine(stop)
  const sources = rank(hits, limit, !query.exact, query.facts, query.test)
  cite(sources, query.facts, detected)
  annotate(sources, leads)
  const commits = history && listing && !stop()
    ? historyLeads(listing.root, files, query, sources, deadline, gaps, stop, scopes.length > 0, blobs) : []
  stop()
  const partial = gaps.size > 0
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
    action: "search", kind: plan.kind, tier: plan.tier, reason: plan.reason,
    criteria: briefing(plan, sources, commits),
    scope: scopes, profiles: detected.active, ...(history && { commits }), limits: { ...limits, timeoutMs, results: limit }, counts,
    coverage: sources.length ? "leads" : "unknown", sources, alternatives, gaps: [...gaps],
    ...(explain && { explanation: "Lexical matches in tracked working files. Definition matches are syntactic. No execution. History leads cannot establish intent." }),
  }
}
