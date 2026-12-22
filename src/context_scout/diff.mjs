import { createHash } from "node:crypto"
import { setImmediate as yieldTurn } from "node:timers/promises"
import { limits, ScoutError } from "./contract.mjs"
import { eligible, scopePath } from "./policy.mjs"
import { git, inventory } from "./git.mjs"
import { readText } from "./reads.mjs"
import { analyze, isCode } from "./outline.mjs"

const maxFiles = 200
const maxSymbols = 64
const zero = /^0+$/
const generated = /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|uv\.lock|poetry\.lock|Cargo\.lock)$|\.min\.[cm]?js$|\.(?:map|snap)$/

export const isGenerated = file => generated.test(file)

export function blobId(text, like) {
  const body = Buffer.from(text)
  return createHash(like.length === 64 ? "sha256" : "sha1").update("blob " + body.length + "\0").update(body).digest("hex")
}

// A stat refresh can invoke a clean filter named by local configuration.
// Blank every configured driver so that listing changes never starts a program.
async function inertFilters(root, limit) {
  let listed = ""
  try { listed = await git(root, ["config", "--null", "--name-only", "--get-regexp", "^filter\\."], limit) }
  catch { if (limit.stop()) throw new ScoutError("Comparison interrupted.", 1) }
  const drivers = new Set(listed.split("\0").filter(Boolean).map(key => key.slice(0, key.lastIndexOf("."))))
  const pairs = [...drivers].flatMap(name => [[name + ".clean", ""], [name + ".smudge", ""], [name + ".process", ""], [name + ".required", "false"]])
  const env = { GIT_CONFIG_COUNT: String(pairs.length) }
  pairs.forEach(([key, value], i) => { env["GIT_CONFIG_KEY_" + i] = key; env["GIT_CONFIG_VALUE_" + i] = value })
  return env
}

// Blanked filters leave raw working bytes. Say so when a changed file uses one.
async function filtered(root, paths, limit) {
  const fields = (await git(root, ["check-attr", "-z", "--stdin", "filter"], limit, { input: paths.join("\0") + "\0" })).split("\0")
  return fields.some((value, i) => i % 3 === 2 && value !== "unspecified" && value !== "unset")
}

// Read local objects by ID in one child. Sizes are checked before any body is requested.
export async function blobs(root, ids, limit, remaining = limits.totalBytes) {
  const result = new Map()
  const wanted = [...new Set(ids)].filter(id => !zero.test(id))
  if (!wanted.length) return result
  const sizes = (await git(root, ["cat-file", "--batch-check"], limit, { input: wanted.join("\n") + "\n" })).trim().split("\n")
  const fetch = []
  for (const row of sizes) {
    const [id, type, size] = row.split(" ")
    if (type !== "blob") result.set(id, { gap: "unavailable" })
    else if (Number(size) > limits.fileBytes) result.set(id, { gap: "oversized" })
    else if (Number(size) > remaining) result.set(id, { gap: "byte limit" })
    else { remaining -= Number(size); fetch.push(id) }
  }
  if (!fetch.length) return result
  const body = await git(root, ["cat-file", "--batch"], limit, { input: fetch.join("\n") + "\n", raw: true, cap: 2 * limits.childBytes })
  let at = 0
  for (const id of fetch) {
    const end = body.indexOf(10, at)
    const [found, , length] = body.subarray(at, Math.max(at, end)).toString().split(" ")
    const size = Number(length)
    if (end < 0 || found !== id || !Number.isSafeInteger(size)) {
      result.set(id, { gap: "unavailable" })
      break
    }
    const data = body.subarray(end + 1, end + 1 + size)
    result.set(id, data.includes(0) ? { binary: true } : { text: data.toString("utf8"), bytes: size })
    at = end + 2 + size
  }
  return result
}

// Lines that differ on each side. Unique shared lines anchor the comparison and
// anything between anchors without a match counts as changed.
export function changedLines(before, after) {
  const a = before === "" ? [] : before.replaceAll("\r\n", "\n").split("\n")
  const b = after === "" ? [] : after.replaceAll("\r\n", "\n").split("\n")
  const removed = [], added = []
  const work = [[0, a.length, 0, b.length]]
  while (work.length) {
    let [a0, a1, b0, b1] = work.pop()
    while (a0 < a1 && b0 < b1 && a[a0] === b[b0]) { a0++; b0++ }
    while (a0 < a1 && b0 < b1 && a[a1 - 1] === b[b1 - 1]) { a1--; b1-- }
    const seen = new Map()
    if (a0 < a1 && b0 < b1) {
      for (let i = a0; i < a1; i++) seen.set(a[i], seen.has(a[i]) ? { twice: true } : { i })
      for (let j = b0; j < b1; j++) {
        const row = seen.get(b[j])
        if (row) { if (row.j === undefined) row.j = j; else row.twice = true }
      }
    }
    const pairs = [...seen.values()].filter(row => !row.twice && row.j !== undefined)
    // Longest increasing run keeps anchors in order on both sides.
    const tails = []
    for (const row of pairs) {
      let low = 0, high = tails.length
      while (low < high) { const mid = (low + high) >> 1; if (tails[mid].j < row.j) low = mid + 1; else high = mid }
      row.back = tails[low - 1]
      tails[low] = row
    }
    if (!tails.length) {
      for (let i = a0; i < a1; i++) removed.push(i + 1)
      for (let j = b0; j < b1; j++) added.push(j + 1)
      continue
    }
    let endA = a1, endB = b1
    for (let row = tails.at(-1); row; row = row.back) {
      work.push([row.i + 1, endA, row.j + 1, endB])
      endA = row.i
      endB = row.j
    }
    work.push([a0, endA, b0, endB])
  }
  const order = (x, y) => x - y
  return { removed: removed.sort(order), added: added.sort(order) }
}

function similarity(before, after) {
  const count = new Map()
  const a = before.split("\n").filter(x => x.trim()), b = after.split("\n").filter(x => x.trim())
  for (const line of a) count.set(line, (count.get(line) ?? 0) + 1)
  let shared = 0
  for (const line of b) {
    const left = count.get(line)
    if (left) { shared++; count.set(line, left - 1) }
  }
  return shared / Math.max(1, a.length, b.length)
}

// Pair a deletion with an addition only when most lines survived the move.
function pairRenames(files, limit) {
  const gone = files.filter(f => f.status === "deleted" && f.before)
  const fresh = files.filter(f => f.status === "added" && f.after)
  if (gone.length * fresh.length > 2500) return true
  const pairs = []
  for (const from of gone) {
    for (const to of fresh) {
      if (limit.stop()) return true
      const score = from.before === to.after ? 1 : similarity(from.before, to.after)
      if (score >= 0.5) pairs.push({ from, to, score })
    }
  }
  pairs.sort((x, y) => y.score - x.score || (x.from.path < y.from.path ? -1 : 1))
  const used = new Set()
  for (const { from, to } of pairs) {
    if (used.has(from) || used.has(to)) continue
    used.add(from).add(to)
    Object.assign(to, { status: "renamed", oldPath: from.path, before: from.before })
    files.splice(files.indexOf(from), 1)
  }
  return false
}

// Rows and changed lines are both ordered, so one pass finds every overlap.
function touched(rows, changed) {
  return rows.filter(row => {
    let low = 0, high = changed.length
    while (low < high) { const mid = (low + high) >> 1; if (changed[mid] < row.line) low = mid + 1; else high = mid }
    return changed[low] <= row.end
  })
}

function symbols(file, gaps) {
  const found = new Map()
  if (!isCode(file.path) && !isCode(file.oldPath ?? "")) return found
  const none = { rows: [], exported: new Map(), balanced: true, codeLines: new Set(), importLines: new Set() }
  const now = file.after === null ? none : analyze(file.after, file.path)
  const old = file.before === null ? none : analyze(file.before, file.oldPath ?? file.path)
  if (!now.balanced || !old.balanced) gaps.add("Source structure unclear")
  const key = row => (row.owner ?? "") + "." + row.name
  const index = side => new Map([...side.rows].reverse().map(row => [key(row), row]))
  const current = index(now), earlier = index(old)
  function collect(rows, side) {
    for (const row of rows) {
      if (found.has(key(row))) continue
      const removed = side === "old" && !current.has(key(row))
      const exported = row.owner ? [] : [...new Set([...now.exported.get(row.name) ?? [], ...(earlier.has(key(row)) ? old.exported.get(row.name) ?? [] : [])])]
      found.set(key(row), { name: row.name, line: (side === "old" && current.get(key(row)) || row).line, side: removed ? "old" : "new", exported,
        ...(row.owner && { owner: row.owner }), ...(removed && { removed: true }) })
    }
  }
  if (!file.lines) { collect(now.rows, "new"); return found }
  collect(touched(now.rows, file.lines.added), "new")
  collect(touched(old.rows, file.lines.removed), "old")
  // A change outside every known declaration affects the module as a whole.
  for (const [side, lines] of [[now, file.lines.added], [old, file.lines.removed]]) {
    const covered = new Set()
    for (const row of side.rows) if (!row.owner) for (let n = row.line; n <= row.end; n++) covered.add(n)
    for (const n of lines) {
      if (covered.has(n) || !side.codeLines.has(n)) continue
      if (side.importLines.has(n)) file.loose ??= "imports"
      else file.loose = "code"
    }
  }
  return found
}

async function one(root, args, limit) {
  return (await git(root, args, limit)).trim()
}

async function resolveBase(root, base, limit) {
  const missing = gap => ({ gap })
  let commit, head
  try { head = await one(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", "HEAD^{commit}"], limit) }
  catch { return missing("No commit on the current branch") }
  try { commit = await one(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", base + "^{commit}"], limit) }
  catch { return missing("Comparison base unavailable locally") }
  let found
  try { found = (await one(root, ["merge-base", "--all", commit, head], limit)).split("\n") }
  catch {
    const shallow = await one(root, ["rev-parse", "--is-shallow-repository"], limit).catch(() => "")
    return missing(shallow === "true" ? "No merge base in shallow history" : "No merge base with the current branch")
  }
  if (found.length !== 1) return missing("Ambiguous merge base")
  return { head, revision: found[0] }
}

async function listing(root, revision, cached, env, limit) {
  const args = ["diff-index", "--raw", "-z", "--no-renames", "--no-abbrev", "--ignore-submodules=all", "--no-ext-diff", "--no-textconv", "--ita-invisible-in-index"]
  const fields = (await git(root, [...args, ...(cached ? ["--cached"] : []), revision, "--"], limit, { env })).split("\0")
  const rows = []
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [oldMode, newMode, oldId, newId, status] = fields[i].slice(1).split(" ")
    rows.push({ path: fields[i + 1], oldMode, newMode, oldId, newId, status })
  }
  return rows
}

// Enumerate one comparison. Every omitted change leaves a reason and a count.
export async function changes({ repo, base, staged, file, scopes = [] }, limit) {
  const tree = await inventory(repo, limit)
  const { root } = tree
  const gaps = new Set(tree.conflicts ? ["Unmerged entries skipped"] : [])
  const excluded = new Map()
  const omit = reason => excluded.set(reason, (excluded.get(reason) ?? 0) + 1)
  const done = (comparison, files = []) => ({ tree, comparison, files, gaps, excluded: Object.fromEntries(excluded) })
  if (file !== undefined) {
    const target = scopePath(file)
    if (!tree.oids.has(target) || !eligible(target, scopes)) throw new ScoutError("Choose a permitted tracked file.")
    const head = await one(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], limit).catch(() => null)
    const comparison = { mode: "file", prospective: true, revision: "worktree", head }
    const data = readText(root, target, limits, limits.totalBytes)
    if (!data.text) {
      gaps.add("File content unavailable: " + (data.gap ?? "binary or empty"))
      return done({ ...comparison, unavailable: true })
    }
    const row = { path: target, status: "unchanged", before: null, after: data.text, lines: null }
    return done(comparison, [finish(row, gaps)])
  }
  let comparison
  if (staged) {
    const head = await one(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], limit).catch(() => null)
    if (limit.stop()) throw new ScoutError("Comparison interrupted.", 1)
    const empty = head ?? await one(root, ["hash-object", "-t", "tree", "--stdin"], limit)
    comparison = { mode: "staged", head, from: empty, to: "index", ...(!head && { unborn: true }) }
  } else {
    const found = await resolveBase(root, base, limit)
    if (limit.stop()) throw new ScoutError("Comparison interrupted.", 1)
    if (found.gap) {
      gaps.add(found.gap)
      return done({ mode: "base", unavailable: true })
    }
    comparison = { mode: "base", head: found.head, from: found.revision, to: "worktree" }
  }
  const env = await inertFilters(root, limit)
  const listed = await listing(root, comparison.from, staged, env, limit)
  if (!staged) {
    const others = (await git(root, ["ls-files", "--others", "--exclude-standard", "-z"], limit)).split("\0").length - 1
    if (others) excluded.set("untracked", others)
  }
  const files = []
  for (const row of listed) {
    if (row.status === "U") continue
    if (!eligible(row.path, scopes)) omit("restricted or out of scope")
    else if (isGenerated(row.path)) omit("generated")
    else if (![row.oldMode, row.newMode].every(mode => mode.startsWith("100") || zero.test(mode))) {
      omit("link or submodule")
      if (isCode(row.path) && row.oldMode.startsWith("100")) gaps.add("Code replaced by a link was not traced")
    }
    else if (files.length === maxFiles) omit("change limit")
    else files.push(row)
  }
  if (excluded.has("change limit")) gaps.add("Changed file limit reached")
  if (!staged && files.length && env.GIT_CONFIG_COUNT !== "0" && await filtered(root, files.map(row => row.path), limit)) gaps.add("Configured content filter not applied")
  const loaded = await blobs(root, files.flatMap(row => [row.oldId, row.newId]), limit)
  const result = []
  for (const row of files) {
    if (limit.stop()) break
    const old = zero.test(row.oldMode) ? { text: null } : loaded.get(row.oldId) ?? { gap: "unavailable" }
    let now = { text: null }
    if (!zero.test(row.newMode)) {
      if (staged || !zero.test(row.newId)) now = loaded.get(row.newId) ?? { gap: "unavailable" }
      else {
        now = readText(root, row.path, limits, limits.totalBytes)
        if (!now.gap && now.text === undefined) now = { binary: true }
      }
    }
    if (old.gap || now.gap) { omit(old.gap ?? now.gap); gaps.add("Changed content unavailable"); continue }
    if (old.binary || now.binary) { omit("binary"); continue }
    // A stale stat entry can list a file whose bytes never changed.
    if (old.text !== null && now.text !== null && old.text.replaceAll("\r\n", "\n") === now.text.replaceAll("\r\n", "\n")) {
      if (row.oldMode !== row.newMode) omit("mode only")
      continue
    }
    const status = old.text === null ? "added" : now.text === null ? "deleted" : "modified"
    result.push({ path: row.path, status, before: old.text, after: now.text })
  }
  if (limit.stop()) gaps.add("Comparison incomplete")
  if (pairRenames(result, limit)) gaps.add("Rename detection incomplete")
  for (const row of result) {
    await yieldTurn()
    if (limit.stop()) { gaps.add("Comparison incomplete"); row.symbols = []; continue }
    row.lines = changedLines(row.before ?? "", row.after ?? "")
    finish(row, gaps)
  }
  return done(comparison, result)
}

function finish(row, gaps) {
  const all = [...symbols(row, gaps).values()]
  if (all.length > maxSymbols) gaps.add("Changed symbol limit reached")
  row.symbols = all.sort((a, b) => Number(!!b.removed) - Number(!!a.removed) || a.line - b.line).slice(0, maxSymbols)
  return row
}

// Fingerprint the comparison so findings from an edited diff are never returned.
export function fingerprint({ comparison, files }) {
  const hash = createHash("sha256").update(JSON.stringify(comparison))
  for (const row of files) hash.update(JSON.stringify([row.path, row.oldPath, row.status, row.before, row.after]))
  return hash.digest("hex")
}
