import { describe, it, before, after } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { withoutLaneScope } from "./helpers/runner-scope.mjs"

const exec = promisify(execFile)
const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url))
const CLI_PATH = path.join(REPO_ROOT, "src/brain_train/cli.mjs")

// `btrain init` and `btrain sync-skills` copy missing bundled files into a
// repo. Below the skill surface (.claude/skills, .agents/skills) and below
// each dev tool's repo or tools root, they write only through real
// directories: a symlink (dangling or not), or a file where the bundle has a
// directory, is the repo's own arrangement. The copy skips that path and
// reports it; it never follows the link and never throws.

async function run(args, cwd) {
  try {
    const result = await exec("node", [CLI_PATH, ...args], {
      cwd,
      env: { ...withoutLaneScope(), BRAIN_TRAIN_HOME: path.join(cwd, ".btrain-test-home") },
      maxBuffer: 5 * 1024 * 1024,
    })
    return { code: 0, stdout: result.stdout, stderr: result.stderr }
  } catch (error) {
    return { code: typeof error.code === "number" ? error.code : 1, stdout: error.stdout || "", stderr: error.stderr || "" }
  }
}

async function exists(target) {
  try {
    await fs.lstat(target)
    return true
  } catch (error) {
    if (error.code === "ENOENT") return false
    throw error
  }
}

describe("bundled copy never writes through a link", () => {
  let tmp
  let repo
  let outside
  const skills = () => path.join(repo, ".claude", "skills")

  before(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "btrain-skill-links-"))
    repo = path.join(tmp, "sample-repo")
    outside = path.join(tmp, "outside")
    await fs.mkdir(path.join(outside, "linked-dir"), { recursive: true })
    await fs.mkdir(path.join(outside, "linked-scripts"), { recursive: true })
    await fs.writeFile(path.join(outside, "linked-file.md"), "mine\n")
    await fs.mkdir(repo)
    await exec("git", ["init", "-q", repo], { env: withoutLaneScope() })

    // A directory symlink whose target exists.
    await fs.mkdir(path.join(skills(), "feedback-triage"), { recursive: true })
    await fs.symlink(path.join(outside, "linked-dir"), path.join(skills(), "feedback-triage", "references"))
    // A dangling directory symlink.
    await fs.mkdir(path.join(skills(), "test-writer"), { recursive: true })
    await fs.symlink(path.join(outside, "dangling-dir"), path.join(skills(), "test-writer", "references"))
    // A regular file where the bundle has a directory.
    await fs.mkdir(path.join(skills(), "clean-room-rebuild"), { recursive: true })
    await fs.writeFile(path.join(skills(), "clean-room-rebuild", "references"), "a file, not a directory\n")
    // A dangling symlink where the bundle has a file.
    await fs.mkdir(path.join(skills(), "ste-writing"), { recursive: true })
    await fs.symlink(path.join(outside, "dangling-file.md"), path.join(skills(), "ste-writing", "SKILL.md"))
    // A linked skill directory.
    await fs.symlink(path.join(outside, "linked-skill"), path.join(skills(), "bug-fix"))
    // A file symlink whose target exists, for --force.
    await fs.mkdir(path.join(skills(), "bug-rca"), { recursive: true })
    await fs.symlink(path.join(outside, "linked-file.md"), path.join(skills(), "bug-rca", "SKILL.md"))
    // A directory where the bundle has a file.
    await fs.mkdir(path.join(skills(), "code-simplifier", "SKILL.md"), { recursive: true })
    // Dev tool parents: scripts/ links to an existing directory, and
    // .claude/scripts is a regular file.
    await fs.symlink(path.join(outside, "linked-scripts"), path.join(repo, "scripts"))
    await fs.writeFile(path.join(repo, ".claude", "scripts"), "a file, not a directory\n")
  })

  after(async () => {
    await fs.rm(tmp, { recursive: true, force: true })
  })

  it("init skips and reports each blocked path, writes nothing outside, and still copies the rest", async () => {
    const result = await run(["init", repo, "--tracked"], repo)
    assert.equal(result.code, 0, result.stderr)

    assert.deepEqual(await fs.readdir(path.join(outside, "linked-dir")), [], "nothing written through the directory symlink")
    assert.equal(await exists(path.join(outside, "dangling-dir")), false, "the dangling directory link is not followed")
    assert.equal(await exists(path.join(outside, "dangling-file.md")), false, "the dangling file link is not followed")
    assert.equal(await exists(path.join(outside, "linked-skill")), false, "the linked skill is not followed")
    assert.equal(
      await fs.readFile(path.join(skills(), "clean-room-rebuild", "references"), "utf8"),
      "a file, not a directory\n",
    )
    assert.deepEqual(await fs.readdir(path.join(outside, "linked-scripts")), [], "no dev tool written through scripts/")
    assert.equal(await fs.readFile(path.join(repo, ".claude", "scripts"), "utf8"), "a file, not a directory\n")
    assert.deepEqual(await fs.readdir(path.join(skills(), "code-simplifier", "SKILL.md")), [])
    // Each link is left in place, not replaced by a copy.
    for (const link of [
      path.join(skills(), "feedback-triage", "references"),
      path.join(skills(), "test-writer", "references"),
      path.join(skills(), "ste-writing", "SKILL.md"),
      path.join(skills(), "bug-fix"),
      path.join(repo, "scripts"),
    ]) {
      assert.ok((await fs.lstat(link)).isSymbolicLink(), `${link} is still a link`)
    }

    // The rest of each partly blocked skill still arrives.
    for (const skill of ["feedback-triage", "test-writer", "clean-room-rebuild"]) {
      assert.ok(await exists(path.join(skills(), skill, "SKILL.md")), `${skill}/SKILL.md copied`)
    }
    assert.ok(await exists(path.join(skills(), "pre-handoff", "SKILL.md")), "an untouched skill is copied")

    for (const blocked of [
      path.join(skills(), "feedback-triage", "references"),
      path.join(skills(), "test-writer", "references"),
      path.join(skills(), "clean-room-rebuild", "references"),
      path.join(skills(), "ste-writing", "SKILL.md"),
      path.join(skills(), "bug-fix"),
      path.join(skills(), "code-simplifier", "SKILL.md"),
      path.join(repo, "scripts"),
      path.join(repo, ".claude", "scripts"),
    ]) {
      assert.ok(result.stdout.includes(`skipped (symlink or wrong file type): ${blocked}\n`), `init reports ${blocked} as blocked:\n${result.stdout}`)
    }
  })

  it("sync-skills --force does not overwrite a file through a link", async () => {
    const result = await run(["sync-skills", "--repo", repo, "--force"], repo)
    assert.equal(result.code, 0, result.stderr)
    assert.equal(await fs.readFile(path.join(outside, "linked-file.md"), "utf8"), "mine\n")
    assert.deepEqual(await fs.readdir(path.join(outside, "linked-dir")), [])
    assert.equal(await exists(path.join(outside, "dangling-dir")), false)
    assert.equal(await exists(path.join(outside, "dangling-file.md")), false)
    assert.ok((await fs.lstat(path.join(skills(), "bug-rca", "SKILL.md"))).isSymbolicLink())
    assert.deepEqual(await fs.readdir(path.join(skills(), "code-simplifier", "SKILL.md")), [])
    assert.equal(await fs.readFile(path.join(repo, ".claude", "scripts"), "utf8"), "a file, not a directory\n")
    for (const blocked of [
      path.join(skills(), "bug-rca", "SKILL.md"),
      path.join(skills(), "code-simplifier", "SKILL.md"),
      path.join(repo, ".claude", "scripts"),
    ]) {
      assert.ok(result.stdout.includes(`skipped (symlink or wrong file type): ${blocked}\n`), `sync-skills reports ${blocked} as blocked:\n${result.stdout}`)
    }
  })
  it("init --refresh-skills does not write through a link to an older bundled file", async (t) => {
    // The refresh replaces a stock copy, so link feedback-triage/SKILL.md to
    // a version btrain shipped before: it must still be left alone.
    const relative = ".claude/skills/feedback-triage/SKILL.md"
    const current = await fs.readFile(path.join(REPO_ROOT, relative), "utf8")
    const commits = (await exec("git", ["log", "--format=%H", "--full-history", "--", relative], { cwd: REPO_ROOT })).stdout.split("\n").filter(Boolean)
    let older = null
    for (const commit of commits) {
      const text = (await exec("git", ["show", `${commit}:${relative}`], { cwd: REPO_ROOT })).stdout
      if (text !== current) { older = text; break }
    }
    if (!older) return t.skip("no older version of feedback-triage/SKILL.md in this checkout's history")
    const outsideOlder = path.join(outside, "older-skill.md")
    await fs.writeFile(outsideOlder, older)
    await fs.rm(path.join(repo, relative))
    await fs.symlink(outsideOlder, path.join(repo, relative))

    const result = await run(["init", repo, "--tracked", "--refresh-skills"], repo)
    assert.equal(result.code, 0, result.stderr)
    assert.equal(await fs.readFile(outsideOlder, "utf8"), older, "the link target is not rewritten")
    assert.ok((await fs.lstat(path.join(repo, relative))).isSymbolicLink(), "the link stays a link")
    assert.equal(await fs.readFile(path.join(outside, "linked-file.md"), "utf8"), "mine\n")
    assert.deepEqual(await fs.readdir(path.join(outside, "linked-dir")), [])
    assert.equal(await exists(path.join(outside, "dangling-dir")), false)
    assert.equal(await exists(path.join(outside, "dangling-file.md")), false)
    assert.match(result.stdout, /customized: \.claude\/skills\/feedback-triage\/SKILL\.md/)
    assert.match(result.stdout, /customized: \.claude\/skills\/bug-rca\/SKILL\.md/)
  })
})
