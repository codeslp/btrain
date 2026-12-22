import { setImmediate as yieldTurn } from "node:timers/promises"
import { limits, schemaVersion, ScoutError } from "./contract.mjs"
import { budget, incomplete } from "./limits.mjs"
import { checkStandalone, eligible, scopePath } from "./policy.mjs"
import { blobId, blobs, changes, fingerprint, isGenerated } from "./diff.mjs"
import { bareCode, enclosing, imports, isCode, outline, stem, token } from "./outline.mjs"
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

// Read permitted tracked text once. In staged mode replace edited files with index blobs.
async function corpus(tree, scopes, staged, limit, gaps, counts) {
  const weight = file => ({ source: isCode(file) ? 0 : 2, test: 0, documentation: 1 })[category(file)]
  const files = tree.files.filter(file => {
    if (!eligible(file, scopes) || isGenerated(file)) counts.excluded++
    else if (media.test(file)) counts.skipped++
    else return true
  }).sort((a, b) => weight(a) - weight(b))
  const texts = new Map(), edited = []
  let next = performance.now() + 20
  function keep(file, text) {
    counts.scanned++
    texts.set(file, text.replaceAll("\r\n", "\n"))
  }
  for (const file of files) {
    if (performance.now() >= next) { await yieldTurn(); next = performance.now() + 20 }
    if (limit.stop()) break
    const data = readText(tree.root, file, limits, limits.totalBytes - counts.bytes)
    counts.bytes += data.bytes ?? 0
    if (staged && (data.gap === "unavailable" || (data.text !== undefined && blobId(data.text, tree.oids.get(file)) !== tree.oids.get(file)))) {
      edited.push(file)
      continue
    }
    if (data.gap) gaps.add("Skipped input: " + data.gap)
    if (data.text) keep(file, data.text)
    else counts.skipped++
  }
  if (edited.length && !limit.stop()) {
    let loaded = new Map()
    try { loaded = await blobs(tree.root, edited.map(file => tree.oids.get(file)), limit, limits.totalBytes - counts.bytes) }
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

// Walk only references bound by a local import, or uses in the defining module.
async function traverse(files, texts, facts, add, limit, gaps) {
  const importers = new Map()
  let next = performance.now() + 20
  for (const [file, text] of texts) {
    if (performance.now() >= next) { await yieldTurn(); next = performance.now() + 20 }
    if (limit.stop()) return new Map()
    if (!isCode(file)) continue
    for (const link of facts(file, text).imports) {
      if (!importers.has(link.target)) importers.set(link.target, [])
      importers.get(link.target).push({ file, link })
    }
  }
  // An absolute Python module may sit below a source root. Accept a unique suffix only.
  const modules = new Map()
  for (const file of texts.keys()) if (/\.pyi?$/.test(file)) modules.set(stem(file), file)
  function incoming(module, python) {
    const exact = importers.get(module) ?? []
    if (!python) return exact
    const extra = []
    for (let cut = module.indexOf("/"); cut >= 0; cut = module.indexOf("/", cut + 1)) {
      const tail = module.slice(cut + 1)
      const rows = (importers.get(tail) ?? []).filter(row => row.link.loose)
      if (rows.length && [...modules.keys()].filter(m => m === tail || m.endsWith("/" + tail)).length <= 1) extra.push(...rows)
    }
    return [...exact, ...extra]
  }
  const queue = [], visited = new Set(), linked = new Map()
  function push(item) {
    const key = item.path + "\0" + (item.name ?? "")
    if (visited.has(key)) return
    if (visited.size >= maxFrontier) { gaps.add("Traversal limit reached"); return }
    visited.add(key)
    queue.push(item)
  }
  for (const file of files) {
    for (const path of new Set([file.path, file.oldPath].filter(Boolean))) {
      for (const s of file.symbols) push({ path, name: s.name, symbol: s, file, hops: 0, chain: [] })
      if (isCode(path) && (!file.symbols.length || file.status === "deleted" || path === file.oldPath)) push({ path, file, hops: 0, chain: [] })
    }
  }
  for (let at = 0; at < queue.length; at++) {
    if (at % 16 === 0) await yieldTurn()
    if (limit.stop()) break
    const item = queue[at]
    const { path, name, symbol, file, hops, chain } = item
    const changed = file.path + (symbol ? ":" + symbol.line : "")
    const basis = hops ? "inferred" : "direct"
    function record(target, line, relation, following) {
      const kind = category(target)
      const locator = target + ":" + line
      const trail = [...chain, { relation, at: locator }]
      add(kind === "test" ? "verification" : "dependencies", { path: target, line, kind }, {
        basis, relation, changed, hops: hops + 1, ...(symbol && { symbol: symbol.name }), ...(symbol?.removed && { removed: true }), chain: trail,
      })
      if (!hops && symbol) {
        if (!linked.has(symbol.name)) linked.set(symbol.name, new Set())
        linked.get(symbol.name).add(target)
      }
      if (kind === "test" || hops) return
      for (const row of following) push({ path: target, name: row, symbol, file, hops: hops + 1, chain: trail })
    }
    for (const { file: target, link } of incoming(stem(path), /\.pyi?$/.test(path))) {
      if (target === path || (target === file.path && target !== path)) continue
      const { lines, rows } = facts(target)
      if (!name) {
        record(target, link.line, link.reexport ? "re-exports module" : "imports module", [])
        continue
      }
      const locals = []
      if (link.names.has(name)) locals.push(link.names.get(name))
      if (symbol?.isDefault && !hops && link.names.has("default")) locals.push(link.names.get("default"))
      if (link.reexport) {
        if (locals.length || link.whole === "*") record(target, link.line, "re-exports", locals.length ? locals : [name])
        continue
      }
      // A namespace, a module object or a bare load can still reach the name.
      const open = !locals.length && (link.whole || !link.names.size || (link.names.has("default") && !symbol?.isDefault))
      if (!locals.length && !open) continue
      const match = token(locals.length ? locals : [name])
      const uses = []
      const statements = facts(target).imports
      lines.forEach((line, i) => {
        if (match.test(bareCode(line, target)) && !statements.some(s => s.line <= i + 1 && i + 1 <= s.end && /^\s*(?:import|from|export|[\w$,\s})]+(?:from|$))/.test(line))) uses.push(i + 1)
      })
      if (!uses.length) {
        if (locals.length) record(target, link.line, "imports", [])
        continue
      }
      const following = new Set(uses.flatMap(n => enclosing(rows, n).slice(0, 1).map(row => row.name)))
      record(target, uses[0], "references", following)
    }
    // Same-file callers stay inside the changed module and carry the trace outward.
    if (name && texts.has(path)) {
      const { lines, rows } = facts(path)
      const own = rows.filter(row => row.name === name)
      const match = token([name])
      for (const [i, line] of lines.entries()) {
        if (own.some(row => row.line <= i + 1 && i + 1 <= row.end) || !match.test(bareCode(line, path))) continue
        const outer = enclosing(rows, i + 1)[0]
        if (hops || outer?.name === name) continue
        if (!file.symbols.some(s => s.name === outer?.name) && category(path) === "source") {
          add("dependencies", { path, line: i + 1, kind: "source" }, { basis: "direct", relation: "references in same file", changed, hops: 1, symbol: name,
            ...(symbol.removed && { removed: true }), chain: [{ relation: "references in same file", at: path + ":" + (i + 1) }] })
        }
        if (!outer) continue
        push({ path, name: outer.name, symbol, file, hops: 1, chain: [{ relation: "references", at: path + ":" + (i + 1) }] })
      }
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
    const { lines, rows } = facts(path)
    if (code) for (const row of rows) if (all.has(row.name)) definitions.set(row.name, [...(definitions.get(row.name) ?? []), path])
    for (const [name, { s, file }] of all) {
      if (path === file.path || path === file.oldPath || linked.get(name)?.has(path)) continue
      // Prose needs a compound name or explicit code formatting.
      const match = code || words(name).length > 1 ? token([name]) : new RegExp("`" + name.replaceAll("$", "\\$") + "(?:\\(\\))?`")
      const at = lines.findIndex(line => match.test(code ? bareCode(line, path) : line))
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
function obligations(files, texts, facts, add, gaps) {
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
        if (!isCode(path)) continue
        const at = body.split("\n").findIndex(line => [...line.matchAll(citation)].some(m => m[1] === number))
        if (at < 0) continue
        const kind = category(path)
        add(kind === "test" ? "verification" : "dependencies", { path, line: at + 1, kind },
          { basis: "inferred", relation: "cites changed specification", changed: file.path, chain: [{ relation: "cites", at: path + ":" + (at + 1) }] })
      }
      continue
    }
    const rows = file.after === null ? outline(text) : texts.has(file.path) ? facts(file.path).rows : outline(text)
    text.split("\n").forEach((line, i) => {
      for (const m of line.matchAll(citation)) {
        const cited = specs.get(m[1])
        if (!cited) { gaps.add("Cited specification unavailable"); continue }
        if (cited.length > 1) { gaps.add("Cited specification ambiguous"); continue }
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
    if (!cache.has(path)) cache.set(path, { lines: text.split("\n"), rows: isCode(path) ? outline(text) : [], imports: imports(path, text) })
    return cache.get(path)
  }
  const { found, add } = collector(new Set(files.flatMap(f => [f.path, f.oldPath])), staged ? "index" : "worktree")
  const unresolved = []
  const linked = await traverse(files, texts, facts, add, tracing.limit, gaps)
  namesakes(files, texts, facts, linked, add, unresolved, tracing.limit)
  mentions(files, texts, add, tracing.limit)
  obligations(files, texts, facts, add, gaps)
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
        for (const row of await cochange({ root: tree.root, seeds: paths, cutoff, scopes }, tracing.limit, gaps)) {
          if (!known.has(row.path) && texts.has(row.path)) add("history", { path: row.path, line: 1, kind: category(row.path) },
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
    if (staged || !path) return true
    if (!fresh.has(path)) {
      const now = readText(tree.root, path, limits, limits.fileBytes).text?.replaceAll("\r\n", "\n")
      fresh.set(path, now === texts.get(path))
      if (now !== texts.get(path)) gaps.add("Target changed during analysis")
    }
    return fresh.get(path)
  }
  const totals = {}, findings = []
  // The strongest explanation supplies the citation and basis of its finding.
  for (const row of found.values()) {
    row.explanations.sort(strongest)
    const { basis, hops, line } = row.explanations[0]
    Object.assign(row, { basis, hops, ...(line && { line }) })
  }
  for (const group of groups) {
    const rows = [...found.values()].filter(row => row.group === group && valid(row.path)).sort((a, b) =>
      order[a.basis] - order[b.basis] || a.hops - b.hops || Number(!!b.explanations.some(e => e.removed)) - Number(!!a.explanations.some(e => e.removed)) ||
      b.explanations.length - a.explanations.length || compare(a.path ?? a.sha, b.path ?? b.sha))
    totals[group] = rows.length
    for (const row of rows.slice(0, limit)) {
      const { explanations } = row
      findings.push({ id: group[0] + (findings.filter(f => f.group === group).length + 1), ...row, explanations: explanations.slice(0, maxExplanations),
        ...(explanations.length > maxExplanations && { moreExplanations: explanations.length - maxExplanations }) })
    }
  }
  const edges = unresolved.filter(edge => valid(edge.path)).sort((a, b) => compare(a.path, b.path) || a.line - b.line)
  const outcome = gaps.size ? "partial" : findings.length ? "analyzed" : "no-observed-links"
  return report(outcome, { ...shown, totals, findings, unresolved: { count: edges.length, edges: edges.slice(0, limit) } })
}
