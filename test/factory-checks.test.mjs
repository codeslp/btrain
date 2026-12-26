// Spec 030 FR-003, FR-004: the project's checks, exactly as written.
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { builderRules, checkForms, exactRules, namedNeeds, needsIn, reviewerArgs, reviewerArgsInBash, writeCheckProgram } from "../src/brain_train/factory/checks.mjs"
import { programsOf, stagesOf } from "../src/brain_train/factory/shell.mjs"

const CHECKS = [["uv", "run", "--frozen", "ruff", "check", "."], ["node", "--test", "--test-skip-pattern=a slow one", "test/!(x|*.live).test.js"], ["uv", "run", "--frozen", "pytest", "-q"], ["npx", "tsc"]]

const checksIn = (command, checks) => needsIn(command, namedNeeds("reviewer", { checks }))

describe("the project's checks", () => {
  it("are exact rules, and a pattern or a space never becomes a wildcard", () => {
    assert.deepEqual(checkForms(CHECKS), ["uv run --frozen ruff check .", "factory-check 2", "uv run --frozen pytest -q", "npx tsc"])
    assert.deepEqual(exactRules(CHECKS).slice(0, 2), ["Bash(uv run --frozen ruff check .)", "Bash(factory-check 2)"])
    assert.ok(!exactRules([["a", "b*"], ["a", "x,Bash(rm)"], ["a", "x)"], ["a", "$(b)"]]).some((rule) => /[*,$]|\)\)/.test(rule)))
    assert.deepEqual(builderRules(CHECKS).slice(0, 2), ["Bash(uv run --frozen ruff check .:*)", "Bash(factory-check 2)"])
  })

  it("run by number with their own words only, from the project's folder", async (t) => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "factory-checks-")))
    t.after(() => fs.rm(dir, { recursive: true, force: true }))
    const tree = path.join(dir, "it's a tree")
    await fs.mkdir(tree)
    const words = ["node", "-p", "JSON.stringify([process.cwd(), process.env.CI, process.argv.slice(1)])", "a b", "*.js", "$(id)", "it's"]
    await writeCheckProgram(dir, tree, [["true"], words])
    const run = (...args) => spawnSync(path.join(dir, "factory-check"), args, { cwd: dir, encoding: "utf8" })
    assert.deepEqual(JSON.parse(run("2").stdout), [tree, "true", ["a b", "*.js", "$(id)", "it's"]])
    for (const args of [[], ["1"], ["3"], ["2", "--fix"], ["2; id"]]) assert.equal(run(...args).status, 2, args.join(" "))
    await writeCheckProgram(path.join(dir, "none"), tree, [["npm", "test"]])
    await assert.rejects(fs.access(path.join(dir, "none")))
  })

  it("are recognized in whatever way an agent starts them", () => {
    for (const command of ["uv run --frozen pytest -q 2>&1 | tail -20", ".venv/bin/pytest -q", "cd /x && ./.venv/bin/python -m pytest tests/a.py", "PYTHONPATH=src python3.12 -m pytest", "uv run --directory /x --frozen pytest", "timeout 240 pytest"]) {
      assert.deepEqual(checksIn(command, CHECKS), ["pytest"], command)
    }
    assert.deepEqual(checksIn("ruff check src; npx tsc", CHECKS), ["ruff check", "tsc"])
    assert.deepEqual(checksIn("node --import ./a.mjs --test b.test.js", CHECKS), ["node --test"])
    assert.deepEqual(checksIn("factory-check 2", CHECKS), ["node --test"])
    for (const command of ["ruff format .", "python3 -c 'print(1)'", "node -p 1", "cat pytest.ini", "rg pytest src", "echo tsc", ""]) assert.deepEqual(checksIn(command, CHECKS), [], command)
  })

  it("are not found in a pattern, a comment or a file's text", () => {
    for (const command of ['grep -rnE "ruff|pytest|mypy" pyproject.toml', "rg 'a; pytest' .", "cat > a.py <<'PY'\npytest\nPY", "true # ; pytest"]) assert.deepEqual(checksIn(command, CHECKS), [], command)
    assert.deepEqual(checksIn("cat <<X && ls\nnpx tsc\nX\npytest -q", CHECKS), ["pytest"])
    assert.deepEqual(stagesOf(`a 'b c' "d\\"e" 2>&1 | f&&g`), [["a", "b c", 'd"e', "2>&1"], ["f"], ["g"]])
  })

  it("are found inside a condition, a group, a shell or after a here-string", () => {
    for (const command of ["if true; then npx tsc; fi", "{ npx tsc; }", 'bash -lc "cd x && npx tsc"', "timeout -k 5 60 npx tsc", "cat <<<x\nnpx tsc", "echo $((1<<n))\nnpx tsc", "echo $(npx tsc)"]) assert.deepEqual(checksIn(command, CHECKS), ["tsc"], command)
  })

  it("are read in a short time from any text", () => {
    const start = Date.now()
    for (const part of ["uv run --x ", "--y ", "<<E ", "a;", "'", "$((", "bash -c '"]) checksIn(`uv run ${part.repeat(200_000)}`, CHECKS)
    assert.ok(Date.now() - start < 3000)
  })

  it("stay apart when they use one tool, a script or a subcommand", () => {
    const two = [["npx", "tsc"], ["node", "web/node_modules/typescript/bin/tsc", "-p", "web/tsconfig.json"]]
    assert.deepEqual(checksIn("npx tsc 2>&1 | tail", two), ["npx tsc"])
    assert.deepEqual(checksIn("node web/node_modules/typescript/bin/tsc -p web/tsconfig.json --noEmit", two), [two[1].join(" ")])
    const run = [["npm", "run", "lint"], ["bash", "y.sh"], ["python3", "scripts/check.py"]]
    assert.deepEqual(["npm run lint", "npm run build", "bash x.sh", "bash y.sh", "python scripts/check.py"].map((command) => checksIn(command, run)[0]), ["npm run lint", undefined, undefined, "y.sh", "check.py"])
  })

  it("take in a builder's narrower commands for the same tool", () => {
    const needs = namedNeeds("builder", { checks: [["node", "--test"]], commands: ["node --test a.mjs", "node --test b.mjs", "uv add x", "uv add y"] })
    assert.deepEqual(needs.map(({ need }) => need), ["node --test", "uv", "git add", "git commit"])
  })

  it("run through btrain only when btrain accepts them", () => {
    const checks = [["node", "--test"], ["uv", "run", "pytest"]]
    assert.deepEqual(checksIn("btrain review check --lane a -- node --test a.test.mjs", checks), ["node --test"])
    assert.deepEqual(checksIn("btrain review check --lane a -- uv run pytest", checks), [])
  })

  it("replace btrain's wider test rules, in the wrapper as in the role test", () => {
    const args = ["-p", "--allowedTools=Read,Bash(npm test),Bash(npm test *),Bash(git diff *),Bash(node --test *),Bash(rtk sed *),Bash(rtk rg *)", "say '$x' *"]
    const expected = ["--allowedTools=Bash(npm test)", "--disallowedTools=Bash(git *--output*),Bash(rtk git *--output*)", "-p", "--allowedTools=Read,Bash(npm test),Bash(git diff *)", "say '$x' *"]
    assert.deepEqual(reviewerArgs(args, [["npm", "test"]]), expected)
    const { stdout } = spawnSync("/bin/bash", ["-c", `${reviewerArgsInBash([["npm", "test"]])}\nprintf '%s\\0' "\${args[@]}"`, "x", ...args], { encoding: "utf8" })
    assert.deepEqual(stdout.split("\0").slice(0, -1), expected)
  })

  it("are only tried when a stand-in can take every program's place", () => {
    assert.deepEqual(programsOf("CI=1 npm test | tail -5"), ["npm", "tail"])
    assert.deepEqual(programsOf("node_modules/.bin/tsc"), [])
    for (const command of ["/opt/sync.sh --all", "../x", "~/x", "cd /p && make", "eval x", "echo $(id)", "npm test; /bin/x", "time /opt/x", "a; ! /x", "PATH=/real npm test", "{ x; }", "git -C /p add -A"]) assert.equal(programsOf(command), null, command)
  })
})
