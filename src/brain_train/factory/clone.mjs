// Spec 029 FR-026, FR-028: the factory's own copy of each project.
//
// A clone has its own `.git`, so it also has its own btrain lanes and locks.
// Nothing here writes to the owner's checkout.

import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"
import { getRepoPaths, readProjectConfig } from "../core.mjs"

const exec = promisify(execFile)
// Inherited values that would point git at another repository.
const GIT_LOCATION = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE", "GIT_PREFIX"]

/** Run git for the factory itself. The project's hooks do not run. */
export async function git(cwd, args, { env = {}, trim = true } = {}) {
  const clean = { ...process.env, ...env }
  for (const name of GIT_LOCATION) if (!Object.hasOwn(env, name)) delete clean[name]
  const { stdout } = await exec("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, env: clean, maxBuffer: 64 * 1024 * 1024 })
  return trim ? stdout.trim() : stdout
}

const exists = (target) => fs.access(target).then(() => true, () => false)

export function clonePaths(runDir, repo) {
  const root = path.join(runDir, "clones", repo)
  return { root, main: path.join(root, "main"), features: path.join(root, "features"), checks: path.join(root, "checks") }
}

export const featureBranch = (runDir, feature) => `factory/${path.basename(runDir)}/${feature}`

const quote = (text) => {
  if (/[\0-\x1f]/.test(text)) throw new Error("A factory setting contains a control character.")
  return JSON.stringify(text)
}
const list = (values) => `[${values.map(quote).join(", ")}]`

/** btrain's settings inside the clone. The owner's own file is only read. */
function factoryConfig(run, repo, owner) {
  const agents = [repo.builder, ...repo.reviewers]
  const runners = agents.map((agent) => {
    const known = owner?.agents?.runners?.[agent] ?? (/^claude(?:-|$)/.test(agent) ? "claude -p" : "")
    if (!known) throw new Error(`No runner is configured for agent "${agent}".`)
    // Only these run read-only and record a verdict without a person. A Cursor
    // review is only a report. The plain name lets a review keep its evidence.
    if (agent !== repo.builder && !["claude", "codex"].includes(known.trim().split(/\s+/)[0])) {
      throw new Error(`Reviewer "${agent}" runs "${known}", which cannot record a verdict in a factory run. Use a claude or codex runner.`)
    }
    return `${quote(agent)} = ${quote(known)}`
  })
  const labs = agents.filter((agent) => owner?.agents?.labs?.[agent]).map((agent) => `${quote(agent)} = ${quote(owner.agents.labs[agent])}`)
  const lanes = ["a", "b", "c", "d", "e", "f"]
  return `# Written by btrain factory mode. The owner's settings are not changed.
[project]
name = ${quote(path.basename(repo.path))}

[factory]
run = ${quote(run)}

[agents]
active = ${list(agents)}
writer_default = ${quote(repo.builder)}
reviewer_default = ${quote(repo.reviewers[0])}

[agents.runners]
${runners.join("\n")}

[agents.labs]
${labs.join("\n")}

[review]
reviewer_order = ${list(repo.reviewers)}
unavailable = []
other_lab_window = "1m"

[review.fixes]
enabled = false

[lanes]
enabled = true
ids = ${list(lanes)}

${lanes.map((lane) => `[lanes.${lane}]\nhandoff_path = ".claude/collab/HANDOFF_${lane.toUpperCase()}.md"\n`).join("\n")}
[pr_flow]
enabled = false
`
}

/** Name the reviewers that btrain may not choose now. No review may be running in the clone. */
export async function setUnavailable(runDir, repo, names) {
  const file = path.join(clonePaths(runDir, repo).main, ".btrain", "project.toml")
  const text = await fs.readFile(file, "utf8")
  const line = /^unavailable = \[.*\]$/m
  if (!line.test(text)) throw new Error(`${file} was not written by the factory.`)
  const draft = `${file}.${randomUUID()}`
  await fs.writeFile(draft, text.replace(line, () => `unavailable = ${list(names)}`))
  await fs.rename(draft, file)
}

async function readOwnerConfig(source) {
  return await exists(getRepoPaths(source).projectTomlPath) ? readProjectConfig(source) : null
}

/**
 * Copy a project for one run. It appears under its final name only when it is
 * complete, so a copy that was cut off is never used.
 */
export async function prepareClone(runDir, name, repo) {
  const { root, main } = clonePaths(runDir, name)
  if (await exists(main)) return main
  const config = factoryConfig(path.basename(runDir), repo, await readOwnerConfig(repo.path))
  await git(repo.path, ["rev-parse", "--verify", "--quiet", `refs/heads/${repo.base}`]).catch((cause) => {
    throw new Error(`Project ${name} has no branch "${repo.base}".`, { cause })
  })
  await fs.mkdir(root, { recursive: true, mode: 0o700 })
  const partial = path.join(root, `partial-${randomUUID()}`)
  try {
    await git(root, ["clone", "--quiet", "--no-hardlinks", "--origin", "origin", "--branch", repo.base, "--", repo.path, partial])
    await git(partial, ["checkout", "--quiet", "--detach"])
    // A push by mistake must not reach the owner's checkout.
    await git(partial, ["remote", "set-url", "--push", "origin", "factory-push-is-off"])
    // No background git process may outlive a job.
    for (const [key, value] of [["gc.auto", "0"], ["maintenance.auto", "false"], ["commit.gpgsign", "false"]]) await git(partial, ["config", key, value])
    for (const key of ["user.name", "user.email"]) {
      const value = await git(repo.path, ["config", "--get", key]).catch(() => "")
      if (value) await git(partial, ["config", key, value])
    }
    // btrain writes its state below these. A link could lead to the owner's files.
    for (const place of [".btrain", ".btrain/project.toml", ".claude", ".claude/collab"]) {
      const stat = await fs.lstat(path.join(partial, place)).catch(() => null)
      if (stat?.isSymbolicLink()) throw new Error(`Project ${name} has a link at ${place}. The factory cannot use it safely.`)
    }
    // Lanes and locks that the project keeps in git belong to other work.
    await fs.rm(path.join(partial, ".btrain"), { recursive: true, force: true })
    const collab = path.join(partial, ".claude", "collab")
    for (const file of await fs.readdir(collab).catch(() => [])) if (file.startsWith("HANDOFF")) await fs.rm(path.join(collab, file), { recursive: true })
    await fs.mkdir(path.join(partial, ".btrain"), { recursive: true })
    await fs.writeFile(path.join(partial, ".btrain", "project.toml"), config)
    await fs.rename(partial, main)
  } catch (error) {
    await fs.rm(partial, { recursive: true, force: true })
    throw error
  }
  return main
}

/** Git's private folder for a working copy, or "" when the copy is not usable. */
async function privateDir(tree) {
  if (!await exists(path.join(tree, ".git"))) return ""
  return git(tree, ["rev-parse", "--absolute-git-dir"]).catch(() => "")
}

/** Notes about one working copy. They disappear with it. */
export async function hasMark(tree, mark) {
  const dir = await privateDir(tree)
  return Boolean(dir) && exists(path.join(dir, `factory-${mark}`))
}
export async function setMark(tree, mark) {
  await fs.writeFile(path.join(await privateDir(tree), `factory-${mark}`), "")
}

/**
 * Drop git's record of a copy whose folder is gone. Pruning is not enough,
 * because git keeps a record locked if it was stopped while it made the copy.
 */
async function forgetCopy(main, tree) {
  if (await exists(tree)) throw new Error(`${tree} still exists.`)
  await git(main, ["worktree", "remove", "--force", "--force", tree]).catch(() => {})
}

/**
 * Move a whole working copy out of the way. Nothing in it is changed or
 * removed, so ignored files and nested projects are kept too.
 */
export async function setAside(runDir, repo, tree, name) {
  const target = path.join(runDir, "set-aside", `${name}-${randomUUID().slice(0, 8)}`)
  await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
  await fs.rename(tree, target)
  await forgetCopy(clonePaths(runDir, repo).main, tree)
  return target
}

/**
 * The working copy and branch of one feature. Existing work is kept. With
 * `reset`, the branch moves to `head`.
 */
export async function openWorktree(runDir, repo, feature, head, { reset = false } = {}) {
  const { main, features } = clonePaths(runDir, repo)
  const tree = path.join(features, feature)
  if (await hasMark(tree, "open")) return tree
  // Its creation was cut off, so files can be missing.
  if (await exists(tree)) await setAside(runDir, repo, tree, `${feature}-incomplete`)
  const branch = featureBranch(runDir, feature)
  await forgetCopy(main, tree)
  const known = !reset && await git(main, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).catch(() => "")
  await git(main, ["worktree", "add", "--quiet", ...(known ? [tree, branch] : ["-B", branch, tree, head])])
  await setMark(tree, "open")
  return tree
}

/** A new, separate copy of exactly one commit. */
export async function openCheckCopy(runDir, repo, job, head) {
  const { main, checks } = clonePaths(runDir, repo)
  const tree = path.join(checks, job)
  await git(main, ["worktree", "add", "--quiet", "--detach", tree, head])
  return tree
}

/**
 * Remove a copy that never held a builder's work. If a file cannot be removed,
 * the rest stays under `set-aside`, where it blocks nothing.
 */
export async function discardCopy(runDir, repo, tree) {
  const target = await setAside(runDir, repo, tree, `${path.basename(tree)}-discarded`)
  await fs.rm(target, { recursive: true, force: true }).catch(async () => {
    await exec("chmod", ["-R", "u+rwX", target]).catch(() => {})
    await fs.rm(target, { recursive: true, force: true }).catch(() => {})
  })
}

/**
 * Remove git's locks from a working copy. Call it only when no program of the
 * factory still runs there. A stopped program leaves them behind.
 */
export async function clearLocks(tree) {
  const dir = await privateDir(tree)
  for (const name of ["index.lock", "HEAD.lock"]) await fs.rm(path.join(dir, name), { force: true })
}

export const statusOf = (tree) => git(tree, ["status", "--porcelain", "--untracked-files=all"])

/**
 * Save all uncommitted work, with new files, as a patch against HEAD. A separate
 * index is used, so the working copy and its staged files do not change.
 * Returns false when there is nothing to save. Never overwrites a patch.
 */
export async function saveUncommitted(tree, file) {
  if (!await statusOf(tree)) return false
  await fs.mkdir(path.dirname(file), { recursive: true })
  await (await fs.open(file, "wx", 0o600)).close()
  const index = `${file}.index`
  try {
    const env = { GIT_INDEX_FILE: index }
    await git(tree, ["read-tree", "HEAD"], { env })
    await git(tree, ["add", "--all"], { env })
    await git(tree, ["diff", "--cached", "--binary", "--src-prefix=a/", "--dst-prefix=b/", "--no-ext-diff", "--no-textconv", `--output=${file}`, "HEAD"], { env })
  } catch (error) {
    await fs.rm(file, { force: true })
    throw error
  } finally {
    await fs.rm(index, { force: true })
  }
  return true
}

/** Remove a clone that never held a builder's work. */
export async function discardClone(runDir, repo) {
  await fs.rm(clonePaths(runDir, repo).root, { recursive: true, force: true }).catch(() => {})
}
