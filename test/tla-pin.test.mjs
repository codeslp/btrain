// scripts/tla_pin.py --check, run as a child process on a small repository of
// its own: the tool resolves its paths from the folder above its own.
import "./helpers/session-env.mjs"
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = fileURLToPath(new URL("..", import.meta.url))
const python = (args, cwd) => spawnSync("python3", args, { cwd, encoding: "utf8" })
const hasPython = python(["--version"], ROOT).status === 0

// A repository with one spec, and one model pinned to its "Rules" section.
async function pinned(t, spec) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "btrain-tla-pin-")))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  await fs.mkdir(path.join(root, "scripts"))
  await fs.mkdir(path.join(root, "specs", "tla"), { recursive: true })
  await fs.copyFile(path.join(ROOT, "scripts", "tla_pin.py"), path.join(root, "scripts", "tla_pin.py"))
  const file = path.join(root, "specs", "spec.md")
  const model = path.join(root, "specs", "tla", "Model.tla")
  await fs.writeFile(model, "---- MODULE Model ----\n\\* Pinned to: specs/spec.md § Rules\n\\* Pinned-hash: UNPINNED\n====\n")
  await fs.writeFile(file, spec)
  const run = (...args) => python(["scripts/tla_pin.py", ...args], root)
  const repin = run("--repin", model)
  assert.equal(repin.status, 0, repin.stdout + repin.stderr)
  assert.equal(run("--check").status, 0)
  return {
    // The exit code of --check after `from` becomes `to` in the spec.
    async change(from, to) {
      assert.ok(spec.includes(from))
      await fs.writeFile(file, spec.replace(from, to))
      const { status, stdout } = run("--check")
      assert.equal(/^STALE /m.test(stdout), status === 1, stdout)
      return status
    },
  }
}

const spec = (...section) => ["# Spec", "", "## Rules", "", ...section, "", "## Next", "", "next text", ""].join("\n")

describe("pinned sections with code blocks", { skip: !hasPython && "python3 is not installed" }, () => {
  for (const [name, block] of [
    ["a backtick fence", ["```sh", "# install", "```"]],
    ["a tilde fence", ["~~~", "# install", "~~~"]],
    ["an indented fence", ["   ```sh", "# install", "  ```"]],
    ["a longer fence that holds a shorter one", ["````md", "```", "# install", "```", "# more", "````"]],
    ["a fence that holds the other kind", ["```", "~~~", "# install", "```"]],
    ["a fence closed by a longer one with spaces after it", ["```", "``` sh", "# install", "`````  "]],
  ]) {
    it(`sees a rule after ${name}`, async t => {
      const { change } = await pinned(t, spec(...block, "", "MUST never do y"))
      assert.equal(await change("MUST never do y", "may do y"), 1)
      assert.equal(await change("# install", "# remove"), 1, "the block is part of the section")
      assert.equal(await change("next text", "other text"), 0, "the next heading still ends the section")
    })
  }

  it("does not take inline code of three backticks for a fence", async t => {
    const { change } = await pinned(t, spec("```x``` is code", "", "MUST never do y"))
    assert.equal(await change("next text", "other text"), 0)
  })

  it("ends a fence that is never closed at the end of the file", async t => {
    const { change } = await pinned(t, spec("```", "# install"))
    assert.equal(await change("next text", "other text"), 1)
  })

  it("does not choose a heading inside a code block as the section", async t => {
    const { change } = await pinned(t, ["# Spec", "", "```md", "## Rules", "an example", "```", "", "## Rules", "", "MUST never do y", ""].join("\n"))
    assert.equal(await change("an example", "other"), 0)
    assert.equal(await change("MUST never do y", "may do y"), 1)
  })

  it("keeps every pin of this repository", () => {
    const { status, stdout, stderr } = python(["scripts/tla_pin.py", "--check"], ROOT)
    assert.equal(status, 0, stdout + stderr)
  })
})
