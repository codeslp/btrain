import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { fixture } from "./repo.mjs"

export const cli = fileURLToPath(new URL("../../src/context_scout/cli.mjs", import.meta.url))

export const project = {
  "src/limit.mjs": "// Spec 041 FR-3: reject an exhausted budget.\nexport function checkLimit(count) {\n  if (count > 3) return false\n  return true\n}\n\nexport function unrelated() {\n  return 1\n}\n",
  "src/worker.mjs": "import { checkLimit } from \"./limit.mjs\"\n\nexport function runWorker(job) {\n  return checkLimit(job.count)\n}\n",
  "src/main.mjs": "import { runWorker } from \"./worker.mjs\"\n\nexport function start() {\n  return runWorker({ count: 1 })\n}\n",
  "src/other.mjs": "function checkLimit() {}\nexport const x = checkLimit()\n",
  "test/negative.test.mjs": "import { checkLimit } from \"../src/limit.mjs\"\ntest(\"rejects\", () => {\n  assert.equal(checkLimit(9), false)\n})\n",
  "test/other.test.mjs": "import { unrelated } from \"../src/limit.mjs\"\nunrelated()\n",
  "specs/041-limits.md": "# 041\n\n### FR-01 — Something\n\n### FR-03 — Reject an exhausted budget\n",
  "docs/guide.md": "See `src/limit.mjs` for the budget.\n",
  "docs/incidents/2020-overrun.md": "The overrun came from src/limit.mjs.\n",
}

export function setup(t, files = project) {
  const f = fixture(t, files)
  f.git("branch", "-M", "main")
  f.impact = (args, status = 0) => {
    const res = spawnSync(process.execPath, [cli, "impact", ...args, "--json"], { cwd: f.repo, env: f.env, encoding: "utf8" })
    assert.equal(res.status, status, res.stderr || res.stdout)
    return JSON.parse(res.stdout || res.stderr)
  }
  f.edit = (file, from, to) => {
    const body = files[file]
    assert.ok(body.includes(from))
    f.write(file, body.replace(from, to))
  }
  return f
}
export const row = (report, path) => report.findings.find(f => f.path === path)
