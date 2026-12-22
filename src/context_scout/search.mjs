import { limits, ScoutError } from "./contract.mjs"

import { boundedTerms, spellings } from "./terms.mjs"
import { evidence, relation } from "./relations.mjs"

const stop = new Set("a an and are as at be by can do does for from how i in is it of on or our that the this to was what when where which who why with".split(" "))
const identifier = /^[\p{L}_$][\p{L}\p{M}\p{N}_$]*$/u

function normalize(word) {
  return word.replace(/(retr|polic|quer|librar)(?:y|ies|ied)$/, "$1y")
    .replace(/(recover)(?:y|ed|ing|s)$/, "$1")
    .replace(/(\w{4,})(?:ed|ing|s)$/, "$1")
    .replace(/^([a-z]{3,}at)e$/, "$1")
}

// Only reject lines when every possible token would contain a missing fragment.
// A normalized final y may have come from ies or ied. Unicode uses full matching.
function lineFilter(terms) {
  if (!terms.length || terms.length > 32 || !terms.every(t => /^[a-z0-9]+$/.test(t))) return null
  const fragments = terms.map(t => t.replace(/(.+)y$/, "$1"))
  return new RegExp("[^\\x00-\\x7f]|" + fragments.join("|"), "i")
}

export function words(text) {
  return (text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().match(/[\p{L}\p{N}]+/gu) || [])
    .filter(word => !stop.has(word)).map(normalize)
}

export function queryFor(task, mode = "auto") {
  if (!["exact", "discover", "auto"].includes(mode)) throw new ScoutError("Choose auto, exact or discover.")
  if (!task?.trim() || task.length > 1000 || /[\x00-\x1f\x7f]/.test(task)) {
    throw new ScoutError("Supply a single-line task of 1–1000 characters.")
  }
  const trimmed = task.trim()
  const quoted = mode !== "exact" && /^"[^"]+"$/.test(trimmed)
  const literal = quoted ? trimmed.slice(1, -1) : trimmed
  const whole = !quoted && identifier.test(literal)
  const exact = mode === "exact" || (mode === "auto" && (whole || quoted))
  const phrases = exact ? [] : [...trimmed.matchAll(/"([^"]+)"/g)].map(match => match[1])
  const all = [...new Set(words(trimmed.replace(/"[^"]*"/g, " ")))]
  if (phrases.length > 32) throw new ScoutError("Use at most 32 quoted phrases.")
  const terms = exact ? all : boundedTerms(all, 32 - phrases.length)
  const aliases = spellings(trimmed, terms, normalize)
  if (!exact && !terms.length && !phrases.length) throw new ScoutError("Supply a specific term or quoted phrase.")
  // The pattern body is limited to identifier characters. Other literals use includes().
  const token = whole ? new RegExp("(?<![\\p{L}\\p{N}\\p{M}_$])" + literal.replaceAll("$", "\\$") +
    "(?![\\p{L}\\p{N}\\p{M}_$])", "u") : null
  return { terms, phrases, literal, exact, token, aliases, narrowed: terms.length < all.length,
    filter: phrases.length ? null : lineFilter([...terms, ...aliases.values()]),
    test: /\btests?\b/i.test(task),
    suggest: mode === "auto" && whole && terms.length >= 2 && terms.length <= 32 }
}

function category(file) {
  if (/\.(md|rst|txt|adoc)$/i.test(file)) return "documentation"
  if (/(^|\/)(__tests__|tests?|spec)\/|(^|\/)test_|_test\.py$|\.(spec|test)\./i.test(file)) return "test"
  return "source"
}

const declaration = /^\s*(?:(?:export|default|async|declare|pub)\s+)*(?:function|class|def|const|let|var|fn|func|interface|type)\s+([\w$]+)/
const compare = (a, b) => b.score - a.score || (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line)

function basisFor(kind, defined, literal) {
  if (kind === "test") return "candidate-test"
  if (kind === "documentation") return "documentation"
  if (defined) return "definition"
  return literal ? "reference" : "terminology"
}

// Keep the best line per file. A lexical suggestion can never outscore an exact hit.
export function bestMatch(file, text, query, gaps, checkStop, sparse) {
  const kind = category(file)
  const pathWords = new Set(words(file))
  const doc = kind === "source" && query.ranking?.document(pathWords, text.length)
  const wanted = query.terms
  const contains = (set, term) => set.has(term) || (query.aliases.size && set.has(query.aliases.get(term)))
  let best, selected, selectedRole, previous, nearby, literalDefinition
  const collect = sparse && /\.(?:[cm]?[jt]sx?|py)$/.test(file)
  const imports = []
  let number = 0
  for (const line of text.split("\n")) {
    number++
    if (number % 128 === 0 && checkStop()) break
    if (line.length > limits.lineChars) {
      gaps.add("Skipped long lines")
      continue
    }
    if (imports.length < 16 && (line.includes("import") || line.includes("require(")) && /^\s*(?:import |from |(?:const|let|var) .{1,100}require\()/.test(line)) imports.push(line)
    if (!line || !query.phrases.every(phrase => line.includes(phrase))) continue
    const literal = query.token ? query.token.test(line) : line.includes(query.literal)
    if (query.exact && !literal && (!query.suggest || best?.exact)) continue
    const exact = query.exact && literal
    const symbol = kind === "source" && line.match(declaration)?.[1]
    const defined = symbol && symbol === query.literal
    let matched, score, named = defined
    if (exact) {
      matched = [query.literal]
      score = defined ? 150 : 100
    } else {
      if (query.filter && !query.filter.test(line)) continue
      const tokens = new Set(words(line))
      const matches = wanted.filter(term => contains(tokens, term))
      if (!query.phrases.length && !matches.length) continue
      const identifiers = symbol && new Set(words(symbol))
      if (doc) doc.observe(line, matches, identifiers, relation(line, null, query, kind))
      const covered = wanted.filter(term => contains(tokens, term) || contains(pathWords, term))
      if (!query.phrases.length && covered.length < Math.min(2, wanted.length)) {
        if (doc && collect && symbol && symbol.length >= 6 && !literalDefinition &&
          query.literal.toLowerCase().split(/[^a-z0-9_]+/).includes(symbol.toLowerCase())) {
          literalDefinition = { path: file, kind, exact: false, line: number, symbol,
            basis: "literal-definition", score: 1, matched: matches }
        }
        if (collect && !best && !nearby && !["comment", "import"].includes(relation(line, null, query, kind))) {
          const term = matches[0]
          if (previous && number - previous.line <= 12 && previous.term !== term) {
            nearby = { line: previous.line, matched: [previous.term], contextLine: number, contextTerm: term }
          }
          previous = { line: number, term }
        }
        continue
      }
      const symbolHits = identifiers ? wanted.filter(term => contains(identifiers, term)).length : 0
      named = symbolHits > 0
      matched = [...query.phrases, ...matches]
      score = matches.length * 8 + covered.length * 3 + symbolHits * 11
    }
    score += kind === "source" ? 6 : kind === "test" && query.test ? 10 : 0
    const role = relation(line, named && symbol, query, kind)
    if (role === "caller") score += 4
    // Test and assertion syntax alone says little about the behavior exercised.
    if (kind === "source") {
      if (role === "guard") score += 13
      if (role === "call") score += 6
      if (role === "comment" || role === "literal") score -= 24
    }
    if (role === "import") score -= 2
    if (!best || (exact && !best.exact) || (exact === best.exact && score > best.score)) {
      const basis = basisFor(kind, defined, literal)
      best = { path: file, line: number, kind, basis, exact, score, matched }
      if (named) best.symbol = symbol
      if (role === "definition") best.basis = role
      else if (role && !["comment", "literal"].includes(role)) best.role = role
      selected = line
      selectedRole = role
    }
  }
  if (doc) doc.bind(best)
  if (!best && literalDefinition && !nearby) sparse.push(literalDefinition)
  else if (!best && previous) {
    const lead = { path: file, kind, exact: false }
    if (nearby) sparse.push({ ...lead, ...nearby, basis: "nearby", score: 2 })
    else if (kind === "test") sparse.push({ ...lead, line: previous.line, matched: [previous.term], basis: "counterpart", score: 1 })
  }
  if (best && query.facts) query.facts.set(best, evidence(file, selected, imports, selectedRole))
  return best
}

// Use only vacant result slots. A filename convention suggests a lead, never
// an import binding or a verified relationship.
export function fillSparse(sources, sparse, limit) {
  if (sources.length >= limit || !sparse.length) return
  const names = new Map()
  for (const h of sources) {
    if (h.kind !== "source") continue
    const name = h.path.split("/").at(-1)
    names.set(name, (names.get(name) ?? 0) + 1)
  }
  const literalCount = sparse.filter(h => h.basis === "literal-definition").length
  const eligible = sparse.filter(h => {
    if (h.basis === "nearby") return true
    if (h.basis === "literal-definition") return !names.size && literalCount === 1
    const file = h.path.split("/").at(-1)
    const name = file.replace(/^test_/, "").replace(/(?:_test|\.(?:spec|test))(?=\.[^.]+$)/, "")
    return name !== file && names.get(name) === 1
  })
  sources.push(...eligible.sort(compare).slice(0, limit - sources.length))
}

export function rank(hits, limit, split = false, facts = new Map(), preferTests = false) {
  const ordered = hits.sort(compare)
  if (!split || limit < 2 || hits.length <= limit) return ordered.slice(0, limit)
  // Guarantee one verification lead when available. Extra seats need a direct link,
  // executable test syntax, or an explicit request for more verification.
  const tests = ordered.filter(h => h.kind === "test")
    // Prefer assertions within the test quota without changing overall file scores.
    .sort((a, b) => Number(b.role === "assertion") - Number(a.role === "assertion"))
    .filter((h, i) => !i || preferTests || facts.get(h)?.target || ["test", "call", "caller", "check", "assertion"].includes(h.role))
    .slice(0, Math.floor(limit / 2))
  const rest = ordered.filter(h => h.kind !== "test")
  const source = rest.filter(h => h.kind === "source").slice(0, limit - tests.length)
  const picked = new Set([...source, ...tests])
  for (const hit of ordered) {
    if (picked.size === limit) break
    picked.add(hit)
  }
  return [...picked].sort(compare)
}
