import "../helpers/session-env.mjs"
import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { impact } from "../../src/context_scout/impact.mjs"
import { setup, row, project } from "./impact.mjs"

const load = "export function load() {\n  return 1\n}\n"
const use = "import { load } from \"./a.mjs\"\nload()\n"
const many = (n, make) => Object.fromEntries(Array.from({ length: n }, (_, i) => make(i)))
const edit = f => f.write("a.mjs", load.replace("1", "2"))

// Build linear history in one Git process.
function history(f, commits) {
  const head = f.git("rev-parse", "HEAD").toString().trim()
  const stream = commits.map((files, n) => [`commit refs/heads/main`, `committer T <t@example.invalid> ${1700000000 + n} +0000`, "data 1", "c", ...(n ? [] : [`from ${head}`]),
    ...files.flatMap(path => [`M 100644 inline ${path}`, `data ${String(n).length}`, String(n)])].join("\n")).join("\n") + "\n"
  execFileSync("git", ["fast-import", "--quiet", "--force"], { cwd: f.repo, env: f.env, input: stream })
  f.git("reset", "-q", "--hard", "main")
}
const together = report => report.findings.filter(x => x.explanations[0].relation === "changed together").map(x => x.path)

test("file, symbol and traversal caps each report partial coverage", async t => {
  const f = setup(t, many(201, i => ["f" + i + ".txt", "1"]))
  for (let i = 0; i < 201; i++) f.write("f" + i + ".txt", "2")
  const files = await impact({ repo: f.repo, base: "HEAD" })
  assert.deepEqual([files.changed.length, files.excluded["change limit"], files.gaps.includes("Changed file limit reached")], [200, 1, true])
  const functions = n => Array.from({ length: 65 }, (_, i) => `export function f${i}() { return ${n} }\n`).join("")
  const s = setup(t, { "a.mjs": functions(1) })
  s.write("a.mjs", functions(2))
  const symbols = await impact({ repo: s.repo, base: "HEAD" })
  assert.deepEqual([symbols.changed[0].symbols.length, symbols.gaps], [64, ["Changed symbol limit reached"]])
  const w = setup(t, { "a.mjs": load, ...many(260, i => ["u" + i + ".mjs", `import { load } from "./a.mjs"\nexport function g${i}() {\n  return load()\n}\n`]) })
  edit(w)
  assert.deepEqual((await impact({ repo: w.repo, base: "HEAD" })).gaps, ["Traversal limit reached"])
})

test("staged analysis reads index content when the working copy is binary, missing or intent-to-add", async t => {
  const f = setup(t, { "a.mjs": load, "u.mjs": use, "v.mjs": use })
  f.write("n.mjs", load)
  f.git("add", "-N", "n.mjs")
  assert.equal((await impact({ repo: f.repo, staged: true })).outcome, "empty")
  edit(f)
  f.git("add", "a.mjs")
  f.write("u.mjs", "\0binary")
  rmSync(join(f.repo, "v.mjs"))
  const report = await impact({ repo: f.repo, staged: true })
  assert.deepEqual([row(report, "u.mjs")?.basis, row(report, "v.mjs")?.basis, report.outcome], ["direct", "direct", "analyzed"])
  f.write("a.mjs", load + "// " + "x".repeat(2 * 1024 * 1024))
  f.git("add", "a.mjs")
  const large = await impact({ repo: f.repo, staged: true })
  assert.deepEqual([large.excluded, large.gaps], [{ oversized: 1 }, ["Changed content unavailable"]])
})

test("links, conflicts and configured filters are disclosed", async t => {
  const f = setup(t, { "a.mjs": load, "u.mjs": use })
  rmSync(join(f.repo, "a.mjs"))
  symlinkSync("u.mjs", join(f.repo, "a.mjs"))
  const link = await impact({ repo: f.repo, base: "HEAD" })
  assert.deepEqual([link.excluded, link.gaps], [{ "link or submodule": 1 }, ["Code replaced by a link was not traced"]])
  const c = setup(t, { "a.mjs": load, "u.mjs": use })
  c.git("switch", "-qc", "topic")
  c.write("a.mjs", load.replace("1", "2"))
  c.git("commit", "-qam", "two")
  c.git("switch", "-q", "main")
  c.write("a.mjs", load.replace("1", "3"))
  c.git("commit", "-qam", "three")
  assert.throws(() => c.git("merge", "-q", "topic"))
  assert.ok((await impact({ repo: c.repo, base: "HEAD" })).gaps.includes("Unmerged entries skipped"))
  const x = setup(t, { "a.mjs": load, ".gitattributes": "*.mjs filter=pack\n" })
  x.git("config", "filter.pack.clean", "cat")
  edit(x)
  assert.deepEqual((await impact({ repo: x.repo, base: "HEAD" })).gaps, ["Configured content filter not applied"])
})

test("shallow history is named and never treated as complete", async t => {
  const f = setup(t)
  f.git("switch", "-qc", "topic")
  f.git("commit", "-q", "--allow-empty", "-m", "topic")
  f.git("switch", "-q", "main")
  f.git("commit", "-q", "--allow-empty", "-m", "ahead")
  const copy = join(f.base, "shallow")
  f.git("clone", "-q", "--depth", "1", "--no-single-branch", "file://" + f.repo, copy)
  const file = await impact({ repo: copy, file: "src/limit.mjs", coChange: true })
  assert.deepEqual([file.outcome, file.gaps], ["partial", ["Shallow history"]])
  const base = await impact({ repo: copy, base: "origin/topic" })
  assert.deepEqual([base.outcome, base.gaps], ["unavailable", ["No merge base in shallow history"]])
})

test("a finding is withheld when any step of its chain was edited", async t => {
  const f = setup(t)
  const report = await impact({ repo: f.repo, file: "src/limit.mjs", beforeRevalidate: () => f.write("src/worker.mjs", "export function runWorker() {}\n") })
  assert.equal(row(report, "src/main.mjs"), undefined)
  assert.equal(row(report, "test/negative.test.mjs").basis, "direct")
  assert.ok(report.gaps.includes("Target changed during analysis"))
})

test("only a comment turns an unknown citation into a gap", async t => {
  const f = setup(t, { "a.mjs": load + "const s = \"Spec 999\"\n" })
  f.write("a.mjs", load.replace("1", "2") + "const s = \"Spec 999\"\n")
  assert.deepEqual((await impact({ repo: f.repo, base: "HEAD" })).gaps, [])
  f.write("a.mjs", "// Spec 999\n" + load)
  assert.deepEqual((await impact({ repo: f.repo, base: "HEAD" })).gaps, ["Cited specification unavailable"])
})

test("generated files are neither changes, callers nor co-change leads", async t => {
  const f = setup(t, { ...project, "src/app.min.js": "import { checkLimit } from \"./limit.mjs\"\ncheckLimit()\n" })
  f.edit("src/limit.mjs", "count > 3", "count > 4")
  assert.equal(row(await impact({ repo: f.repo, base: "HEAD" }), "src/app.min.js"), undefined)
})

test("co-change returns three live permitted leads from the latest 200 commits", async t => {
  const f = setup(t, { "s.mjs": "0", "old.mjs": "0" })
  history(f, [["s.mjs", "old.mjs"], ["s.mjs", "old.mjs"], ...Array(196).fill(["busy.txt"]),
    ["s.mjs", "d1.txt", "d2.txt", "d3.txt", "a.min.js", ".env", "secrets/token.txt"], ["s.mjs", "d1.txt", "d2.txt", "d3.txt", "a.min.js", ".env", "secrets/token.txt"],
    ["s.mjs", "w.txt", "x.txt", "y.txt", "z.txt"], ["s.mjs", "w.txt", "x.txt", "y.txt", "z.txt"]])
  f.git("rm", "-q", "d1.txt", "d2.txt", "d3.txt")
  f.git("commit", "-qm", "gone")
  const report = await impact({ repo: f.repo, file: "s.mjs", coChange: true })
  assert.deepEqual(together(report), ["w.txt", "x.txt", "y.txt"])
  assert.doesNotMatch(JSON.stringify(report), /\.env|secrets|min\.js/)
  f.git("rm", "-q", "w.txt", "x.txt", "y.txt", "z.txt")
  f.git("commit", "-qm", "gone too")
  // The two joint commits with old.mjs are now outside the window.
  assert.deepEqual(together(await impact({ repo: f.repo, file: "s.mjs", coChange: true })), [])
})

test("staged reads charge an edited file once", async t => {
  const big = "// " + "x".repeat(1900 * 1024) + "\n"
  const f = setup(t, { "a.mjs": load, "z.mjs": use, ...many(9, i => ["b" + i + ".mjs", big + "// " + i]) })
  edit(f)
  f.git("add", "a.mjs")
  // 17 MiB staged plus 17 MiB of discarded working copies.
  for (let i = 0; i < 9; i++) f.write("b" + i + ".mjs", big + "// edited " + i)
  const report = await impact({ repo: f.repo, staged: true })
  assert.deepEqual([report.gaps, row(report, "z.mjs")?.basis], [[], "direct"])
})
