import { fieldRanking } from "./ranking.mjs"
import { budget, incomplete } from "./limits.mjs"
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
import { bestMatch, fillSparse, queryFor, rank, words } from "./search.mjs"

// Path scoring is optional. Filter permissions before spending any of the read budget.
function selectFiles(files, scopes, query, limit, counts, gaps, stop) {
  const ranked = []
  for (const file of files) {
    if (stop()) break
    if (!eligible(file, scopes)) {
      counts.excluded++
      continue
    }
    const tokens = new Set(words(file))
    const score = query.terms.filter(t => tokens.has(t) || tokens.has(query.aliases.get(t))).length
    ranked.push({ file, score })
  }
  counts.omitted = Math.max(0, ranked.length - limit)
  if (counts.omitted) {
    gaps.add("Read limit omitted " + counts.omitted + " eligible files")
    ranked.sort((a, b) => b.score - a.score)
  }
  return ranked.slice(0, limit).map(row => row.file)
}

export async function scout({ repo = ".", task, scope = [], limit = 5, signal,
  timeoutMs = limits.timeoutMs, mode = "auto", explain = false, profile = [], history = false,
  kind, criterion = [], leads = [], syntax = true, candidates: collect = false, readLimit, onPreview }) {
  checkStandalone(process.env)
  const query = queryFor(task, mode)
  query.facts = new WeakMap()
  const plan = questions(task, kind, criterion, history, mode)
  history ||= criterion.includes("history")
  if (readLimit !== undefined && (!Number.isInteger(readLimit) || readLimit < 1 || readLimit > 10000 || history)) {
    throw new ScoutError("Use a read limit of 1–10000 files without history.")
  }
  if (onPreview) {
    if (readLimit !== undefined) throw new ScoutError("Progressive search requires a full scan.")
    profiles([], profile) // Reject invalid options before emitting a provisional lead.
  }
  const scopes = scope.map(scopePath)
  const candidates = syntax ? shortlist(query, collect) : null
  const hits = []
  const sparse = !history && !query.exact && !query.phrases.length && query.terms.length > 1 ? [] : null
  if (sparse && !readLimit) query.ranking = fieldRanking(query)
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
  const resources = budget(timeoutMs, signal, gaps)
  const { stop } = resources
  let listing
  if (!stop()) {
    try {
      listing = await inventory(repo, resources)
    } catch (err) {
      if (!(err instanceof ScoutError) || !stop()) throw err
    }
  }
  if (listing?.conflicts) gaps.add("Unmerged entries skipped")
  let nextYield = performance.now() + 20
  const files = []
  const blobs = new Map()
  const tracked = listing?.files ?? []
  const selected = readLimit ? selectFiles(tracked, scopes, query, readLimit, counts, gaps, stop) : tracked
  for (const file of selected) {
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
    const hit = bestMatch(file, result.text, query, gaps, stop, hits.length < limit ? sparse : null)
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
      if (onPreview && hits.length === 1 && !stop()) {
        // Snapshot only the first primary hit. Ranking and syntax may change it later.
        const { path, line, kind, basis } = hit
        onPreview({ schemaVersion, phase: "preview", partial: true, verified: false,
          sources: [{ path, line, kind, basis }], counts: { ...counts, matches: 1 },
          gaps: [...gaps, "Search in progress"] })
        await yieldTurn()
      }
    }
  }
  stop()
  const detected = profiles(files, profile)
  candidates?.refine("source", stop)
  associate(hits, detected, query.facts)
  candidates?.refine("test", stop)
  const sources = rank(hits, limit, !query.exact, query.facts, query.test)
  if (query.ranking && !gaps.size && limit < 20 && hits.length > limit && !stop()) {
    query.ranking.select(sources, rank(hits, 20, true, query.facts, query.test))
  }
  if (sparse && !stop()) fillSparse(sources, sparse, limit)
  cite(sources, query.facts, detected)
  annotate(sources, leads)
  const commits = history && listing && !stop()
    ? await historyLeads(listing.root, files, query, sources, resources, gaps, stop, scopes.length > 0, blobs) : []
  stop()
  const partial = gaps.size > 0
  const alternatives = !hits.length ? rank(suggestions, limit) : []
  counts.matches = Math.max(hits.length, sources.length)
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
    coverage: sources.length ? "leads" : "unknown", sources, alternatives, gaps: [...gaps], ...(partial && { incomplete: incomplete(gaps) }),
    ...(explain && { explanation: "Lexical matches in tracked working files. Definition matches are syntactic. No execution. History leads cannot establish intent." }),
  }
}
