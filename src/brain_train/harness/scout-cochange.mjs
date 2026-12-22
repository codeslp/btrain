import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { devNull, tmpdir } from "node:os"
import { join } from "node:path"
import { impact } from "../../context_scout/impact.mjs"
import { isGenerated } from "../../context_scout/diff.mjs"
import { isCode } from "../../context_scout/outline.mjs"
import { eligible } from "../../context_scout/policy.mjs"
import { category } from "../../context_scout/search.mjs"

const first = 10
const env = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" }
const git = (cwd, ...args) => execFileSync("git", ["-c", `core.hooksPath=${devNull}`, ...args], { cwd, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })

// The rule fixes every case from the head commit alone. No result can influence selection.
export function selectCases(repo, { head, count = 20 }) {
  const cases = []
  for (const row of git(repo, "log", "--no-merges", "--format=%H %P", head).trim().split("\n")) {
    if (cases.length === count) break
    const [commit, parent] = row.split(" ")
    if (!parent) continue
    const paths = git(repo, "diff-tree", "-r", "-z", "--no-commit-id", "--name-only", "--no-renames", parent, commit).split("\0")
      .filter(p => p && eligible(p, []) && !isGenerated(p))
    if (paths.length < 2 || paths.length > 12) continue
    const existing = new Set(git(repo, "ls-tree", "-r", "-z", "--name-only", parent, "--", ...paths).split("\0").filter(Boolean))
    const seed = paths.find(p => existing.has(p) && isCode(p) && category(p) === "source")
    const expected = paths.filter(p => p !== seed && existing.has(p))
    if (seed && expected.length) cases.push({ commit, parent, seed, expected })
  }
  return cases
}

const median = values => {
  const sorted = [...values].sort((a, b) => a - b), half = sorted.length >> 1
  return sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2
}

function score(rows, arm, cut) {
  let hits = 0, returned = 0, expected = 0
  for (const row of rows) {
    const targets = row[arm].targets.slice(0, cut)
    hits += targets.filter(p => row.expected.includes(p)).length
    returned += targets.length
    expected += row.expected.length
  }
  return { hits, returned, expected, precision: returned ? hits / returned : null, recall: expected ? hits / expected : null }
}

// Enable hints only on a strict recall gain with no precision or latency loss.
export function decide(rows, cut = first) {
  const direct = score(rows, "direct", cut), hints = score(rows, "hints", cut)
  const addedMs = median(rows.map(r => r.hints.ms)) - median(rows.map(r => r.direct.ms))
  const losses = rows.filter(r => r.direct.targets.slice(0, cut).some(p => r.expected.includes(p) && !r.hints.targets.slice(0, cut).includes(p))).length
  const measured = rows.length > 0 && direct.precision !== null && hints.precision !== null
  const enable = measured && hints.recall > direct.recall && hints.precision >= direct.precision && addedMs <= 500 && !losses
  return { cases: rows.length, direct, hints, addedMs, losses, partial: rows.filter(r => r.partial).length, recommendation: enable ? "enable" : "leave off" }
}

// Work in a disposable clone. The source checkout is never switched or written.
export async function compare(repo, cases) {
  const base = mkdtempSync(join(tmpdir(), "scout-cochange-"))
  try {
    git(base, "clone", "-q", "--shared", "--no-checkout", git(repo, "rev-parse", "--absolute-git-dir").trim(), "copy")
    const copy = join(base, "copy")
    const rows = []
    for (const [index, { commit, parent, seed, expected }] of cases.entries()) {
      git(copy, "checkout", "-q", "--detach", "--force", parent)
      const row = { commit, expected }
      // Alternate order so a warm file cache does not favour one arm.
      for (const arm of index % 2 ? ["hints", "direct"] : ["direct", "hints"]) {
        const started = performance.now()
        const report = await impact({ repo: copy, file: seed, limit: 50, coChange: arm === "hints" })
        const rank = { direct: 0, inferred: 1, historical: 2 }
        const targets = [...new Set(report.findings.filter(f => f.path && f.path !== seed).sort((a, b) => rank[a.basis] - rank[b.basis]).map(f => f.path))]
        row[arm] = { targets, ms: performance.now() - started }
        row.partial ||= report.outcome === "partial"
      }
      rows.push(row)
    }
    return rows
  } finally { rmSync(base, { recursive: true, force: true }) }
}
