// Spec 029 part A: the owner's charter (T001-T007, T013).
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { parseCharterSyntax } from "../src/brain_train/factory/charter-syntax.mjs"
import {
  charterPermission, confirmCharter, describeCharter, pathContains, pathsOverlap, readCharter, readConfirmedCharter,
} from "../src/brain_train/factory/charter.mjs"

const now = Date.parse("2026-01-10T12:00:00Z")
const day = 86_400_000

const feature = (id, file, extra = "") => `
[[features]]
id = "${id}"
repo = "example"
goal = "Do one thing"
files = ["${file}"]
exclude = []
acceptance = ["It works"]
slices = ["First", "Second"]
${extra}`

const charter = ({ top = "", repo = "", features = feature("one", "src/one/") } = {}) => `
version = 1
expires = "2026-01-16T12:00:00Z" # six days
confirmed_by = "Owner"
${top}
[repos.example]
path = "/work/example"
base = "main"
builder = "claude"
reviewers = ["codex-reviewer", "claude-reviewer"]
setup = [["npm", "ci"]]
checks = [["npm", "test"]]
commands = ["npm run lint"]
${repo}
${features}`

const read = (parts) => readCharter(charter(parts), { startedAt: now })
const problems = (text) => {
  try {
    readCharter(text, { startedAt: now })
  } catch (error) {
    assert.equal(error.name, "CharterError", error.stack)
    return error.problems.join("\n")
  }
  return ""
}

describe("charter syntax", () => {
  it("reads strings, numbers, booleans, nested arrays, tables and table arrays", () => {
    assert.deepEqual(parseCharterSyntax(`
a = "x, # \\"y\\" \\u00e9" # comment
b = 'C:\\raw'
n = -12
yes = true
list = [
  ["npm", "run, all"], # inner
  [],
]
[one.two]
c = 1
[[item]]
id = "first"
[[item]]
id = "second"
[item.sub]
deep = false
`), {
      a: 'x, # "y" é', b: "C:\\raw", n: -12, yes: true, list: [["npm", "run, all"], []],
      one: { two: { c: 1 } }, item: [{ id: "first" }, { id: "second", sub: { deep: false } }],
    })
    assert.deepEqual(parseCharterSyntax("a = 1\r\nb = 2\r\n"), { a: 1, b: 2 })
  })

  it("refuses anything ambiguous and names the line", () => {
    for (const [text, line] of [
      ["a = 1\na = 2", 2], ["[t]\n[t]", 2], ["a = 1\n[a]", 2], ["[[a]]\n[a]", 2], ["[a]\n[[a]]", 2],
      ["a = 1 b = 2", 1], ["a = 1.5", 1], ["a = 01", 1], ["a = 2026-01-01", 1], ["a = {b = 1}", 1],
      ["a.b = 1", 1], ['a = """x"""', 1], ['a = "x', 1], ['a = "\\q"', 1], ["a = [1", 1], ["a = [,]", 1],
      ["a = [1 2]", 1], ["a =", 1], ["= 1", 1], ["\n\nnonsense", 3], ["__proto__ = 1", 1], ["[constructor]", 1],
      ["[t] x", 1], ["a = 99999999999999999999", 1],
    ]) {
      assert.throws(() => parseCharterSyntax(text), new RegExp(`line ${line}\\b`, "i"), text)
    }
    assert.equal({}.polluted, undefined)
  })
})

describe("charter rules", () => {
  it("fills safe defaults", () => {
    const value = read()
    assert.equal(value.allow.same_lab_review, false)
    assert.deepEqual(value.limits, { workers: 2, check_runs: 1, slices_per_feature: 3, fix_rounds: 2, found_fixes: 0 })
    assert.equal(value.repos.example.push, false)
    assert.equal(value.repos.example.draft_pr, false)
    assert.deepEqual(value.features[0].depends_on, [])
  })

  it("names every missing part at once", () => {
    for (const key of ["goal", "files", "exclude", "acceptance", "slices", "repo"]) {
      const text = charter().replace(new RegExp(`(\\[\\[features\\]\\][\\s\\S]*?)\\n${key} = .*`), "$1")
      assert.match(problems(text), new RegExp(`feature one.*${key}`, "i"), key)
    }
    const both = problems(charter().replace('goal = "Do one thing"\n', "").replace('base = "main"\n', ""))
    assert.match(both, /goal/)
    assert.match(both, /base/)
    assert.match(problems(charter({ features: "" })), /at least one feature/i)
    for (const key of ["acceptance", "slices", "files"]) {
      assert.match(problems(charter().replace(new RegExp(`\\n${key} = .*`), `\n${key} = []`)), new RegExp(key), key)
    }
  })

  it("limits the end date to ten days after the start", () => {
    const at = (iso) => problems(charter().replace("2026-01-16T12:00:00Z", iso))
    assert.equal(at(new Date(now + 10 * day).toISOString()), "")
    assert.match(at(new Date(now + 10 * day + 1000).toISOString()), /10 days/)
    assert.match(at(new Date(now).toISOString()), /after the start/)
    for (const bad of ["2026-01-16", "soon", "2026-02-31T00:00:00Z", "2026-01-16T12:00:00"]) assert.match(at(bad), /expires/, bad)
  })

  it("refuses unknown keys, wrong types and limits out of range", () => {
    assert.match(problems(charter({ top: 'colour = "red"' })), /colour/)
    assert.match(problems(charter({ repo: 'pushh = true' })), /pushh/)
    assert.match(problems(charter({ repo: 'push = "yes"' })), /push/)
    assert.match(problems(charter({ top: "[limits]\nworkers = 50" })), /workers/)
    assert.match(problems(charter({ top: "[limits]\nfix_rounds = 0" })), /fix_rounds/)
    assert.match(problems(charter().replace("version = 1", "version = 2")), /version/)
  })

  it("never grants a forbidden permission", () => {
    for (const key of ["merge", "deploy", "force_push", "push_base", "paid", "no_verify", "message", "release_claims"]) {
      assert.match(problems(charter({ top: `[allow]\n${key} = true` })), new RegExp(`${key}.*cannot be granted`), key)
    }
  })

  it("refuses commands that push, deploy, spend, message, delete or hide another command", () => {
    const refused = [
      "git push origin x", "git commit --no-verify", "git -C /x push", "gh pr merge 1", "npm run deploy", "npm run deploy:prod", "npm publish",
      "npx vercel", "railway up", "curl https://x.test", "/usr/bin/curl x", "sudo ls", "rm -rf build", "env X=1 npm test", "bash -c x",
      "sh -lc x", "node -e 1", "python3 -c 1", "python3 -u -c 1", "btrain factory stop", "btrain override grant", "npm test && ls", "npm test; ls",
      "npm test | cat", "echo $(id)", "echo `id`", "npm run *", "npm test > out", "",
    ]
    for (const command of refused) {
      assert.match(problems(charter().replace("npm run lint", command)), /repos\.example commands/, command)
    }
    for (const argv of ['["git", "push"]', '["bash", "-c", "x"]', "[]", '["npm", 1]', '["npm", "run", "deploy"]']) {
      assert.match(problems(charter().replace('["npm", "test"]', argv)), /repos\.example checks/, argv)
    }
    for (const command of ["npm run lint", "git diff --check", "uv run pytest -q", "pnpm --filter web test", "make check"]) {
      assert.equal(problems(charter().replace("npm run lint", command)), "", command)
    }
  })

  it("sees through option values, versions and spelling, but allows ordinary checks", () => {
    const argv = (words) => problems(charter().replace('["npm", "test"]', JSON.stringify(words)))
    for (const line of ["bash -o pipefail -c x", "node -r ./x.js -e code", "node --import ./x.js --eval=code", "python3 -W ignore -c 1", "deno eval 1", "npx -c ls", "npm exec -c ls", "tsx -e 1", "php -r x",
      "npx vercel@latest --prod", "yarn dlx railway@latest up", "npx -y wrangler@latest secret", "npm run deployProd", "bash scripts/deploy.sh",
      "find . -delete", "git diff --output=.env", "git grep -Oless x", "timeout 5 curl x", "uv run gh pr"]) {
      assert.match(argv(line.split(" ")), /repos\.example checks/, line)
    }
    for (const line of ["cargo test --release", "swift build -c release", "node --test test/release.test.mjs", "pytest tests/security",
      "npm run security", "bash -e scripts/test.sh", "python3 -m pytest -c conf.ini"]) {
      assert.equal(argv(line.split(" ")), "", line)
    }
  })

  it("refuses text that could change what the owner sees", () => {
    for (const escape of ["\\n", "\\u001b", "\\u202e"]) {
      assert.match(problems(charter().replace("Do one thing", `Do${escape}Never: x`)), /control character|invalid escape/i, escape)
    }
    assert.match(problems("a = " + "[".repeat(20000)), /too deep/i)
  })

  it("keeps features inside the project and away from protected files", () => {
    for (const bad of ["/etc", "../x", "src/../../x", "src/*.js", ".", "", "a\\\\b", "~/x", ".git/", ".GIT/config", ".env", ".env.local",
      "app/.env", ".btrain/project.toml", ".claude/settings.json", ".claude/", ".github/workflows/ci.yml", ".github", ".husky/pre-push", "packages/a/.claude/settings.json", "sub/.husky", ".npmrc", "app/.netrc", ".envrc"]) {
      assert.match(problems(charter({ features: feature("one", bad) })), /feature one files/i, bad)
    }
    for (const good of ["src/environment.ts", "src/app/[slug]/page.tsx"]) assert.equal(problems(charter({ features: feature("one", good) })), "", good)
  })

  it("refuses two features that touch the same files, whatever the spelling", () => {
    const pair = (a, b) => problems(charter({ features: feature("one", a) + feature("two", b) }))
    for (const [a, b] of [["src/a/", "src/a/b.js"], ["src/a", "src/a/"], ["src/A", "src/a"], ["./src/a", "src/a"], ["src//a", "src/a"],
      ["src/ß", "src/SS"], ["src/ﬁ", "src/fi"], ["src/ς", "src/σ"], ["src/e\u0301", "src/\u00e9"]]) {
      assert.match(pair(a, b), /one.*two|two.*one/, `${a} ${b}`)
    }
    assert.equal(pair("src/a", "src/ab"), "")
    assert.equal(pathsOverlap("src/a", "src/a/b"), true)
    assert.equal(pathsOverlap("src/a", "src/ab"), false)
    assert.equal(pathContains("src/e\u0301", "src/\u00e9/x"), true)
    assert.equal(pathContains("src/a/b", "src/a"), false)
  })

  it("refuses the same project under two names", () => {
    const second = "[repos.other]" + charter().split("[repos.example]")[1].split("[[features]]")[0]
    assert.match(problems(charter({ features: second + feature("one", "src/") })), /same project/i)
  })

  it("refuses a project inside another project", () => {
    const inner = "[repos.other]" + charter().split("[repos.example]")[1].split("[[features]]")[0].replace("/work/example", "/work/example/packages/a")
    assert.match(problems(charter({ features: inner + feature("one", "src/") })), /same project/i)
  })

  it("checks identities, branches and feature dependencies", () => {
    assert.match(problems(charter().replace('"claude-reviewer"]', '"claude"]')), /reviewer/)
    assert.match(problems(charter().replace('base = "main"', 'base = "--upload-pack=x"')), /base/)
    assert.match(problems(charter({ repo: "draft_pr = true" })), /draft_pr.*push/)
    assert.match(problems(charter({ features: feature("one", "a", 'depends_on = ["none"]') })), /depends_on.*none/)
    assert.match(problems(charter({
      features: feature("one", "a", 'depends_on = ["two"]') + feature("two", "b", 'depends_on = ["one"]'),
    })), /cycle/)
    assert.match(problems(charter({ features: feature("one", "a") + feature("one", "b") })), /duplicate.*one/i)
    assert.match(problems(charter({ features: feature("One Two", "a") })), /id/)
    assert.match(problems(charter().replace('repo = "example"', 'repo = "toString"')), /toString/)
  })
})

describe("charter permissions", () => {
  it("answers only from what the charter lists", () => {
    const value = read({ top: "[allow]\nsame_lab_review = true", repo: "push = true" })
    assert.equal(charterPermission(value, "same-lab-review", "example"), "allow.same_lab_review")
    assert.equal(charterPermission(value, "push-branch", "example"), "repos.example.push")
    assert.equal(charterPermission(value, "draft-pr", "example"), null)
    assert.equal(charterPermission(value, "push-branch", "other"), null)
    assert.equal(charterPermission(value, "same-lab-review", "other"), null)
    assert.equal(charterPermission(value, "merge", "example"), null)
  })

  it("describes the run in plain language", () => {
    const text = describeCharter(read())
    for (const part of ["Never: merge", "2026-01-16", "example", "one: Do one thing", "2 slices", "push: no", "npm test"]) assert.ok(text.includes(part), part)
  })
})

describe("the confirmed charter", () => {
  const temp = async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "factory-charter-"))
    t.after(() => fs.rm(dir, { recursive: true, force: true }))
    return path.join(dir, "run")
  }

  it("keeps an exact copy that later edits to the source do not change", async (t) => {
    const run = await temp(t)
    const { digest } = await confirmCharter(run, charter(), { startedAt: now })
    const saved = await readConfirmedCharter(run, { digest, startedAt: now, now: now + day })
    assert.equal(saved.expired, false)
    assert.equal(saved.charter.features[0].id, "one")
    assert.equal((await readConfirmedCharter(run, { digest, startedAt: now, now: now + 6 * day })).expired, true)
    await assert.rejects(confirmCharter(run, charter(), { startedAt: now }), /already/)
  })

  it("refuses a copy that was edited after confirmation", async (t) => {
    const run = await temp(t)
    const { digest } = await confirmCharter(run, charter(), { startedAt: now })
    const file = path.join(run, "charter.toml")
    await fs.chmod(file, 0o600)
    await fs.appendFile(file, "# edit\n")
    await assert.rejects(readConfirmedCharter(run, { digest, startedAt: now, now }), /changed/)
    await assert.rejects(readConfirmedCharter(run, { startedAt: now, now }), /digest/)
  })

  it("stores nothing when the charter is invalid", async (t) => {
    const run = await temp(t)
    await assert.rejects(confirmCharter(run, "version = 1", { startedAt: now }), { name: "CharterError" })
    await assert.rejects(fs.stat(run), { code: "ENOENT" })
  })
})
