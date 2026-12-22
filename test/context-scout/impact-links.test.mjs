import "../helpers/session-env.mjs"
import test from "node:test"
import assert from "node:assert/strict"
import { setup, row, project } from "./impact.mjs"
import { impact } from "../../src/context_scout/impact.mjs"

test("an edit reaches its caller, second-hop caller, negative test, requirement and incident", t => {
  const f = setup(t)
  f.edit("src/limit.mjs", "count > 3", "count > 4")
  const report = f.impact(["--base", "HEAD"])
  assert.equal(report.outcome, "analyzed")
  assert.equal(report.verified, false)
  const caller = row(report, "src/worker.mjs")
  assert.deepEqual([caller.group, caller.basis, caller.line, caller.hops], ["dependencies", "direct", 4, 1])
  const second = row(report, "src/main.mjs")
  assert.deepEqual([second.basis, second.hops], ["inferred", 2])
  assert.deepEqual(second.explanations[0].chain.map(c => c.at), ["src/worker.mjs:4", "src/main.mjs:4"])
  const check = row(report, "test/negative.test.mjs")
  assert.deepEqual([check.group, check.basis, check.line], ["verification", "direct", 3])
  const spec = row(report, "specs/041-limits.md")
  assert.deepEqual([spec.group, spec.basis, spec.line], ["obligations", "direct", 5])
  assert.equal(spec.explanations[0].changed, "src/limit.mjs:1")
  assert.deepEqual([row(report, "docs/incidents/2020-overrun.md").group, row(report, "docs/incidents/2020-overrun.md").basis], ["history", "historical"])
  assert.equal(row(report, "docs/guide.md").group, "obligations")
})

test("a same-named function elsewhere is neither direct nor inferred", t => {
  const f = setup(t, { ...project, "src/third.mjs": "export const y = checkLimit(2)\n" })
  f.edit("src/limit.mjs", "count > 3", "count > 4")
  const report = f.impact(["--base", "HEAD"])
  assert.equal(row(report, "src/other.mjs"), undefined)
  assert.equal(row(report, "test/other.test.mjs"), undefined)
  assert.deepEqual(report.unresolved.edges, [{ path: "src/third.mjs", line: 1, symbol: "checkLimit", reason: "multiple definitions" }])
})

test("cycles terminate and traversal stops after two hops", t => {
  const f = setup(t, {
    "a.mjs": "import { beta } from \"./b.mjs\"\nexport function alpha() {\n  return beta()\n}\n",
    "b.mjs": "import { alpha } from \"./a.mjs\"\nexport function beta() {\n  return alpha()\n}\n",
    "c.mjs": "import { alpha } from \"./a.mjs\"\nexport function gamma() {\n  return alpha()\n}\n",
    "d.mjs": "import { gamma } from \"./c.mjs\"\nexport function delta() {\n  return gamma()\n}\n",
  })
  f.write("b.mjs", "import { alpha } from \"./a.mjs\"\nexport function beta() {\n  return alpha() + 1\n}\n")
  const report = f.impact(["--base", "HEAD"])
  assert.deepEqual(report.findings.map(x => [x.path, x.hops]), [["a.mjs", 1], ["c.mjs", 2]])
})

test("aliases, re-exports, defaults and Python packages stay bound to their module", t => {
  const f = setup(t, {
    "src/index.mjs": "export { load as fetchAll } from \"./load.mjs\"\n",
    "src/load.mjs": "export function load() {\n  return 1\n}\nexport default function main() {\n  return 2\n}\n",
    "src/use.mjs": "import {\n  fetchAll,\n} from \"./index.mjs\"\nexport function use() {\n  return fetchAll()\n}\n",
    "src/named.mjs": "import run from \"./load.mjs\"\nexport const r = run()\n",
    "app/pkg/retry.py": "class Retry:\n    def attempt(self):\n        return 1\n\n\ndef backoff():\n    return 2\n",
    "app/pkg/job.py": "from pkg.retry import backoff as wait\n\ndef work():\n    return wait()\n",
    "app/pkg/rel.py": "from .retry import Retry\n\ndef again():\n    return Retry().attempt()\n",
  })
  f.write("src/load.mjs", "export function load() {\n  return 3\n}\nexport default function main() {\n  return 2\n}\n")
  let report = f.impact(["--base", "HEAD"])
  assert.equal(row(report, "src/index.mjs").basis, "direct")
  assert.deepEqual([row(report, "src/use.mjs").hops, row(report, "src/use.mjs").line], [2, 5])
  assert.equal(row(report, "src/named.mjs"), undefined)
  f.git("checkout", "-q", ".")
  report = f.impact(["--file", "src/load.mjs"])
  assert.equal(row(report, "src/named.mjs").line, 2)
  f.write("app/pkg/retry.py", "class Retry:\n    def attempt(self):\n        return 5\n\n\ndef backoff():\n    return 6\n")
  report = f.impact(["--base", "HEAD"])
  assert.deepEqual(report.changed[0].symbols.map(s => s.name), ["Retry", "attempt", "backoff"])
  assert.equal(row(report, "app/pkg/job.py").line, 4)
  assert.equal(row(report, "app/pkg/rel.py").line, 4)
})

test("comments, strings and restricted files never become callers", t => {
  const f = setup(t, { ...project,
    "src/comment.mjs": "import { unrelated } from \"./limit.mjs\"\n// checkLimit is elsewhere\nconst s = \"checkLimit\"\nunrelated()\n",
    "credentials.mjs": "import { checkLimit } from \"./src/limit.mjs\"\ncheckLimit(1)\n" })
  f.edit("src/limit.mjs", "count > 3", "count > 4")
  const report = f.impact(["--base", "HEAD"])
  assert.equal(row(report, "src/comment.mjs"), undefined)
  assert.doesNotMatch(JSON.stringify(report), /credentials/)
  assert.deepEqual(f.impact(["--base", "HEAD", "--scope", "src"]).findings.filter(x => x.path && !x.path.startsWith("src/")), [])
})

test("a file without observed links stays distinct from an empty comparison", t => {
  const f = setup(t, { "src/alone.mjs": "export function solitary() {\n  return 1\n}\n" })
  f.write("src/alone.mjs", "export function solitary() {\n  return 2\n}\n")
  assert.equal(f.impact(["--base", "HEAD"]).outcome, "no-observed-links")
})

test("graph leads need the current revision and line, and stay inferred", async t => {
  const f = setup(t, { ...project, "src/dynamic.mjs": "export const table = { checkLimit: 1 }\n" })
  f.edit("src/limit.mjs", "count > 3", "count > 4")
  const revision = f.git("rev-parse", "HEAD").toString().trim()
  const lead = { path: "src/dynamic.mjs", line: 1, symbol: "checkLimit", revision }
  const fresh = await impact({ repo: f.repo, base: "HEAD", leads: [lead] })
  assert.equal(row(fresh, "src/dynamic.mjs").basis, "inferred")
  assert.deepEqual(fresh.gaps, [])
  for (const bad of [{ ...lead, revision: "0".repeat(40) }, { ...lead, line: 9 }, { ...lead, path: "../x" }, null]) {
    const stale = await impact({ repo: f.repo, base: "HEAD", leads: [bad] })
    assert.equal(row(stale, "src/dynamic.mjs"), undefined)
    assert.deepEqual(stale.gaps, ["Stale or unusable graph lead ignored"])
  }
})

test("an edit during analysis withholds findings that depended on it", async t => {
  const f = setup(t)
  f.edit("src/limit.mjs", "count > 3", "count > 4")
  const diff = await impact({ repo: f.repo, base: "HEAD", beforeRevalidate: () => f.edit("src/limit.mjs", "count > 3", "count > 5") })
  assert.equal(diff.outcome, "partial")
  assert.deepEqual(diff.findings, [])
  assert.ok(diff.gaps.includes("Comparison changed during analysis"))
  const target = await impact({ repo: f.repo, file: "src/limit.mjs", beforeRevalidate: () => f.write("src/worker.mjs", "gone\n") })
  assert.equal(row(target, "src/worker.mjs"), undefined)
  assert.ok(target.gaps.includes("Target changed during analysis"))
})

test("cancellation and an exhausted deadline never report a clean result", async t => {
  const f = setup(t)
  f.edit("src/limit.mjs", "count > 3", "count > 4")
  const stopped = await impact({ repo: f.repo, base: "HEAD", signal: AbortSignal.abort() })
  assert.equal(stopped.outcome, "unavailable")
  assert.deepEqual(stopped.findings, [])
  const controller = new AbortController()
  const late = await impact({ repo: f.repo, base: "HEAD", signal: controller.signal, beforeRevalidate: () => controller.abort() })
  assert.equal(late.outcome, "partial")
  assert.deepEqual(late.findings, [])
})
