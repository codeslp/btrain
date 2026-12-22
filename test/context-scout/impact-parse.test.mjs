import "../helpers/session-env.mjs"
import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { analyze } from "../../src/context_scout/outline.mjs"
import { impact } from "../../src/context_scout/impact.mjs"
import { setup, row } from "./impact.mjs"

const load = "export function load() {\n  return 1\n}\n"

// Edit the first file by replacing 1 with 2, then report its consumers.
async function trace(t, files, edits) {
  const f = setup(t, files)
  const [first] = Object.keys(files)
  for (const [path, body] of Object.entries(edits ?? { [first]: files[first].replaceAll("1", "2") })) f.write(path, body)
  return impact({ repo: f.repo, base: "HEAD" })
}
const cases = (title, table) => test(title, { concurrency: 4 }, async t => {
  await Promise.all(Object.entries(table).map(([name, run]) => t.test(name, run)))
})
const uses = (body, line, basis = "direct", first = load) => async t => {
  const found = row(await trace(t, { "src/a.mjs": first, "src/u.mjs": body }), "src/u.mjs")
  assert.deepEqual(found ? [found.line, found.basis] : null, line && [line, basis])
}

cases("a same-named local, member, string or comment is not a direct reference", {
  "side-effect import": uses("import \"./a.mjs\"\nfunction load() {}\nload()\n", 1, "inferred"),
  "default import beside a local": uses("import a from \"./a.mjs\"\nfunction load() {}\nload()\na.x()\n", null),
  "namespace beside another object": uses("import * as a from \"./a.mjs\"\nimport cfg from \"cfg\"\ncfg.load()\na.other()\n", null),
  "import in a line comment": uses("// was: require(\"./a.mjs\")\nfunction load() {}\nload()\n", null),
  "import in a block comment": uses("/*\nimport { load } from \"./a.mjs\"\n*/\nload()\n", null),
  "import in a template": uses("const s = `\nimport { load } from \"./a.mjs\"\nload()\n`\n", null),
  "block comment before the use": uses("import { load } from \"./a.mjs\"\n/*\n  load the thing\n*/\nload()\n", 5),
  "member before the use": uses("import { load } from \"./a.mjs\"\ncfg.load()\nload()\n", 3),
  "object key before the use": uses("import { load } from \"./a.mjs\"\nconst o = { load: 1 }\nconst p = { load }\n", 3),
  "shadowing parameter": uses("import { load } from \"./a.mjs\"\nfunction g(load) {\n  return load()\n}\ng(load)\n", 5),
  "shadowing arrows without semicolons": uses("import { load } from \"./a.mjs\"\nconst f = load => load()\nconst h = ({ x: load }) => load\nload(1)\n", 4),
  "shadowing declaration": uses("import { load } from \"./a.mjs\"\nfunction g() {\n  const { load } = x\n  return load()\n}\nconst h = () => load()\n", 6),
})

cases("ordinary import and export forms reach their use", {
  "comment inside braces": uses("import {\n  load, // the loader\n  b,\n} from \"./a.mjs\"\nload()\n", 5),
  "renamed export": uses("import { pull } from \"./a.mjs\"\npull()\n", 2, "direct", "function load() {\n  return 1\n}\nexport { load as pull }\n"),
  "default assigned below": uses("import go from \"./a.mjs\"\ngo()\n", 2, "direct", "function load() {\n  return 1\n}\nexport default load\n"),
  "private helper of a default": uses("import o from \"./a.mjs\"\no()\n", 2, "inferred", "function inner() {\n  return 1\n}\nexport default function outer() {\n  return inner()\n}\n"),
  "inline require": uses("const y = require(\"./a.mjs\").load()\n", 1),
  "promise import": uses("import(\"./a.mjs\").then(m => m.load())\n", 1, "inferred"),
  "interpolation and regex": uses("import { load } from \"./a.mjs\"\nconst r = /['\"`]/\nconst x = `a ${load()} b`\n", 3),
  "byte order mark": uses("\ufeffimport { load } from \"./a.mjs\"\nload()\n", 2),
  "dynamic object export": uses("const a = require(\"./a.mjs\")\na.load()\n", 2, "direct", "module.exports = {\n  load() {\n    return 1\n  },\n}\n"),
  "directory import": async t => {
    const report = await trace(t, { "src/index.js": load, "src/u.js": "import { load } from \".\"\nload()\n", "src/s/v.js": "import { load } from \"..\"\nload()\n" })
    assert.deepEqual(report.findings.map(f => f.path + ":" + f.line), ["src/s/v.js:2", "src/u.js:2"])
  },
  "json module": async t => assert.equal(row(await trace(t, { "src/cfg.json": "{\"a\":1}", "src/u.mjs": "import cfg from \"./cfg.json\"\n" }), "src/u.mjs").line, 1),
  "python forms": async t => {
    const report = await trace(t, { "p/a.py": "def load():\n    return 1\n", "p/__init__.py": "from .a import load\n", "u.py": "from p import load\nload()\n",
      "v.py": "import os, p.a\np.a.load()\n", "w.py": "from p.a import other, \\\n    load\ndef f(load):\n    \"\"\"load it\"\"\"\n    return load\nload()\n" })
    assert.deepEqual(report.findings.map(f => [f.path, f.line, f.hops]), [["p/__init__.py", 1, 1], ["v.py", 2, 1], ["w.py", 6, 1], ["u.py", 2, 2]])
  },
})

test("module identity includes the file extension and directory index", async t => {
  const py = await trace(t, { "src/a.py": "def load():\n    return 1\n", "src/a.mjs": load, "src/u.mjs": "import { load } from \"./a.mjs\"\nload()\n" })
  assert.equal(row(py, "src/u.mjs"), undefined)
  const index = await trace(t, { "src/a.js": load, "src/a/index.js": load, "src/u.js": "import { load } from \"./a/index.js\"\nload()\n" })
  assert.equal(row(index, "src/u.js"), undefined)
})

test("every changed declaration is traced, including one beside a familiar function", async t => {
  const z = "export function z() {\n  return 1\n}\n"
  for (const [body, imported] of [["export enum Kind {\n  A = 1,\n}\n", "{ Kind }"], ["export abstract class Kind {\n  a = 1\n}\n", "{ Kind }"],
    ["export function* Kind() {\n  yield 1\n}\n", "{ Kind }"], ["export default function () {\n  return 1\n}\n", "Kind"], ["exports.Kind = function () {\n  return 1\n}\n", "{ Kind }"],
    ["export const { Kind, b } = make({\n  a: 1,\n})\n", "{ Kind }"], ["export const Kind = `\n  text\n  1`\n", "{ Kind }"]]) {
    const files = { "src/a.ts": body + z, "src/u.ts": "import " + imported + " from \"./a\"\nuse(Kind)\n" }
    assert.equal(row(await trace(t, files), "src/u.ts")?.line, 2, body)
    const removed = row(await trace(t, files, { "src/a.ts": z.replace("1", "2") }), "src/u.ts")
    assert.equal(removed?.explanations[0].removed, true, body)
  }
  const bare = await trace(t, { "src/a.mjs": "register(1)\n" + z, "src/u.mjs": "import { z } from \"./a.mjs\"\n" }, { "src/a.mjs": "register(2)\n" + z })
  assert.equal(row(bare, "src/u.mjs").explanations[0].relation, "imports module")
  const both = await trace(t, { "src/a.mjs": "register(1)\n" + z, "src/u.mjs": "import \"./a.mjs\"\n", "src/v.mjs": "import { other } from \"./a.mjs\"\n" })
  assert.equal(row(both, "src/v.mjs").explanations[0].relation, "imports module")
  const comment = await trace(t, { "src/a.mjs": z, "src/u.mjs": "import { z } from \"./a.mjs\"\n" }, { "src/a.mjs": "// note\n" + z })
  assert.equal(comment.outcome, "no-observed-links")
})

test("an unresolved alias or ambiguous module leaves a gap instead of a clean result", async t => {
  const alias = await trace(t, { "src/a.ts": load, "src/u.ts": "import { load } from \"@/a\"\nload()\n", "src/v.ts": "import { load } from \"@org/a\"\nload()\n" })
  assert.equal(alias.outcome, "partial")
  assert.deepEqual(alias.unresolved.edges.map(e => e.path), ["src/u.ts"])
  const py = "def load():\n    return 1\n"
  const several = await trace(t, { "x/lib/a.py": py, "y/lib/a.py": py, "u.py": "from lib.a import load\nload()\n" })
  assert.equal(row(several, "u.py"), undefined)
  assert.deepEqual(several.gaps, ["Import path not resolved"])
})

test("an importer that cannot be parsed reliably leaves a gap", async t => {
  const report = await trace(t, { "src/a.mjs": load, "src/u.mjs": "import { load } from \"./a.mjs\"\nfunction g() {\n" })
  assert.deepEqual([report.outcome, report.gaps], ["partial", ["Source structure unclear"]])
})

test("hostile source stays within the deadline", () => {
  const n = 100000
  for (const text of ["import a\n", "const {\n", "import \"./a.mjs\"\n", "load=>", "(load,", "[{load,", "`${", "'\\'", "/[", "(load)=>{", "class X {a(\"):", "const load = 1;"]) {
    const started = performance.now()
    const own = analyze(text.repeat(n), "a.mjs")
    own.references("load").forEach(own.around)
    assert.ok(performance.now() - started < 3000, JSON.stringify(text))
  }
})

test("declarations and imports agree with a full parser on this repository", () => {
  const root = fileURLToPath(new URL("../../", import.meta.url))
  const { parse } = createRequire(import.meta.url)("acorn")
  let checked = 0
  for (const file of execFileSync("git", ["ls-files", "-z", "src", "test", "scripts"], { cwd: root, encoding: "utf8" }).split("\0").filter(f => /\.[cm]?js$/.test(f))) {
    let text, tree
    try { text = readFileSync(root + file, "utf8"); tree = parse(text, { ecmaVersion: "latest", sourceType: "module", locations: true, allowHashBang: true }) } catch { continue }
    const own = analyze(text, file)
    assert.ok(own.balanced, file)
    const names = new Set(own.rows.filter(r => !r.owner).map(r => r.name + ":" + r.line + "-" + r.end))
    const links = new Set(own.links.map(l => l.line + ":" + l.target))
    for (const node of tree.body) {
      const inner = node.declaration ?? node
      const ids = inner.declarations?.map(d => d.id) ?? [inner.id]
      if (/^(?:Function|Class|Variable)Declaration$/.test(inner.type)) {
        for (const id of ids) if (id?.type === "Identifier") { checked++; assert.ok(names.has(id.name + ":" + node.loc.start.line + "-" + node.loc.end.line), file + " " + id.name) }
      }
      if (node.source) assert.ok(links.has(node.loc.start.line + ":" + node.source.value), file + " " + node.source.value)
    }
  }
  assert.ok(checked > 1000)
})
