import { budget } from "../../src/context_scout/limits.mjs"
// Offline evaluation only. Never import these experiments from the installed CLI.
import { inventory } from "../../src/context_scout/git.mjs"
import { readText } from "../../src/context_scout/reads.mjs"
import { limits } from "../../src/context_scout/contract.mjs"
import { checkStandalone, eligible, scopePath } from "../../src/context_scout/policy.mjs"
import { words } from "../../src/context_scout/search.mjs"
import { javascriptImport } from "../../src/context_scout/profiles/javascript.mjs"

const testFile = /(^|\/)(__tests__|tests?|spec)\/|(^|\/)test_|_test\.py$|\.(spec|test)\./i
const definition = /^\s*(?:(?:export|default|async|declare)\s+)*(?:function|class|def|const|let|var|interface|type)\s+([\w$]+)/
const moduleName = file => file.replace(/\.[cm]?[jt]sx?$/, "").replace(/\/index$/, "")

// Additional rejection checks for already-authorized, local-only snapshot inputs.
// No external disclosure or general-purpose content classification.
export function screen(value) {
  return typeof value === "string" && value.length <= 2048 && !!value.trim() &&
    !/[\x00-\x09\x0b-\x1f\x7f\uFFFD]|@|:\/\/|-----BEGIN|[\w+/=-]{48,}/.test(value) &&
    !/\b(?:password|passwd|bearer|secret|api[_-]?key|access[_-]?token|authorization|private[_-]?key)\b/i.test(value)
}

function describe(path, lines) {
  const names = new Set(), references = new Set(), imports = new Set()
  const headings = []
  for (const raw of lines) {
    if (raw.length > limits.lineChars) continue
    const name = raw.match(definition)?.[1]
    if (name) names.add(name)
    const title = raw.match(/^\s*(?:test|it|describe)\(\s*["'`]([^"'`]{1,120})["'`]/)?.[1]
    if (name || title) headings.push(name ?? title)
    if (/\b(?:from|import|require)\b/.test(raw)) {
      const ref = javascriptImport(path, raw)
      if (ref) imports.add(ref)
    }
    for (const match of raw.matchAll(/\b([\w$]{4,})\s*\(/g)) references.add(match[1])
  }
  const label = [path, ...headings.slice(0, 24)].join(" ")
  return { path, names, references, imports, test: testFile.test(path), card: screen(label) ? label : null,
    terms: new Set(words([path, ...headings].join(" "))), links: new Set() }
}

export async function inputs(repo, scope) {
  checkStandalone(process.env)
  const scopes = scope.map(scopePath)
  const resources = budget(limits.timeoutMs)
  const rows = []
  const { root, files } = await inventory(repo, resources)
  let remaining = limits.totalBytes
  for (const file of files) {
    if (resources.stop()) throw new Error("Snapshot timed out")
    if (!eligible(file, scopes)) continue
    const result = readText(root, file, limits, remaining)
    remaining -= result.bytes || 0
    if (result.text) rows.push([file, result.text])
  }
  return rows
}

export async function snapshot(repo, scope, observe) {
  return describeInputs(await inputs(repo, scope), observe)
}

export function describeInputs(files, observe) {
  const map = [], symbols = new Map(), modules = new Map()
  for (const [file, text] of files) {
    const lines = text.split("\n")
    const entry = describe(file, lines)
    map.push(entry)
    observe?.(entry, lines)
    if (entry.test) continue
    modules.set(moduleName(file), entry)
    for (const name of entry.names) symbols.set(name, symbols.has(name) ? null : entry)
  }
  for (const entry of map) {
    for (const name of entry.references) {
      const target = symbols.get(name)
      if (target && target !== entry) entry.links.add(target)
    }
    for (const ref of entry.imports) {
      const target = modules.get(ref)
      if (target && target !== entry) entry.links.add(target)
    }
    delete entry.references
    delete entry.imports
    delete entry.names
  }
  return map
}

export function route(map, task) {
  const terms = [...new Set(words(task))]
  const weights = terms.map(t => Math.log(1 + map.length / (1 + map.filter(d => d.terms.has(t)).length)))
  const scores = new Map(map.map(d => [d, terms.reduce((n, t, i) => n + (d.terms.has(t) ? weights[i] : 0), 0)]))
  return map.map(d => {
    let link = 0
    for (const target of d.links) link = Math.max(link, scores.get(target))
    return { path: d.path, score: scores.get(d) + 0.4 * link }
  }).sort((a, b) => b.score - a.score).map(d => d.path)
}

export function fuse(...lists) {
  const scores = new Map()
  for (const list of lists) {
    let i = 0
    for (const path of new Set(list)) scores.set(path, (scores.get(path) ?? 0) + 1 / (20 + ++i))
  }
  return [...scores.keys()].sort((a, b) => scores.get(b) - scores.get(a))
}

export function shortlist(map, ranked) {
  const tests = new Set(map.filter(d => d.test).map(d => d.path))
  const top = new Set([...ranked.filter(p => !tests.has(p)).slice(0, 20), ...ranked.filter(p => tests.has(p)).slice(0, 12)])
  for (const path of ranked) {
    if (top.size >= 32) break
    top.add(path)
  }
  return [...top]
}

export function choices(hit, lines, task) {
  if (!lines || !screen(task) || !screen(hit.path)) return []
  const { start, end } = hit.block ?? { start: Math.max(1, hit.line - 12), end: Math.min(lines.length, hit.line + 12) }
  const terms = new Set(words(task))
  const rows = []
  for (let line = start; line <= end; line++) {
    const body = lines[line - 1]?.trim()
    if (!screen(body) || body.length > 240) continue
    const check = /\b(?:assert\w*|expect)\b/.test(body)
    const branch = /^(?:if|elif|return|throw|raise|case|while)\b/.test(body)
    if (line !== hit.line && !check && !branch && !/^[\w.$]+\s*(?:=|\()/.test(body)) continue
    const matches = [...new Set(words(body))].filter(t => terms.has(t)).length
    const score = matches * 2 + Number(branch) + (hit.kind === "test" && check ? 3 : 0)
    rows.push({ line, body, score })
  }
  const anchor = rows.find(r => r.line === hit.line)
  if (!anchor) return []
  return [anchor, ...rows.filter(r => r !== anchor).sort((a, b) => b.score - a.score).slice(0, 2)]
}

export function selectLine(hit, rows, scores) {
  if (!rows.length || scores.length !== rows.length || !scores.every(Number.isFinite)) return hit
  const best = rows[scores.indexOf(Math.max(...scores))]
  if (best.line === hit.line) return hit
  const { path, kind, block } = hit
  const result = { path, kind, line: best.line }
  if (block) {
    result.block = block
    const start = Math.max(block.start, Math.min(best.line - 3, block.end - 6))
    result.span = { start, end: Math.min(start + 6, block.end) }
  }
  return result
}
