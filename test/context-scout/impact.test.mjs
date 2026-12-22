import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { setup, row, project } from "./impact.mjs"
import { changedLines } from "../../src/context_scout/diff.mjs"

test("base mode covers committed, staged and unstaged changes and reports untracked files", t => {
  const f = setup(t)
  f.git("switch", "-qc", "topic")
  f.edit("src/limit.mjs", "count > 3", "count > 4")
  f.git("commit", "-qam", "committed")
  f.edit("src/worker.mjs", "job.count)", "job.count) // staged\n")
  f.git("add", ".")
  f.edit("src/main.mjs", "count: 1", "count: 2")
  f.write("scratch.mjs", "secret")
  const report = f.impact(["--base", "main"])
  assert.deepEqual(report.changed.map(c => c.path), ["src/limit.mjs", "src/main.mjs", "src/worker.mjs"])
  assert.deepEqual(report.changed[0].symbols.map(s => s.name), ["checkLimit"])
  assert.equal(report.excluded.untracked, 1)
  assert.doesNotMatch(JSON.stringify(report), /scratch/)
  assert.equal(report.comparison.to, "worktree")
  // Main moving ahead must not appear as a change on this branch.
  f.git("stash", "-q")
  f.git("switch", "-q", "main")
  f.write("docs/guide.md", "moved ahead")
  f.git("commit", "-qam", "ahead")
  f.git("switch", "-q", "topic")
  assert.deepEqual(f.impact(["--base", "main"]).changed.map(c => c.path), ["src/limit.mjs"])
})

test("staged mode reads index blobs for the change and its callers", t => {
  const f = setup(t)
  f.edit("src/limit.mjs", "count > 3", "count > 4")
  f.git("add", ".")
  f.edit("src/limit.mjs", "return 1", "return 2")
  f.write("src/worker.mjs", "// caller removed in the working tree only\n")
  const report = f.impact(["--staged"])
  assert.deepEqual(report.changed[0].symbols.map(s => s.name), ["checkLimit"])
  assert.equal(row(report, "src/worker.mjs").line, 4)
  assert.equal(row(report, "src/worker.mjs").revision, "index")
  assert.equal(f.impact(["--base", "HEAD"]).findings.some(x => x.path === "src/worker.mjs"), false)
  f.git("reset", "-q", "--hard")
  assert.equal(f.impact(["--staged"]).outcome, "empty")
})

test("an unborn branch compares staged files to the empty tree", t => {
  const f = setup(t)
  f.git("switch", "-q", "--orphan", "fresh")
  f.write("src/a.mjs", "export function firstThing() {}\n")
  f.git("add", ".")
  const report = f.impact(["--staged"])
  assert.equal(report.comparison.unborn, true)
  assert.deepEqual(report.changed.map(c => [c.path, c.status]), [["src/a.mjs", "added"]])
  assert.ok(report.gaps.includes("No prior history"))
  assert.equal(f.impact(["--base", "HEAD"], 1).outcome, "unavailable")
})

test("deletions and renames keep the old path and flag surviving callers", t => {
  const f = setup(t)
  f.git("mv", "src/limit.mjs", "src/budget.mjs")
  const moved = f.impact(["--base", "HEAD"])
  assert.deepEqual(moved.changed.map(c => [c.oldPath, c.path, c.status]), [["src/limit.mjs", "src/budget.mjs", "renamed"]])
  assert.equal(row(moved, "src/worker.mjs").explanations[0].relation, "imports module")
  f.git("reset", "-q", "--hard")
  rmSync(join(f.repo, "src/limit.mjs"))
  const gone = f.impact(["--base", "HEAD"])
  assert.equal(gone.changed[0].status, "deleted")
  const caller = row(gone, "src/worker.mjs")
  assert.equal(caller.basis, "direct")
  assert.equal(caller.explanations[0].removed, true)
  assert.equal(caller.explanations[0].symbol, "checkLimit")
})

test("removing one function flags its caller and spares the rest of the module", t => {
  const f = setup(t)
  f.edit("src/limit.mjs", "export function checkLimit(count) {\n  if (count > 3) return false\n  return true\n}\n", "")
  const report = f.impact(["--base", "HEAD"])
  assert.equal(row(report, "src/worker.mjs").explanations[0].removed, true)
  assert.equal(row(report, "test/negative.test.mjs").basis, "direct")
  assert.equal(row(report, "test/other.test.mjs"), undefined)
})

test("missing and ambiguous bases give a gap and no verdict", t => {
  const f = setup(t)
  const missing = f.impact(["--base", "origin/nowhere"], 1)
  assert.equal(missing.outcome, "unavailable")
  assert.deepEqual(missing.gaps, ["Comparison base unavailable locally"])
  assert.deepEqual(missing.findings, [])
  // Criss-cross merges leave two best common ancestors.
  f.git("switch", "-qc", "left")
  f.git("commit", "-q", "--allow-empty", "-m", "left")
  f.git("branch", "left-1")
  f.git("switch", "-qc", "right", "main")
  f.git("commit", "-q", "--allow-empty", "-m", "right")
  f.git("branch", "right-1")
  f.git("merge", "-q", "--no-edit", "left-1")
  f.git("switch", "-q", "left")
  f.git("merge", "-q", "--no-edit", "right-1")
  assert.deepEqual(f.impact(["--base", "right"], 1).gaps, ["Ambiguous merge base"])
  f.git("switch", "-q", "--orphan", "island")
  f.git("commit", "-q", "--allow-empty", "-m", "island")
  assert.deepEqual(f.impact(["--base", "main"], 1).gaps, ["No merge base with the current branch"])
})

test("listing changes never starts a configured filter, diff driver or hook", t => {
  const f = setup(t)
  const trap = join(f.base, "trap")
  f.write(".gitattributes", "*.mjs filter=evil.name diff=evil\n")
  f.git("add", ".")
  f.git("commit", "-qm", "attributes")
  for (const key of ["filter.evil.name.clean", "filter.evil.name.process", "filter.evil.name.smudge", "diff.evil.command", "diff.evil.textconv", "diff.external", "core.fsmonitor"]) {
    f.git("config", key, "touch " + trap + "; cat")
  }
  f.git("config", "filter.evil.name.required", "true")
  f.edit("src/limit.mjs", "count > 3", "count > 4")
  assert.deepEqual(f.impact(["--base", "HEAD"]).changed.map(c => c.path), ["src/limit.mjs"])
  f.impact(["--file", "src/limit.mjs"])
  assert.equal(existsSync(trap), false)
})

test("restricted, binary, generated and link changes are counted without their names", t => {
  const f = setup(t)
  f.write("secrets.env", "TOKEN=1")
  f.write("src/blob.dat", Buffer.from([0, 1, 2]))
  f.write("package-lock.json", "{}")
  f.git("add", "-f", ".")
  const report = f.impact(["--staged"])
  assert.equal(report.outcome, "no-analyzable-changes")
  assert.deepEqual(report.excluded, { generated: 1, "restricted or out of scope": 1, binary: 1 })
  assert.doesNotMatch(JSON.stringify(report), /secrets|blob\.dat|package-lock/)
})

test("changed line detection handles insertion, movement, repeats and line endings", () => {
  assert.deepEqual(changedLines("a\nb\nc", "a\nx\nb\nc"), { removed: [], added: [2] })
  assert.deepEqual(changedLines("a\nb\nc", "a\nc"), { removed: [2], added: [] })
  assert.deepEqual(changedLines("a\r\nb\r\n", "a\nb\n"), { removed: [], added: [] })
  assert.deepEqual(changedLines("", "a\nb"), { removed: [], added: [1, 2] })
  const same = "}\n}\n}\n"
  assert.deepEqual(changedLines(same + "k", same + "j"), { removed: [4], added: [4] })
  const moved = changedLines("a\nb\nc\nd", "c\nd\na\nb")
  assert.equal(moved.removed.length, moved.added.length)
  assert.ok(moved.added.length > 0)
})

// Delay one Git subcommand after a number of ordinary calls.
function slowGit(f, pattern, after = 0) {
  const real = execFileSync("sh", ["-c", "command -v git"], { env: f.env, encoding: "utf8" }).trim()
  const bin = join(f.base, "slow")
  mkdirSync(bin)
  writeFileSync(join(bin, "git"), `#!/bin/sh\ncase "$*" in *"${pattern}"*)\n  n=$(cat "${bin}/n" 2>/dev/null || echo 0)\n  echo $((n + 1)) > "${bin}/n"\n  [ "$n" -ge ${after} ] && sleep 20 ;;\nesac\nexec "${real}" "$@"\n`, { mode: 0o755 })
  f.env.PATH = bin + ":" + f.env.PATH
}

test("a deadline during a staged read returns a partial report instead of failing", t => {
  const f = setup(t)
  f.edit("src/limit.mjs", "count > 3", "count > 4")
  f.git("add", ".")
  f.write("src/worker.mjs", "// working edit\n")
  slowGit(f, "--batch-check", 1)
  const report = f.impact(["--staged", "--timeout-ms", "4000"])
  assert.equal(report.outcome, "partial")
  assert.ok(report.incomplete.includes("deadline"))
})

test("slow history cannot discard links that were already verified", t => {
  const f = setup(t)
  f.edit("src/limit.mjs", "count > 3", "count > 4")
  slowGit(f, " log ")
  const report = f.impact(["--base", "HEAD", "--timeout-ms", "6000"])
  assert.equal(report.outcome, "partial")
  assert.ok(report.incomplete.includes("deadline"))
  assert.equal(row(report, "src/worker.mjs").basis, "direct")
})

test("large media files do not make a text analysis partial", t => {
  const f = setup(t, { ...project, "docs/hero.png": "x".repeat(2 * 1024 * 1024 + 1) })
  f.edit("src/limit.mjs", "count > 3", "count > 4")
  assert.equal(f.impact(["--base", "HEAD"]).outcome, "analyzed")
})
