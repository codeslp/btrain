import { describe, it } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { listFiles, parseFrontmatter } from "./helpers/skill-files.mjs"

// Review skills that btrain bundles for reviewers. `btrain init` and
// `btrain sync-skills` copy every directory under both surfaces, so a skill
// that exists on only one surface, or differs between them, reaches Claude
// and Codex reviewers as two different instructions.
const REVIEW_SKILLS = ["red-team", "mutation-round"]
const SURFACES = [".claude/skills", ".agents/skills"]

describe("bundled review skills", () => {
  for (const name of REVIEW_SKILLS) {
    it(`${name} ships on both skill surfaces`, async () => {
      for (const surface of SURFACES) {
        await assert.doesNotReject(
          fs.access(path.resolve(surface, name, "SKILL.md")),
          `${surface}/${name}/SKILL.md must exist`,
        )
      }
    })

    it(`${name} is byte-identical on both surfaces`, async () => {
      const [claudeDir, agentsDir] = SURFACES.map((surface) => path.resolve(surface, name))
      const claudeFiles = await listFiles(claudeDir)
      assert.deepEqual(await listFiles(agentsDir), claudeFiles, `${name} must ship the same files on both surfaces`)
      for (const file of claudeFiles) {
        const [claude, agents] = await Promise.all([
          fs.readFile(path.join(claudeDir, file)),
          fs.readFile(path.join(agentsDir, file)),
        ])
        assert.ok(claude.equals(agents), `${name}/${file} differs between ${SURFACES.join(" and ")}`)
      }
    })

    it(`${name} frontmatter has its name and a description`, async () => {
      const text = await fs.readFile(path.resolve(SURFACES[0], name, "SKILL.md"), "utf8")
      const fields = parseFrontmatter(text)

      assert.ok(fields, "SKILL.md must open with a --- frontmatter block")
      assert.equal(fields.name?.value, name, "name must match the skill directory")
      assert.ok(fields.description?.value, "description must not be empty")
      if (!/^["']/.test(fields.description.raw)) {
        // A plain YAML scalar cannot hold ": " or " #"; the harness would drop the skill.
        assert.doesNotMatch(fields.description.value, /: | #/, "quote the description or reword it")
      }
    })
  }

  it("red-team files a break with the reason code and tag btrain accepts", async () => {
    const text = await fs.readFile(path.resolve(SURFACES[0], "red-team", "SKILL.md"), "utf8")

    assert.match(text, /--reason-code regression-risk/)
    assert.match(text, /--reason-tag red-team/)
  })

  it("mutation-round has authors label each pinning test with its mutant", async () => {
    const text = await fs.readFile(path.resolve(SURFACES[0], "mutation-round", "SKILL.md"), "utf8")

    assert.match(text, /\/\/ M\d+\. /)
  })

  // Review P2-3: a mutant re-applied, a file restored or a repro written in the
  // author's tree destroys or buries their uncommitted work. Both skills must
  // send that work to a throwaway worktree, and their commands must run as written.
  describe("keeps mutants and repros out of the author's tree", () => {
    const read = (name) => fs.readFile(path.resolve(SURFACES[0], name, "SKILL.md"), "utf8")

    it("mutation-round revert-checks in a throwaway worktree at the pin commit", async () => {
      assert.match(await read("mutation-round"), /git worktree add --detach "\$\{TMPDIR:-\/tmp\}\/[^"]+" <pin-sha>/)
    })

    it("mutation-round scopes every checkout-restore to the throwaway worktree", async () => {
      const lines = (await read("mutation-round")).split("\n").filter((line) => line.includes("git checkout --"))
      assert.ok(lines.length > 0)
      for (const line of lines) {
        assert.match(line, /throwaway worktree/, line)
        assert.match(line, /author's tree/, line)
      }
    })

    // Review finding 4 (fowler-culinary-site PR #16): a git-less snapshot has
    // no .git, so `git` inside it walks up to the author's tree.
    it("mutation-round restores a snapshot by copy and never runs git there", async () => {
      const text = await read("mutation-round")
      assert.match(text, /In a snapshot, never run any `git` command/)
      assert.match(text, /\*\*Snapshot path\.\*\* Extract a fresh snapshot at the pin commit/, "step 7 needs a git-free revert check")
      assert.match(text, /rm -rf "\$\{TMPDIR:-\/tmp\}\/mut-<lane>"/, "a snapshot needs a non-git removal")
      assert.match(text, /GIT_CEILING_DIRECTORIES/, "a suite run in a snapshot must not reach the author's repo")
      assert.match(text, /BRAIN_TRAIN_HOME/, "a suite run in a snapshot must not write the author's btrain registry")
      assert.match(text, /including the dependency install, guard the shell[^\n]*unset GIT_DIR GIT_WORK_TREE[^\n]*Then install its dependencies/, "guard the shell before the install, which can run git")
      assert.match(text, /rm -rf "\$\{TMPDIR:-\/tmp\}\/revert-<lane>"/)
      assert.match(text, /cp <file>\.orig <file>/)
      assert.match(text, /The revert check in step 7 needs a full run without fail-fast/)
    })

    it("red-team attacks from a throwaway worktree and hands over a file or a patch", async () => {
      const text = await read("red-team")
      assert.match(text, /git worktree add --detach "\$\{TMPDIR:-\/tmp\}\/[^"]+" <lane-head-sha>/)
      assert.match(text, /Never write untracked files into the author's tree/)
    })

    // Scratch `btrain init` runs without an isolated home put 33 throwaway
    // repositories in the user's real registry by 2026-10-14.
    for (const name of REVIEW_SKILLS) {
      it(`${name} isolates the btrain home before any scratch btrain init`, async () => {
        assert.match(await read(name), /export BRAIN_TRAIN_HOME="\$\{TMPDIR:-\/tmp\}\/[^"]+-home"/)
      })
    }

    for (const name of REVIEW_SKILLS) {
      it(`${name} commands run as written`, async () => {
        const text = await read(name)
        assert.doesNotMatch(text, /\$TMPDIR/, "use ${TMPDIR:-/tmp}; TMPDIR is unset on many Linux hosts")
        for (const [, dir] of text.matchAll(/tar -x -C "([^"]+)"/g)) {
          assert.ok(text.includes(`mkdir -p "${dir}"`), `tar -x -C "${dir}" needs mkdir -p "${dir}" first`)
        }
      })
    }
  })
})

// Review finding 6 (fowler-culinary-site PR #16): pre-handoff and
// speckit-formal named different formal-advisory commands. Both must give the
// same writer sequence and leave the disposition citation to the reviewer.
describe("pre-handoff checks the lane the way needs-review does", () => {
  for (const surface of SURFACES) {
    it(`${surface}/pre-handoff accepts a changes-requested lane and checks the committed diff`, async () => {
      const text = await fs.readFile(path.resolve(surface, "pre-handoff", "SKILL.md"), "utf8")
      assert.match(text, /`in-progress` or `changes-requested`/, "the owner hands a changes-requested lane to needs-review")
      assert.match(text, /git diff <Base>\.\.\.HEAD -- <locked files>/, "a committed lane has a clean tree")
    })
  }
})

describe("pre-handoff and speckit-formal share one formal-advisory sequence", () => {
  const steps = [
    "`btrain formal doctor`",
    "`btrain formal assess --lane <id> --base <Base> --head \"$final\"`",
    "A lane-locked session (`BTRAIN_LANE_LOCKED=1`, as the loop dispatches) cannot run `assess`",
    "Run steps 2 and 3 from an unscoped session as the lane owner, or record the missing decisions as a `--gap`",
    "btrain accepts `decide` only from the owner of an `in-progress` lane, and no designated transition leads from `changes-requested` back to `in-progress`",
    "`btrain formal decide --lane <id> --contract <finding-id> --action <model|covered|defer|ordinary> --head \"$final\"`",
    "`btrain formal show --lane <id>`",
    "Reviewer only: read `btrain formal show --lane <id>` before the verdict. A scoped review session gets only the status, digest, head and summary",
    "ask the writer or operator for the source, bounds, control witness and implementation observations",
    "The writer never cites a disposition.",
  ]

  for (const [surface, name] of SURFACES.flatMap((s) => ["pre-handoff", "speckit-formal"].map((n) => [s, n]))) {
    it(`${surface}/${name} gives every step in order`, async () => {
      const text = (await fs.readFile(path.resolve(surface, name, "SKILL.md"), "utf8")).replace(/\n\s+/g, " ")
      let last = -1
      for (const step of steps) {
        const at = text.indexOf(step, last + 1)
        assert.ok(at > last, `${name} must contain ${step} after the previous step`)
        last = at
      }
    })
  }
})

// The README advertises Node.js 18+, but CI installs the newest 18.x, so an API
// that arrived in a later 18.x release passes there and breaks an early one.
// These hold listFiles to what Node 18.0 gives readdir.
describe("listFiles", () => {
  const expected = ["SKILL.md", path.join("references", "a.md"), path.join("references", "deep", "b.md"), "z.txt"]

  async function withTree(run) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "btrain-review-skills-"))
    try {
      for (const file of ["z.txt", "SKILL.md", "references/a.md", "references/deep/b.md"]) {
        await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
        await fs.writeFile(path.join(root, file), file)
      }
      await fs.mkdir(path.join(root, "empty"))
      return await run(root)
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  }

  // readdir as Node 18.0-18.19 has it: no `recursive` option (Node 18.17) and
  // Dirents with a name and their type, no parentPath (Node 18.20). It promises
  // no order, so the entries come back reversed.
  async function withNode18Readdir(run) {
    const readdir = fs.readdir
    fs.readdir = async (dir, options) => {
      assert.ok(!options?.recursive, "readdir({ recursive }) needs Node 18.17")
      return (await readdir(dir, { withFileTypes: true })).reverse().map((entry) => ({
        name: entry.name,
        isFile: () => entry.isFile(),
        isDirectory: () => entry.isDirectory(),
      }))
    }
    try {
      return await run()
    } finally {
      fs.readdir = readdir
    }
  }

  it("lists every file under a directory, relative to it and sorted", async () => {
    await withTree(async (root) => assert.deepEqual(await listFiles(root), expected))
  })

  it("lists the same files with only what Node 18.0 gives readdir", async () => {
    await withTree(async (root) => assert.deepEqual(await withNode18Readdir(() => listFiles(root)), expected))
  })
})
