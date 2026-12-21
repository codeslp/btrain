import { limits, ScoutError } from "./contract.mjs"

const stop = new Set("a an and are as at be by can do does for from how i in is it of on or our that the this to was what when where which who why with".split(" "))

function normalize(word) {
  return word.replace(/(retr|polic|quer|librar)(?:y|ies|ied)$/, "$1y")
    .replace(/(recover)(?:y|ed|ing|s)$/, "$1")
    .replace(/(\w{4,})(?:ed|ing|s)$/, "$1")
}

function words(text) {
  return (text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().match(/[\p{L}\p{N}]+/gu) || [])
    .filter(word => !stop.has(word)).map(normalize)
}

export function queryFor(task) {
  if (!task.trim() || task.length > 1000) throw new ScoutError("Supply a task of 1–1000 characters.")
  const phrases = [...task.matchAll(/"([^"]+)"/g)].map(match => match[1])
  const terms = [...new Set(words(task.replace(/"[^"]*"/g, " ")))]
  if (!terms.length && !phrases.length) throw new ScoutError("Supply a specific term or quoted phrase.")
  if (terms.length + phrases.length > 32) throw new ScoutError("Use at most 32 distinct search terms.")
  return { terms, phrases, literal: task.trim(), test: /\btests?\b/i.test(task) }
}

function category(file) {
  if (/(^|\/)(__tests__|tests?|spec)\/|(^|\/)test_|\.(spec|test)\./i.test(file)) return "test"
  if (/\.(md|rst|txt|adoc)$/i.test(file)) return "documentation"
  return "source"
}

const declaration = /\b(?:function|class|def|const|let|var|fn|func|interface|type)\s+([\w$]+)/
const compare = (a, b) => b.score - a.score || (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line)

// Keep the best line per file so repeated mentions cannot fill the briefing.
export function bestMatch(file, text, query, gaps) {
  const kind = category(file)
  const pathWords = new Set(words(file))
  const wanted = query.terms
  let best
  let number = 0
  for (const line of text.split("\n")) {
    number++
    if (line.length > limits.lineChars) {
      gaps.add("Skipped long lines")
      continue
    }
    if (!line || !query.phrases.every(phrase => line.includes(phrase))) continue
    const literal = !/\s/.test(query.literal) && line.includes(query.literal)
    const tokens = new Set(words(line))
    const matches = wanted.filter(term => tokens.has(term))
    if (!literal && !query.phrases.length && !matches.length) continue
    const covered = wanted.filter(term => tokens.has(term) || pathWords.has(term))
    if (!literal && !query.phrases.length && covered.length < Math.min(2, wanted.length)) continue
    const symbol = kind === "source" && line.match(declaration)?.[1]
    const symbolHits = symbol ? words(symbol).filter(term => wanted.includes(term)).length : 0
    // A document repeating a natural-language question is not an exact symbol.
    const score = (literal ? 100 : 0) + (symbol === query.literal ? 50 : 0)
      + matches.length * 8 + covered.length * 3 + symbolHits * 11
      + (kind === "source" ? 6 : kind === "test" && query.test ? 10 : 0)
    if (!best || score > best.score) {
      best = { path: file, line: number, kind, score, matched: [...query.phrases, ...matches] }
      if (symbolHits) best.symbol = symbol
    }
  }
  return best
}

export function rank(hits, limit) {
  return hits.sort(compare).slice(0, limit)
}
