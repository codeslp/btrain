import { setImmediate as yieldTurn } from "node:timers/promises"
import { limits, schemaVersion, ScoutError } from "./contract.mjs"
import { budget, incomplete } from "./limits.mjs"
import { checkStandalone, eligible, scopePath } from "./policy.mjs"
import { blobId, blobs, changes, fingerprint, isGenerated } from "./diff.mjs"
import { analyze, isCode, isPython, resolver, token } from "./outline.mjs"
import { category, words } from "./search.mjs"
import { readText } from "./reads.mjs"
import { priorFixes } from "./history.mjs"
import { cochange } from "./cochange.mjs"

export const groups = ["dependencies", "obligations", "verification", "history"]
const media = /\.(?:png|jpe?g|gif|webp|avif|ico|icns|pdf|zip|gz|tgz|mp[34]|mov|wav|woff2?|ttf|otf|sqlite|db|parquet|pyc|wasm)$/i
const maxFrontier = 256
const maxExplanations = 5
const order = { direct: 0, inferred: 1, historical: 2 }
const incident = /(?:^|[/_-])(?:incidents?|post-?mortems?|rca|feedback_log)(?:[/_.-]|$)/i
const distinctive = name => words(name).length > 1 || name.length > 9
const weak = relation => Number(/^(?:imports|names path|matching)/.test(relation))
const strongest = (a, b) => order[a.basis] - order[b.basis] || a.hops - b.hops || Number(!!b.removed) - Number(!!a.removed) || weak(a.relation) - weak(b.relation)
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

// Yield to the event loop every 20 ms so that cancellation can arrive.
function pacer() {
  let next = performance.now() + 20
  return async function pause() {
    if (performance.now() < next) return
    await yieldTurn()
    next = performance.now() + 20
  }
}

// Read permitted tracked text once. In staged mode replace edited files with index blobs.
async function corpus(tree, scopes, staged, limit, gaps, counts) {
  const weight = file => ({ source: isCode(file) ? 0 : 2, test: 0, documentation: 1 })[category(file)]
  const files = tree.files.filter(file => {
    if (!eligible(file, scopes) || isGenerated(file)) counts.excluded++
    else if (media.test(file)) counts.skipped++
    else return true
  }).sort((a, b) => weight(a) - weight(b))
  const texts = new Map(), edited = []
  // An edited working copy is replaced by its staged blob. Bound those discarded
  // reads separately so one file is not charged twice against the allowance.
  let kept = 0, discarded = 0
  const pause = pacer()
  function keep(file, text) {
    counts.scanned++
    texts.set(file, text.replaceAll("\r\n", "\n"))
  }
  for (const file of files) {
    await pause()
    if (limit.stop()) break
    const data = readText(tree.root, file, limits, limits.totalBytes - Math.max(kept, discarded))
    counts.bytes += data.bytes ?? 0
    if (staged && (data.text === undefined || blobId(data.text, tree.oids.get(file)) !== tree.oids.get(file))) {
      edited.push(file)
      discarded += data.bytes ?? 0
      continue
    }
    kept += data.bytes ?? 0
    if (data.gap) gaps.add("Skipped input: " + data.gap)
    if (data.text) keep(file, data.text)
    else counts.skipped++
  }
  if (edited.length && !limit.stop()) {
    let loaded = new Map()
    try { loaded = await blobs(tree.root, edited.map(file => tree.oids.get(file)), limit, limits.totalBytes - kept) }
    catch { gaps.add("Staged content unavailable") }
    for (const file of edited) {
      const data = loaded.get(tree.oids.get(file)) ?? { gap: "unavailable" }
      counts.bytes += data.bytes ?? 0
      if (data.gap) gaps.add("Skipped input: " + data.gap)
      if (data.text) keep(file, data.text)
      else counts.skipped++
    }
  }
  return texts
}

function collector(changed, revision) {
  const found = new Map()
  return {
    found,
    add(group, target, explanation) {
      const key = group + "\0" + (target.path ?? target.sha)
      let row = found.get(key)
      if (!row) found.set(key, row = { group, ...target, revision: target.sha ?? revision, explanations: [],
        ...(target.path && changed.has(target.path) && { inDiff: true }) })
      const shown = { ...explanation, hops: explanation.hops ?? 1 }
      if (row.explanations.some(e => e.relation === shown.relation && e.changed === shown.changed && e.symbol === shown.symbol)) return
      row.explanations.push({ ...shown, line: target.line })
    },
  }
}

// A file can only import a module whose name, or directory for an index, it contains.
function namesModule(path) {
  const parts = path.split("/")
  const base = parts.at(-1).replace(/\.(?:d\.ts|[^.]+)$/, "")
  const directory = parts.at(-2)
  if (!["index", "__init__"].includes(base)) return text => text.includes(base)
  return text => text.includes(base) || (directory && text.includes(directory)) || /["'][./]+["']|\bfrom[ \t]+\.+[ \t]+import\b/.test(text)
}

// Walk only references bound by a local import, or uses in the defining module.
async function traverse(files, tree, texts, facts, add, unresolved, limit, gaps) {
  const known = new Set([...tree.files, ...files.flatMap(f => [f.path, f.oldPath].filter(Boolean))])
  const resolve = resolver(known)
  const seeds = new Set(files.flatMap(f => [f.path, f.oldPath].filter(Boolean)))
  const cache = new Map()
  const pause = pacer()
  async function incoming(path) {
    if (cache.has(path)) return cache.get(path)
    const found = [], possible = namesModule(path)
    for (const [file, text] of texts) {
      if (!isCode(file) || file === path || !possible(text)) continue
      await pause()
      if (limit.stop()) return found
      const own = facts(file)
      if (!own.balanced && own.links.length) gaps.add("Source structure unclear")
      own.resolved ??= own.links.map(link => ({ link, ...resolve(file, link) }))
      for (const row of own.resolved) {
        if (row.path === path) found.push({ file, link: row.link })
        else if (seeds.has(path) && !row.link.module && (row.several?.includes(path) || (row.alias && path.replace(/\.[^./]+$/, "").replace(/\/index$/, "").endsWith("/" + row.alias)))) {
          gaps.add("Import path not resolved")
          unresolved.push({ path: file, line: row.link.line, symbol: row.alias ?? row.link.parts.join("."), reason: "import path not resolved" })
        }
      }
    }
    cache.set(path, found)
    return found
  }
  const queue = [], visited = new Set(), linked = new Map()
  function push(item) {
    const key = [item.path, item.name ?? "", [...item.exported ?? []].sort().join()].join("\0")
    if (visited.has(key)) return
    if (visited.size >= maxFrontier) { gaps.add("Traversal limit reached"); return }
    visited.add(key)
    queue.push(item)
  }
  for (const file of files) {
    for (const path of new Set([file.path, file.oldPath].filter(Boolean))) {
      for (const s of file.symbols) if (!s.owner) push({ path, name: s.name, exported: s.exported, symbol: s, file, hops: 0, chain: [] })
      // An edit confined to comments has no code to trace.
      const whole = (!file.symbols.length && (!file.lines || !isCode(path) || file.loose)) || file.status === "deleted" || path === file.oldPath
      if (category(path) !== "documentation" && (whole || file.loose)) push({ path, file, hops: 0, chain: [], ...(!whole && file.loose === "imports" && { weak: true }) })
    }
  }
  for (let at = 0; at < queue.length; at++) {
    await pause()
    if (limit.stop()) break
    const { path, name, exported = [], symbol, file, hops, chain, weak: loose } = queue[at]
    const changed = file.path + (symbol ? ":" + symbol.line : "")
    // Follow the declarations around each use, plus a name the target passes on.
    function record(target, uses, relation, basis, passed = []) {
      const own = facts(target), kind = category(target)
      const line = typeof uses === "number" ? uses : own.lineOf(uses[0])
      const trail = [...chain, { relation, at: target + ":" + line }]
      add(kind === "test" ? "verification" : "dependencies", { path: target, line, kind }, {
        basis: hops || loose ? "inferred" : basis, relation, changed, hops: hops + 1, ...(symbol && { symbol: symbol.name }), ...(symbol?.removed && { removed: true }), chain: trail,
      })
      if (!hops && symbol) {
        if (!linked.has(symbol.name)) linked.set(symbol.name, new Set())
        linked.get(symbol.name).add(target)
      }
      if (kind === "test" || hops) return
      const follow = names => ({ path: target, symbol, file, hops: 1, chain: trail, ...names })
      if (passed.length) push(follow({ exported: passed }))
      if (typeof uses === "number") return
      for (const row of new Set(uses.flatMap(i => own.around(i)))) {
        const shared = [...own.exported.get(row.name) ?? []]
        if (shared.length) push(follow({ name: row.name, exported: shared }))
      }
    }
    for (const { file: target, link } of await incoming(path)) {
      if (limit.stop()) break
      if (hops && target === file.path) continue
      const own = facts(target)
      if (!symbol) { record(target, link.line, link.reexport ? "re-exports module" : "imports module", "direct"); continue }
      if (!exported.length) continue
      const locals = link.names.filter(([outside]) => exported.includes(outside)).map(([, inside]) => inside)
      if (link.reexport) {
        const passed = [...locals, ...(link.star ? exported.filter(x => x !== "default") : []), ...(link.whole ?? [])]
        if (passed.length) record(target, link.line, "re-exports", "direct", passed)
        if (!isPython(target)) continue
      }
      if (link.member) {
        if (exported.includes(link.member)) record(target, [link.at], "references", "direct")
        continue
      }
      for (const local of locals) {
        const uses = own.references(local)
        const passed = [...own.exported.get(local) ?? []]
        if (uses.length) record(target, uses, "references", isPython(target) && own.defines(local) ? "inferred" : "direct", passed)
        else record(target, link.line, passed.length ? "re-exports" : "imports", "direct", passed)
      }
      const plain = exported.filter(x => x !== "default")
      if (link.whole && !link.reexport) {
        const uses = plain.flatMap(x => own.members(link.whole, x)).concat(exported.includes("default") ? (link.commonjs ? own.escapes(link.whole[0]) : own.members(link.whole, "default")) : []).sort((a, b) => a - b)
        const loose = uses.length || link.module ? [] : own.escapes(link.whole[0])
        if (uses.length) record(target, uses, "references", "direct")
        else if (loose.length && !isPython(target)) record(target, loose, "passes module", "inferred")
      }
      const main = link.names.find(([outside]) => outside === "default")?.[1]
      if (main && !exported.includes("default")) {
        const uses = plain.flatMap(x => own.members([main], x)).sort((a, b) => a - b)
        if (uses.length) record(target, uses, "references through default", "inferred")
      }
      if (link.star && !link.reexport) {
        const uses = plain.filter(x => !own.defines(x)).flatMap(x => own.references(x)).sort((a, b) => a - b)
        if (uses.length) record(target, uses, "references through wildcard", "inferred")
      }
      if (!link.names.length && !link.whole && !link.star) record(target, link.line, "loads module", "inferred")
    }
    // Same-file callers stay inside the changed module and carry the trace outward.
    if (hops || !name || name === "default" || !texts.has(path) || !isCode(path)) continue
    const own = facts(path)
    for (const i of own.references(name)) {
      const outer = own.around(i)
      if (outer.some(row => row.name === name)) continue
      const line = own.lineOf(i), trail = [{ relation: "references in same file", at: path + ":" + line }]
      if (!file.symbols.some(s => outer.some(row => row.name === s.name)) && category(path) === "source") {
        add("dependencies", { path, line, kind: "source" }, { basis: "direct", relation: trail[0].relation, changed, hops: 1, symbol: name, ...(symbol.removed && { removed: true }), chain: trail })
      }
      for (const row of outer) push({ path, name: row.name, exported: [...own.exported.get(row.name) ?? []], symbol, file, hops: 1, chain: trail })
    }
  }
  return linked
}

// A shared name is never a dependency. Report an unlinked use only as a lead or an unresolved edge.
function namesakes(files, texts, facts, linked, add, unresolved, limit) {
  const all = new Map()
  for (const file of files) for (const s of file.symbols) if (distinctive(s.name)) all.set(s.name, { s, file })
  if (!all.size) return
  const any = token([...all.keys()])
  const definitions = new Map(), uses = []
  for (const [path, text] of texts) {
    if (limit.stop()) return
    if (!any.test(text)) continue
    const code = isCode(path)
    const own = code ? facts(path) : null
    const lines = code ? [] : text.split("\n")
    if (code) for (const row of own.rows) if (all.has(row.name)) definitions.set(row.name, [...(definitions.get(row.name) ?? []), path])
    for (const [name, { s, file }] of all) {
      if (path === file.path || path === file.oldPath || linked.get(name)?.has(path)) continue
      // Prose needs a compound name or explicit code formatting.
      const match = words(name).length > 1 ? token([name]) : new RegExp("`" + name.replaceAll("$", "\\$") + "(?:\\(\\))?`")
      const spot = code ? own.anywhere(name)[0] : undefined
      const at = spot === undefined ? lines.findIndex(line => match.test(line)) : own.lineOf(spot) - 1
      if (at >= 0) uses.push({ path, line: at + 1, name, s, file, code })
    }
  }
  for (const { path, line, name, s, file, code } of uses) {
    const kind = category(path)
    const changed = file.path + ":" + s.line
    const defined = (definitions.get(name) ?? []).filter(p => p !== file.path && p !== file.oldPath)
    if (kind === "documentation" || !code) {
      if (kind === "documentation" && !defined.length) {
        const history = incident.test(path)
        add(history ? "history" : "obligations", { path, line, kind: history ? "incident" : kind },
          { basis: history ? "historical" : "inferred", relation: "names symbol", changed, symbol: name, chain: [{ relation: "names symbol", at: path + ":" + line }] })
      }
      continue
    }
    if (defined.length) { if (!defined.includes(path)) unresolved.push({ path, line, symbol: name, reason: "multiple definitions" }) }
    else unresolved.push({ path, line, symbol: name, reason: "no resolved import" })
  }
}

function mentions(files, texts, add, limit) {
  const wanted = files.flatMap(file => [...new Set([file.path, file.oldPath].filter(p => p?.includes("/")))].map(path => ({ path, file })))
  if (!wanted.length) return
  for (const [target, text] of texts) {
    if (limit.stop()) return
    for (const { path, file } of wanted) {
      if (target === file.path) continue
      let index = text.indexOf(path)
      // A resolved import already states which names it needs. Its path adds nothing.
      const specifier = at => isCode(target) && /(?:\bfrom\s*|\b(?:import|require)\s*\(?\s*)["'][^"'\n]*$/.test(text.slice(Math.max(0, at - 256), at))
      while (index >= 0 && (specifier(index) || /[\w-]/.test(text[index - 1] ?? "") || /[\w-]/.test(text[index + path.length] ?? "") || /^\.\w/.test(text.slice(index + path.length)))) {
        index = text.indexOf(path, index + 1)
      }
      if (index < 0) continue
      const line = text.slice(0, index).split("\n").length
      const kind = category(target)
      const history = incident.test(target)
      const group = history ? "history" : { documentation: "obligations", test: "verification", source: "dependencies" }[kind]
      const requirement = kind === "documentation" && /(?:^|\/)specs\//.test(target)
      add(group, { path: target, line, kind: history ? "incident" : requirement ? "requirement" : kind }, {
        basis: history ? "historical" : kind === "documentation" ? "direct" : "inferred", relation: "names path", changed: file.path,
        ...(path !== file.path && { oldPath: path }), chain: [{ relation: "names path", at: target + ":" + line }],
      })
    }
  }
}

const citation = /\bspecs?[ /-]?(\d{3})\b/gi
const requirement = /\bFR-0*(\d+)([a-z]?)\b/g

// Follow a requirement cited by the code. A citation inside a changed symbol is direct.
function obligations(files, texts, facts, add, limit, gaps) {
  const specs = new Map()
  for (const path of texts.keys()) {
    const number = path.match(/(?:^|\/)specs\/(\d{3})[-/]/)?.[1]
    if (!number || category(path) !== "documentation" || /-(?:tasks|plan)\.md$/.test(path)) continue
    specs.set(number, [...(specs.get(number) ?? []), path])
  }
  for (const file of files) {
    const text = file.after ?? file.before
    if (!isCode(file.path)) {
      const number = file.path.match(/(?:^|\/)specs\/(\d{3})[-/]/)?.[1]
      if (!number) continue
      for (const [path, body] of texts) {
        if (limit.stop()) return
        if (!isCode(path)) continue
        const at = body.split("\n").findIndex(line => [...line.matchAll(citation)].some(m => m[1] === number))
        if (at < 0) continue
        const kind = category(path)
        add(kind === "test" ? "verification" : "dependencies", { path, line: at + 1, kind },
          { basis: "inferred", relation: "cites changed specification", changed: file.path, chain: [{ relation: "cites", at: path + ":" + (at + 1) }] })
      }
      continue
    }
    const own = file.after !== null && texts.has(file.path) ? facts(file.path) : analyze(text, file.path)
    const rows = own.rows.filter(row => !row.owner)
    text.split("\n").forEach((line, i) => {
      for (const m of line.matchAll(citation)) {
        if (limit.stop()) return
        const cited = specs.get(m[1])
        // Quoted text can be example data. Only a comment promises a real citation.
        if (cited?.length !== 1) {
          if (own.notes.has(i + 1)) gaps.add(cited ? "Cited specification ambiguous" : "Cited specification unavailable")
          continue
        }
        const wanted = [...line.slice(m.index).matchAll(requirement)][0]
        const lines = texts.get(cited[0]).split("\n")
        const name = wanted && new RegExp("\\bFR-0*" + wanted[1] + wanted[2] + "\\b")
        const heading = name ? lines.findIndex(row => /^#/.test(row) && name.test(row)) : -1
        const at = heading >= 0 ? heading : name ? lines.findIndex(row => name.test(row)) : 0
        if (name && at < 0) gaps.add("Cited requirement not found")
        // A leading comment belongs to the declaration that follows it.
        const near = rows.find(row => row.line <= i + 1 && i + 1 <= row.end) ?? rows.find(row => row.line > i + 1 && row.line - i <= 12)
        const symbol = near && file.symbols.find(s => s.name === near.name)
        add("obligations", { path: cited[0], line: Math.max(0, at) + 1, kind: "requirement" }, {
          basis: symbol ? "direct" : "inferred", relation: "cites requirement", changed: file.path + ":" + (i + 1),
          ...(symbol && { symbol: symbol.name }), ...(wanted && { requirement: wanted[0] }),
          chain: [{ relation: "cited at", at: file.path + ":" + (i + 1) }, { relation: "requirement", at: cited[0] + ":" + (Math.max(0, at) + 1) }],
        })
      }
    })
  }
}

function counterparts(files, texts, add) {
  const names = new Map()
  for (const path of texts.keys()) {
    if (category(path) !== "source") continue
    const base = path.split("/").at(-1)
    names.set(base, (names.get(base) ?? 0) + 1)
  }
  for (const path of texts.keys()) {
    if (category(path) !== "test") continue
    const base = path.split("/").at(-1)
    const plain = base.replace(/^test_/, "").replace(/(?:_test|\.(?:spec|test))(?=\.[^.]+$)/, "")
    if (plain === base) continue
    for (const file of files) {
      if (category(file.path) !== "source" || file.path.split("/").at(-1) !== plain || (names.get(plain) ?? 0) > 1) continue
      add("verification", { path, line: 1, kind: "test" },
        { basis: "inferred", relation: "matching test name", changed: file.path, chain: [{ relation: "matching test name", at: path + ":1" }] })
    }
  }
}

// Accept supplied graph rows only when they still describe this exact revision and line.
function graph(leads, texts, files, head, add, gaps) {
  const names = new Map(files.flatMap(file => file.symbols.map(s => [s.name, { s, file }])))
  for (const lead of leads.slice(0, 100)) {
    const line = texts.get(lead?.path)?.split("\n")[lead.line - 1]
    const target = names.get(lead?.symbol)
    if (!head || lead?.revision !== head || !target || line === undefined || !token([lead.symbol]).test(line)) {
      gaps.add("Stale or unusable graph lead ignored")
      continue
    }
    const kind = category(lead.path)
    add(kind === "test" ? "verification" : kind === "documentation" ? "obligations" : "dependencies", { path: lead.path, line: lead.line, kind },
      { basis: "inferred", relation: "graph lead", changed: target.file.path + ":" + target.s.line, symbol: lead.symbol, chain: [{ relation: "graph lead", at: lead.path + ":" + lead.line }] })
  }
}

// Order each group and number its findings. Totals count targets beyond the limit.
function present(found, valid, limit) {
  const totals = {}, findings = []
  // Every step must still hold, not only the last one.
  for (const [key, row] of found) {
    row.explanations = row.explanations.filter(e => e.chain.every(step => valid(step.at.replace(/:\d+$/, ""))))
    if (!row.explanations.length) { found.delete(key); continue }
    // The strongest explanation supplies the citation and basis of its finding.
    row.explanations.sort(strongest)
    const { basis, hops, line } = row.explanations[0]
    Object.assign(row, { basis, hops, ...(line && { line }) })
  }
  const flagged = row => Number(row.explanations.some(e => e.removed))
  for (const group of groups) {
    const rows = [...found.values()].filter(row => row.group === group && valid(row.path)).sort((a, b) =>
      order[a.basis] - order[b.basis] || a.hops - b.hops || flagged(b) - flagged(a) ||
      b.explanations.length - a.explanations.length || compare(a.path ?? a.sha, b.path ?? b.sha))
    totals[group] = rows.length
    rows.slice(0, limit).forEach((row, i) => {
      const more = row.explanations.length - maxExplanations
      findings.push({ id: group[0] + (i + 1), ...row, explanations: row.explanations.slice(0, maxExplanations), ...(more > 0 && { moreExplanations: more }) })
    })
  }
  return { totals, findings }
}

export async function impact({ repo = ".", base, staged = false, file, scope = [], limit = 10, signal,
  timeoutMs = limits.timeoutMs, leads = [], coChange = false, beforeRevalidate }) {
  checkStandalone(process.env)
  if ([base !== undefined, staged, file !== undefined].filter(Boolean).length !== 1) {
    throw new ScoutError("Choose exactly one of --base, --staged or --file.")
  }
  if (base !== undefined && (!base || base.startsWith("-") || /[\x00-\x20\x7f]/.test(base))) throw new ScoutError("Supply a local comparison ref.")
  const scopes = scope.map(scopePath)
  const gaps = new Set()
  const resources = budget(timeoutMs, signal, gaps)
  const request = { repo, base, staged, file, scopes }
  const counts = { changed: 0, scanned: 0, skipped: 0, excluded: 0, bytes: 0, externalCalls: 0 }
  const report = (outcome, rest = {}) => ({
    schemaVersion, operation: "impact", mode: "local", persisted: false, verified: false, outcome, partial: gaps.size > 0,
    scope: scopes, limits: { ...limits, timeoutMs, results: limit }, comparison: rest.comparison ?? null,
    changed: rest.changed ?? [], excluded: rest.excluded ?? {}, counts,
    totals: rest.totals ?? Object.fromEntries(groups.map(g => [g, 0])), findings: rest.findings ?? [],
    unresolved: rest.unresolved ?? { count: 0, edges: [] }, gaps: [...gaps],
    ...(gaps.size && { incomplete: incomplete(gaps) }),
  })
  let diff
  try { diff = await changes(request, resources) }
  catch (error) {
    if (!resources.stop()) throw error instanceof ScoutError ? error : new ScoutError("Local comparison failed.", 1)
    gaps.add("Comparison incomplete")
    return report("unavailable")
  }
  for (const gap of diff.gaps) gaps.add(gap)
  const { tree, comparison, files, excluded } = diff
  counts.changed = files.length
  const changed = files.map(({ path, oldPath, status, symbols, lines }) => ({ path, ...(oldPath && { oldPath }), status,
    ...(lines && { added: lines.added.length, removed: lines.removed.length }),
    symbols: symbols.map(({ name, line, side, removed }) => ({ name, line, side, ...(removed && { removed }) })) }))
  const shown = { comparison, changed, excluded }
  if (comparison.unavailable) return report("unavailable", shown)
  if (!files.length) return report(gaps.size || Object.keys(excluded).length ? "no-analyzable-changes" : "empty", shown)
  const before = fingerprint(diff)

  // Reserve time to revalidate. A slow phase then costs coverage, not proven links.
  const phase = share => {
    const phaseGaps = new Set()
    const left = Math.max(1, Math.floor((resources.deadline - Date.now()) * share))
    return { limit: budget(left, signal, phaseGaps), settle() { for (const gap of phaseGaps) gaps.add(gap) } }
  }
  const reading = phase(0.6)
  const texts = await corpus(tree, scopes, staged, reading.limit, gaps, counts)
  const tracing = phase(0.6)
  const cache = new Map()
  function facts(path, text = texts.get(path)) {
    if (!cache.has(path)) cache.set(path, analyze(text, path))
    return cache.get(path)
  }
  const { found, add } = collector(new Set(files.flatMap(f => [f.path, f.oldPath])), staged ? "index" : "worktree")
  const unresolved = []
  const linked = await traverse(files, tree, texts, facts, add, unresolved, tracing.limit, gaps)
  namesakes(files, texts, facts, linked, add, unresolved, tracing.limit)
  mentions(files, texts, add, tracing.limit)
  obligations(files, texts, facts, add, tracing.limit, gaps)
  counterparts(files, texts, add)
  graph(leads, texts, files, comparison.head, add, gaps)
  const paths = [...new Set(files.flatMap(f => [f.oldPath, f.path]).filter(Boolean))]
  const cutoff = comparison.mode === "base" ? comparison.from : comparison.head
  if (!tracing.limit.stop()) {
    if (!cutoff) gaps.add("No prior history")
    else {
      for (const { sha, path } of await priorFixes(tree.root, paths, cutoff, tracing.limit, gaps)) {
        add("history", { sha, kind: "commit" }, { basis: "historical", relation: "prior fix or revert", changed: path, chain: [{ relation: "changed by", at: sha }] })
      }
      if (coChange) {
        const known = new Set([...found.values()].map(row => row.path))
        for (const row of await cochange({ root: tree.root, seeds: paths, cutoff, usable: path => texts.has(path) && !known.has(path) }, tracing.limit, gaps)) {
          add("history", { path: row.path, line: 1, kind: category(row.path) },
            { basis: "historical", relation: "changed together", changed: row.seed, joint: row.joint, commits: row.commits, chain: [{ relation: "changed together", at: row.path }] })
        }
      }
    }
  }
  await beforeRevalidate?.()
  let current
  if (!resources.stop()) {
    try { current = fingerprint(await changes(request, resources)) }
    catch { gaps.add("Revalidation incomplete") }
  }
  reading.settle()
  tracing.settle()
  if (current !== before) {
    gaps.add(current ? "Comparison changed during analysis" : "Revalidation incomplete")
    return report("partial", shown)
  }
  // Drop a target edited after it was read. Its line can no longer be trusted.
  const fresh = new Map()
  function valid(path) {
    // A commit or an unread path has no working text to compare.
    if (staged || !texts.has(path)) return true
    if (!fresh.has(path)) {
      const now = readText(tree.root, path, limits, limits.fileBytes).text?.replaceAll("\r\n", "\n")
      fresh.set(path, now === texts.get(path))
      if (now !== texts.get(path)) gaps.add("Target changed during analysis")
    }
    return fresh.get(path)
  }
  const { totals, findings } = present(found, valid, limit)
  const edges = unresolved.filter(edge => valid(edge.path)).sort((a, b) => compare(a.path, b.path) || a.line - b.line)
  const outcome = gaps.size ? "partial" : findings.length ? "analyzed" : "no-observed-links"
  return report(outcome, { ...shown, totals, findings, unresolved: { count: edges.length, edges: edges.slice(0, limit) } })
}
