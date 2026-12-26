// Spec 029 part B: factory clones (T014-T017).
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import { claimHandoff, readProjectConfig } from "../src/brain_train/core.mjs"
import { clonePaths, openWorktree, prepareClone, saveUncommitted } from "../src/brain_train/factory/clone.mjs"
import { factoryRun, git } from "./helpers/factory-run.mjs"

const snapshot = (project) => [git(project, "status", "--porcelain=v2", "--branch"), git(project, "for-each-ref"), git(project, "worktree", "list"),
  git(project, "config", "--local", "--list")].join("\n")

describe("factory clones", () => {
  it("keeps the owner's checkout unchanged and its own lanes", async (t) => {
    const { project, runDir, base } = await factoryRun(t)
    await fs.writeFile(path.join(project, "src", "a.txt"), "owner is editing\n")
    await fs.mkdir(path.join(project, ".btrain"))
    await fs.writeFile(path.join(project, ".btrain", "keep"), "x")
    const before = snapshot(project)
    const tree = await openWorktree(runDir, "app", "one", base)
    assert.equal(await fs.readFile(path.join(tree, "src", "a.txt"), "utf8"), "one\n")
    assert.equal(git(tree, "branch", "--show-current"), "factory/r1/one")

    await claimHandoff(tree, { lane: "a", task: "Slice", owner: "claude", reviewer: "claude-reviewer", files: ["src/"], actor: "claude" })
    const { main } = clonePaths(runDir, "app")
    assert.ok((await fs.readFile(path.join(main, ".btrain", "locks.json"), "utf8")).includes("src/"))
    assert.deepEqual(await fs.readdir(path.join(project, ".btrain")), ["keep"])
    assert.equal(snapshot(project), before)
    assert.equal(git(tree, "status", "--porcelain"), "")
  })

  it("shares no stored objects and cannot push to the owner's project", async (t) => {
    const { project, runDir, base } = await factoryRun(t)
    const { main } = clonePaths(runDir, "app")
    await assert.rejects(fs.stat(path.join(main, ".git", "objects", "info", "alternates")), { code: "ENOENT" })
    const tree = await openWorktree(runDir, "app", "one", base)
    assert.throws(() => git(tree, "push", "origin", "HEAD:refs/heads/x"))
    assert.equal(git(project, "branch", "--list", "x"), "")
    assert.equal(git(tree, "config", "user.name"), "Project Author")
  })

  it("writes a factory configuration with PR flow off", async (t) => {
    const { runDir } = await factoryRun(t)
    const config = await readProjectConfig(clonePaths(runDir, "app").main)
    assert.equal(config.factory.run, "r1")
    assert.equal(config.pr_flow.enabled, false)
    assert.deepEqual(config.agents.active, ["claude", "claude-reviewer"])
    assert.equal(config.agents.runners["claude-reviewer"], "claude -p")
  })

  it("keeps the owner's runner settings and names an agent it cannot start", async (t) => {
    const { project, runDir, charter, root } = await factoryRun(t)
    await fs.mkdir(path.join(project, ".btrain"), { recursive: true })
    await fs.writeFile(path.join(project, ".btrain", "project.toml"),
      '[agents.runners]\n"claude" = "claude -p --model claude-opus-5-6"\n"grok" = "codex -m x"\n[agents.labs]\n"grok" = "xai"\n')
    const next = path.join(path.dirname(runDir), "r2")
    await prepareClone(next, "app", { ...charter.repos.app, reviewers: ["grok"] })
    const config = await readProjectConfig(clonePaths(next, "app").main)
    assert.equal(config.agents.runners.claude, "claude -p --model claude-opus-5-6")
    assert.equal(config.agents.labs.grok, "xai")
    await assert.rejects(prepareClone(path.join(root, "r3"), "app", { ...charter.repos.app, reviewers: ["mystery"] }), /mystery/)
    await assert.rejects(prepareClone(path.join(root, "r3"), "app", { ...charter.repos.app, base: "missing" }), /missing/)
    await assert.rejects(fs.stat(clonePaths(path.join(root, "r3"), "app").main), { code: "ENOENT" })
  })

  it("can be prepared and opened again without losing work", async (t) => {
    const { runDir, charter, base } = await factoryRun(t)
    const tree = await openWorktree(runDir, "app", "one", base)
    await fs.writeFile(path.join(tree, "src", "new.txt"), "draft")
    await prepareClone(runDir, "app", charter.repos.app)
    assert.equal(await openWorktree(runDir, "app", "one", base), tree)
    assert.equal(await fs.readFile(path.join(tree, "src", "new.txt"), "utf8"), "draft")
    git(tree, "add", "-A")
    git(tree, "commit", "-qm", "work")
    const head = git(tree, "rev-parse", "HEAD")
    await fs.rm(tree, { recursive: true })
    assert.equal(git(await openWorktree(runDir, "app", "one", base), "rev-parse", "HEAD"), head)
  })
})

describe("unusual projects", () => {
  it("does not write through a link to the owner's files", async (t) => {
    for (const place of [".btrain", ".claude"]) {
      const { project, runDir, charter, root } = await factoryRun(t)
      const real = path.join(root, "owner-settings")
      await fs.mkdir(real)
      await fs.writeFile(path.join(real, "project.toml"), "owner = true\n")
      await fs.symlink(real, path.join(project, place))
      git(project, "add", "-A")
      git(project, "commit", "-qm", "link")
      await assert.rejects(prepareClone(path.join(path.dirname(runDir), "r2"), "app", charter.repos.app), /link/)
      assert.equal(await fs.readFile(path.join(real, "project.toml"), "utf8"), "owner = true\n")
    }
  })

  it("ignores personal git settings that change names or patches", async (t) => {
    const { runDir, charter, root, base } = await factoryRun(t)
    const settings = path.join(root, "gitconfig")
    await fs.writeFile(settings, "[clone]\n\tdefaultRemoteName = other\n[diff]\n\tnoprefix = true\n")
    const before = process.env.GIT_CONFIG_GLOBAL
    process.env.GIT_CONFIG_GLOBAL = settings
    t.after(() => { if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = before })
    const next = path.join(path.dirname(runDir), "r2")
    await prepareClone(next, "app", charter.repos.app)
    const tree = await openWorktree(next, "app", "one", base)
    await fs.writeFile(path.join(tree, "src", "a.txt"), "changed\n")
    const file = path.join(root, "p.patch")
    await saveUncommitted(tree, file)
    assert.match(await fs.readFile(file, "utf8"), /^diff --git a\/src/m)
  })

  it("replaces a working copy whose creation was cut off, and keeps the old folder", async (t) => {
    const { runDir, base } = await factoryRun(t)
    const tree = path.join(clonePaths(runDir, "app").features, "one")
    git(clonePaths(runDir, "app").main, "worktree", "add", "-q", "-b", "factory/r1/one", tree, base)
    await fs.rm(path.join(tree, "src"), { recursive: true })
    // Git holds this lock while it creates a copy. A killed git leaves it.
    await fs.writeFile(path.join(git(tree, "rev-parse", "--absolute-git-dir"), "locked"), "initializing")
    await fs.writeFile(path.join(tree, "note.txt"), "keep me")
    await openWorktree(runDir, "app", "one", base)
    assert.equal(await fs.readFile(path.join(tree, "src", "a.txt"), "utf8"), "one\n")
    const [aside] = await fs.readdir(path.join(runDir, "set-aside"))
    assert.equal(await fs.readFile(path.join(runDir, "set-aside", aside, "note.txt"), "utf8"), "keep me")
  })
})

describe("saved work", () => {
  it("saves every uncommitted change without touching the working copy", async (t) => {
    const { runDir, root, base } = await factoryRun(t)
    const tree = await openWorktree(runDir, "app", "one", base)
    const file = path.join(root, "work.patch")
    assert.equal(await saveUncommitted(tree, file), false)
    await fs.writeFile(path.join(tree, "src", "a.txt"), "changed\n")
    await fs.writeFile(path.join(tree, "src", "staged.txt"), "staged\n")
    git(tree, "add", "src/staged.txt")
    await fs.writeFile(path.join(tree, "src", "né w.bin"), Buffer.from([0, 1, 2, 255]))
    await fs.rm(path.join(tree, "check.mjs"))
    const before = git(tree, "status", "--porcelain")
    assert.equal(await saveUncommitted(tree, file), true)
    assert.equal(git(tree, "status", "--porcelain"), before)
    await assert.rejects(saveUncommitted(tree, file), /exists/i)

    const other = await openWorktree(runDir, "app", "two", base)
    git(other, "apply", "--binary", file)
    assert.equal(await fs.readFile(path.join(other, "src", "a.txt"), "utf8"), "changed\n")
    assert.equal(await fs.readFile(path.join(other, "src", "staged.txt"), "utf8"), "staged\n")
    assert.deepEqual([...await fs.readFile(path.join(other, "src", "né w.bin"))], [0, 1, 2, 255])
    await assert.rejects(fs.stat(path.join(other, "check.mjs")), { code: "ENOENT" })
  })
})
