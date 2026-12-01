import { describe, it, before, after } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import {
  BUNDLED_SKILL_MANIFEST_PATH,
  hashContent,
  readSkillManifest,
  refreshSkillSurfaces,
} from "../src/brain_train/skill_refresh.mjs"
import { localizeStateText } from "../src/brain_train/repo_mode.mjs"
import { buildSkillManifest, serializeSkillManifest } from "../scripts/generate-skill-manifest.mjs"
import { listFiles } from "./helpers/skill-files.mjs"

const exec = promisify(execFile)
const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url))
const CLI_PATH = path.join(REPO_ROOT, "src/brain_train/cli.mjs")

// `btrain init --refresh-skills` replaces a bundled skill file in a repo only
// when the file is a stock copy: its sha256 matches a version btrain shipped
// at that path (the generated manifest). Every other file that differs from
// the bundle is a local edit, so it stays and is reported by path. Each
// surface has its own list: .claude/skills and .agents/skills can ship
// different text at the same path.

const V1 = "---\nname: demo\n---\nOld text. See .claude/skills/demo/notes.md\n"
const V2 = "---\nname: demo\n---\nNew text. See .claude/skills/demo/notes.md\n"
const NOTES = "notes v2\n"
const AGENTS_V1 = "---\nname: demo\n---\nOld agents text.\n"
const AGENTS_V2 = "---\nname: demo\n---\nNew agents text.\n"

async function write(file, content) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, content)
}

async function makeTmp(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix))
}

// A bundle with two surfaces and a manifest that knows V1 and V2.
async function makeBundle(root) {
  const claudeSource = path.join(root, "bundle/.claude/skills")
  const agentsSource = path.join(root, "bundle/.agents/skills")
  await write(path.join(claudeSource, "demo/SKILL.md"), V2)
  await write(path.join(claudeSource, "demo/notes.md"), NOTES)
  await write(path.join(claudeSource, "other/SKILL.md"), "other\n")
  await write(path.join(agentsSource, "demo/SKILL.md"), AGENTS_V2)
  const manifest = {
    version: 3,
    localized: { ".claude/skills": {}, ".agents/skills": {} },
    surfaces: {
      ".claude/skills": {
        "demo/SKILL.md": [V1, V2].map(hashContent),
        "demo/notes.md": [hashContent(NOTES)],
        "other/SKILL.md": [hashContent("other\n")],
      },
      ".agents/skills": {
        "demo/SKILL.md": [AGENTS_V1, AGENTS_V2].map(hashContent),
      },
    },
  }
  return { claudeSource, agentsSource, manifest }
}

function surfacesFor(bundle, repo) {
  return [
    { label: ".claude/skills", sourceDir: bundle.claudeSource, targetDir: path.join(repo, ".claude/skills") },
    { label: ".agents/skills", sourceDir: bundle.agentsSource, targetDir: path.join(repo, ".agents/skills") },
  ]
}

describe("refreshSkillSurfaces", () => {
  let tmp
  before(async () => { tmp = await makeTmp("btrain-skill-refresh-") })
  after(async () => { await fs.rm(tmp, { recursive: true, force: true }) })

  it("replaces a stale stock copy with the current bundled file", async () => {
    const root = await fs.mkdtemp(path.join(tmp, "stale-"))
    const bundle = await makeBundle(root)
    const repo = path.join(root, "repo")
    await write(path.join(repo, ".claude/skills/demo/SKILL.md"), V1)
    await write(path.join(repo, ".claude/skills/demo/notes.md"), NOTES)

    const result = await refreshSkillSurfaces({ surfaces: surfacesFor(bundle, repo), manifest: bundle.manifest })

    assert.equal(await fs.readFile(path.join(repo, ".claude/skills/demo/SKILL.md"), "utf8"), V2)
    assert.deepEqual(result.surfaces[0].updated, [path.join(repo, ".claude/skills/demo/SKILL.md")])
    assert.deepEqual(result.surfaces[0].customized, [])
    assert.equal(result.surfaces[0].unchanged, 1, "notes.md is already current")
  })

  it("keeps a customized copy and reports its path", async () => {
    const root = await fs.mkdtemp(path.join(tmp, "custom-"))
    const bundle = await makeBundle(root)
    const repo = path.join(root, "repo")
    const custom = `${V1}\nOur team runs the repro in CI first.\n`
    const target = path.join(repo, ".claude/skills/demo/SKILL.md")
    await write(target, custom)
    await write(path.join(repo, ".claude/skills/demo/notes.md"), NOTES)

    const result = await refreshSkillSurfaces({ surfaces: surfacesFor(bundle, repo), manifest: bundle.manifest })

    assert.equal(await fs.readFile(target, "utf8"), custom, "a local edit is never overwritten")
    assert.deepEqual(result.surfaces[0].customized, [target])
    assert.deepEqual(result.surfaces[0].updated, [])
    assert.deepEqual(result.customized, [target], "the top-level list names every customized file")
  })

  it("treats a file with no manifest entry as customized", async () => {
    const root = await fs.mkdtemp(path.join(tmp, "unknown-"))
    const bundle = await makeBundle(root)
    delete bundle.manifest.surfaces[".claude/skills"]["demo/notes.md"]
    const repo = path.join(root, "repo")
    const target = path.join(repo, ".claude/skills/demo/notes.md")
    await write(path.join(repo, ".claude/skills/demo/SKILL.md"), V2)
    await write(target, "notes v1\n")

    const result = await refreshSkillSurfaces({ surfaces: surfacesFor(bundle, repo), manifest: bundle.manifest })

    assert.equal(await fs.readFile(target, "utf8"), "notes v1\n")
    assert.deepEqual(result.surfaces[0].customized, [target])
  })

  it("copies a file missing from an installed skill", async () => {
    const root = await fs.mkdtemp(path.join(tmp, "missing-"))
    const bundle = await makeBundle(root)
    const repo = path.join(root, "repo")
    await write(path.join(repo, ".claude/skills/demo/SKILL.md"), V2)

    const result = await refreshSkillSurfaces({ surfaces: surfacesFor(bundle, repo), manifest: bundle.manifest })

    assert.equal(await fs.readFile(path.join(repo, ".claude/skills/demo/notes.md"), "utf8"), NOTES)
    assert.deepEqual(result.surfaces[0].copied, [path.join(repo, ".claude/skills/demo/notes.md")])
  })

  it("does not install a skill the repo does not have", async () => {
    // init's ordinary sync decides which skills a repo gets (features,
    // exclusions); the refresh only touches skills that are already there.
    const root = await fs.mkdtemp(path.join(tmp, "absent-"))
    const bundle = await makeBundle(root)
    const repo = path.join(root, "repo")
    await write(path.join(repo, ".claude/skills/demo/SKILL.md"), V2)

    await refreshSkillSurfaces({ surfaces: surfacesFor(bundle, repo), manifest: bundle.manifest })

    await assert.rejects(fs.access(path.join(repo, ".claude/skills/other")), { code: "ENOENT" })
    await assert.rejects(fs.access(path.join(repo, ".agents/skills")), { code: "ENOENT" })
  })

  it("refreshes .claude/skills and .agents/skills, each from its own bundle", async () => {
    const root = await fs.mkdtemp(path.join(tmp, "surfaces-"))
    const bundle = await makeBundle(root)
    const repo = path.join(root, "repo")
    const agentsCustom = `${AGENTS_V1}Local edit.\n`
    await write(path.join(repo, ".claude/skills/demo/SKILL.md"), V1)
    await write(path.join(repo, ".claude/skills/demo/notes.md"), NOTES)
    await write(path.join(repo, ".claude/skills/other/SKILL.md"), "other edited\n")
    await write(path.join(repo, ".agents/skills/demo/SKILL.md"), AGENTS_V1)

    const result = await refreshSkillSurfaces({ surfaces: surfacesFor(bundle, repo), manifest: bundle.manifest })

    assert.equal(await fs.readFile(path.join(repo, ".claude/skills/demo/SKILL.md"), "utf8"), V2)
    assert.equal(await fs.readFile(path.join(repo, ".agents/skills/demo/SKILL.md"), "utf8"), AGENTS_V2)
    assert.deepEqual(result.surfaces.map((surface) => surface.label), [".claude/skills", ".agents/skills"])
    assert.deepEqual(result.surfaces[1].updated, [path.join(repo, ".agents/skills/demo/SKILL.md")])
    assert.deepEqual(result.customized, [path.join(repo, ".claude/skills/other/SKILL.md")])

    // The same check on the agents surface keeps a local edit there too.
    await write(path.join(repo, ".agents/skills/demo/SKILL.md"), agentsCustom)
    const second = await refreshSkillSurfaces({ surfaces: surfacesFor(bundle, repo), manifest: bundle.manifest })
    assert.equal(await fs.readFile(path.join(repo, ".agents/skills/demo/SKILL.md"), "utf8"), agentsCustom)
    assert.deepEqual(second.surfaces[1].customized, [path.join(repo, ".agents/skills/demo/SKILL.md")])
  })

  it("compares local-mode copies against the localized text", async () => {
    // Local repos get skills with paths rewritten by localizeStateText, so
    // the current copy and a stale stock copy are both localized text.
    const root = await fs.mkdtemp(path.join(tmp, "local-"))
    const bundle = await makeBundle(root)
    bundle.manifest.localized[".claude/skills"]["demo/SKILL.md"] = [hashContent(localizeStateText(V1))]
    const repo = path.join(root, "repo")
    await write(path.join(repo, ".claude/skills/demo/SKILL.md"), localizeStateText(V1))
    await write(path.join(repo, ".claude/skills/demo/notes.md"), NOTES)

    const result = await refreshSkillSurfaces({
      surfaces: surfacesFor(bundle, repo),
      manifest: bundle.manifest,
      transformText: localizeStateText,
    })

    assert.equal(await fs.readFile(path.join(repo, ".claude/skills/demo/SKILL.md"), "utf8"), localizeStateText(V2))
    assert.equal(result.surfaces[0].updated.length, 1)
    assert.equal(result.surfaces[0].unchanged, 1)
  })

  it("does not take local-mode text for a stock copy in a tracked repo", async () => {
    // A tracked skill whose only edits match localizeStateText's rewrites is
    // a local edit there: the localized hashes count only in local mode.
    const root = await fs.mkdtemp(path.join(tmp, "tracked-localized-"))
    const bundle = await makeBundle(root)
    bundle.manifest.localized[".claude/skills"]["demo/SKILL.md"] = [hashContent(localizeStateText(V1))]
    const repo = path.join(root, "repo")
    const target = path.join(repo, ".claude/skills/demo/SKILL.md")
    await write(target, localizeStateText(V1))

    const result = await refreshSkillSurfaces({ surfaces: surfacesFor(bundle, repo), manifest: bundle.manifest })

    assert.equal(await fs.readFile(target, "utf8"), localizeStateText(V1))
    assert.deepEqual(result.surfaces[0].customized, [target])
  })

  it("replaces a stock copy by renaming a complete file over it and leaves no temporary file", async () => {
    // Writing in place would truncate first, so a failed write would leave a
    // partial file that every later refresh reports as customized.
    const root = await fs.mkdtemp(path.join(tmp, "rename-"))
    const bundle = await makeBundle(root)
    const repo = path.join(root, "repo")
    const target = path.join(repo, ".claude/skills/demo/SKILL.md")
    await write(target, V1)
    const before = await fs.stat(target)

    await refreshSkillSurfaces({ surfaces: surfacesFor(bundle, repo), manifest: bundle.manifest })

    assert.equal(await fs.readFile(target, "utf8"), V2)
    assert.notEqual((await fs.stat(target)).ino, before.ino, "the stock copy is replaced, not rewritten in place")
    assert.deepEqual((await fs.readdir(path.dirname(target))).sort(), ["SKILL.md", "notes.md"])
  })

  it("checks each surface against its own versions", async () => {
    // An agents file that matches a Claude version was edited to match it;
    // it is not a stock agents copy.
    const root = await fs.mkdtemp(path.join(tmp, "per-surface-"))
    const bundle = await makeBundle(root)
    const repo = path.join(root, "repo")
    const target = path.join(repo, ".agents/skills/demo/SKILL.md")
    await write(target, V1)

    const result = await refreshSkillSurfaces({ surfaces: surfacesFor(bundle, repo), manifest: bundle.manifest })

    assert.equal(await fs.readFile(target, "utf8"), V1)
    assert.deepEqual(result.surfaces[1].customized, [target])
  })

  it("keeps a directory symlinked inside a skill out of reach", async () => {
    const root = await fs.mkdtemp(path.join(tmp, "dir-symlink-"))
    const bundle = await makeBundle(root)
    await write(path.join(bundle.claudeSource, "demo/references/guide.md"), "guide v2\n")
    await write(path.join(bundle.claudeSource, "demo/references/extra.md"), "extra\n")
    bundle.manifest.surfaces[".claude/skills"]["demo/references/guide.md"] = ["guide v1\n", "guide v2\n"].map(hashContent)
    bundle.manifest.surfaces[".claude/skills"]["demo/references/extra.md"] = [hashContent("extra\n")]
    const repo = path.join(root, "repo")
    const outside = path.join(root, "notes-elsewhere")
    await write(path.join(outside, "guide.md"), "guide v1\n") // a stock hash, outside the repo
    await write(path.join(repo, ".claude/skills/demo/SKILL.md"), V2)
    await write(path.join(repo, ".claude/skills/demo/notes.md"), NOTES)
    await fs.symlink(outside, path.join(repo, ".claude/skills/demo/references"))

    const result = await refreshSkillSurfaces({ surfaces: surfacesFor(bundle, repo), manifest: bundle.manifest })

    assert.equal(await fs.readFile(path.join(outside, "guide.md"), "utf8"), "guide v1\n", "a stock-hash file outside is not overwritten")
    await assert.rejects(fs.access(path.join(outside, "extra.md")), { code: "ENOENT" }, "a missing file is not created outside")
    assert.deepEqual(result.surfaces[0].customized.sort(), [
      path.join(repo, ".claude/skills/demo/references/extra.md"),
      path.join(repo, ".claude/skills/demo/references/guide.md"),
    ])
  })

  it("treats a dangling directory symlink inside a skill as customized", async () => {
    // realpath of a dangling link is ENOENT, the same as a missing directory;
    // only an lstat of each component tells them apart.
    const root = await fs.mkdtemp(path.join(tmp, "dangling-"))
    const bundle = await makeBundle(root)
    await write(path.join(bundle.claudeSource, "demo/references/guide.md"), "guide v2\n")
    bundle.manifest.surfaces[".claude/skills"]["demo/references/guide.md"] = [hashContent("guide v2\n")]
    const repo = path.join(root, "repo")
    const later = path.join(root, "created-later")
    await write(path.join(repo, ".claude/skills/demo/SKILL.md"), V1)
    await write(path.join(repo, ".claude/skills/demo/notes.md"), NOTES)
    await fs.symlink(later, path.join(repo, ".claude/skills/demo/references"))

    const result = await refreshSkillSurfaces({ surfaces: surfacesFor(bundle, repo), manifest: bundle.manifest })

    assert.deepEqual(result.surfaces[0].customized, [path.join(repo, ".claude/skills/demo/references/guide.md")])
    await assert.rejects(fs.access(later), { code: "ENOENT" })
    assert.equal(await fs.readFile(path.join(repo, ".claude/skills/demo/SKILL.md"), "utf8"), V2, "the rest of the skill is refreshed")
  })

  it("reports a symlinked skill directory as customized", async () => {
    const root = await fs.mkdtemp(path.join(tmp, "skill-link-"))
    const bundle = await makeBundle(root)
    const repo = path.join(root, "repo")
    const shared = path.join(root, "shared-demo")
    await write(path.join(shared, "SKILL.md"), V1)
    await fs.mkdir(path.join(repo, ".claude/skills"), { recursive: true })
    await fs.symlink(shared, path.join(repo, ".claude/skills/demo"))

    const result = await refreshSkillSurfaces({ surfaces: surfacesFor(bundle, repo), manifest: bundle.manifest })

    assert.equal(await fs.readFile(path.join(shared, "SKILL.md"), "utf8"), V1)
    await assert.rejects(fs.access(path.join(shared, "notes.md")), { code: "ENOENT" })
    assert.deepEqual(result.surfaces[0].customized, [path.join(repo, ".claude/skills/demo")])
  })

  it("reports a file blocked by a non-directory and keeps going", async () => {
    const root = await fs.mkdtemp(path.join(tmp, "enotdir-"))
    const bundle = await makeBundle(root)
    await write(path.join(bundle.claudeSource, "demo/references/guide.md"), "guide v2\n")
    bundle.manifest.surfaces[".claude/skills"]["demo/references/guide.md"] = [hashContent("guide v2\n")]
    const repo = path.join(root, "repo")
    await write(path.join(repo, ".claude/skills/demo/SKILL.md"), V1)
    await write(path.join(repo, ".claude/skills/demo/references"), "a file where the bundle has a directory\n")

    const result = await refreshSkillSurfaces({ surfaces: surfacesFor(bundle, repo), manifest: bundle.manifest })

    assert.deepEqual(result.surfaces[0].customized, [path.join(repo, ".claude/skills/demo/references/guide.md")])
    assert.equal(await fs.readFile(path.join(repo, ".claude/skills/demo/SKILL.md"), "utf8"), V2, "later files are still refreshed")
    assert.equal(await fs.readFile(path.join(repo, ".claude/skills/demo/notes.md"), "utf8"), NOTES)
  })

  it("never writes through a symlinked target file", async () => {
    const root = await fs.mkdtemp(path.join(tmp, "symlink-"))
    const bundle = await makeBundle(root)
    const repo = path.join(root, "repo")
    const outside = path.join(root, "outside.md")
    await write(outside, V1)
    await fs.mkdir(path.join(repo, ".claude/skills/demo"), { recursive: true })
    await fs.symlink(outside, path.join(repo, ".claude/skills/demo/SKILL.md"))
    await write(path.join(repo, ".claude/skills/demo/notes.md"), NOTES)

    const result = await refreshSkillSurfaces({ surfaces: surfacesFor(bundle, repo), manifest: bundle.manifest })

    assert.equal(await fs.readFile(outside, "utf8"), V1)
    assert.deepEqual(result.surfaces[0].customized, [path.join(repo, ".claude/skills/demo/SKILL.md")])
  })

  it("skips a surface whose skills directory is the other surface's", async () => {
    // A repo that links .agents/skills to .claude/skills would otherwise get
    // the agents bundle written over its Claude skills.
    const root = await fs.mkdtemp(path.join(tmp, "shared-dir-"))
    const bundle = await makeBundle(root)
    const repo = path.join(root, "repo")
    await write(path.join(repo, ".claude/skills/demo/SKILL.md"), V1)
    await write(path.join(repo, ".claude/skills/demo/notes.md"), NOTES)
    await fs.mkdir(path.join(repo, ".agents"), { recursive: true })
    await fs.symlink(path.join(repo, ".claude/skills"), path.join(repo, ".agents/skills"))

    const result = await refreshSkillSurfaces({ surfaces: surfacesFor(bundle, repo), manifest: bundle.manifest })

    assert.equal(await fs.readFile(path.join(repo, ".claude/skills/demo/SKILL.md"), "utf8"), V2)
    assert.equal(result.surfaces[1].skippedReason, "same-directory")
  })

  it("refreshes the real directory from its own bundle when .claude/skills links to .agents/skills", async () => {
    // .claude/skills is listed first, but the shared directory is the agents
    // tree. Refreshing it from the Claude bundle would rewrite agents text
    // whose old hash both manifests list, and add Claude-only files.
    const root = await fs.mkdtemp(path.join(tmp, "shared-agents-"))
    const bundle = await makeBundle(root)
    bundle.manifest.surfaces[".claude/skills"]["demo/SKILL.md"].push(hashContent(AGENTS_V1))
    const repo = path.join(root, "repo")
    const target = path.join(repo, ".agents/skills/demo/SKILL.md")
    await write(target, AGENTS_V1)
    await fs.mkdir(path.join(repo, ".claude"), { recursive: true })
    await fs.symlink(path.join(repo, ".agents/skills"), path.join(repo, ".claude/skills"))

    const result = await refreshSkillSurfaces({ surfaces: surfacesFor(bundle, repo), manifest: bundle.manifest })

    assert.equal(await fs.readFile(target, "utf8"), AGENTS_V2, "the agents bundle refreshes its own stock copy")
    assert.equal(
      await fs.access(path.join(repo, ".agents/skills/demo/notes.md")).then(() => true, () => false),
      false,
      "no Claude-only file is added to the agents tree",
    )
    assert.equal(result.surfaces[0].skippedReason, "same-directory")
    assert.deepEqual(result.surfaces[1].updated, [target])
  })

  it("refreshes the real directory from its own bundle when .claude links to .agents", async () => {
    // The link is a parent of the skills directory, so .claude/skills itself
    // is not a symlink; it still is not the real directory.
    const root = await fs.mkdtemp(path.join(tmp, "shared-parent-"))
    const bundle = await makeBundle(root)
    bundle.manifest.surfaces[".claude/skills"]["demo/SKILL.md"].push(hashContent(AGENTS_V1))
    const repo = path.join(root, "repo")
    const target = path.join(repo, ".agents/skills/demo/SKILL.md")
    await write(target, AGENTS_V1)
    await fs.symlink(path.join(repo, ".agents"), path.join(repo, ".claude"))

    const result = await refreshSkillSurfaces({ surfaces: surfacesFor(bundle, repo), manifest: bundle.manifest })

    assert.equal(await fs.readFile(target, "utf8"), AGENTS_V2)
    assert.equal(
      await fs.access(path.join(repo, ".agents/skills/demo/notes.md")).then(() => true, () => false),
      false,
      "no Claude-only file is added to the agents tree",
    )
    assert.equal(result.surfaces[0].skippedReason, "same-directory")
    assert.deepEqual(result.surfaces[1].updated, [target])
  })

  it("never enters a skill named in skipSkills", async () => {
    const root = await fs.mkdtemp(path.join(tmp, "skip-"))
    const bundle = await makeBundle(root)
    const repo = path.join(root, "repo")
    const target = path.join(repo, ".claude/skills/demo/SKILL.md")
    await write(target, V1)

    const result = await refreshSkillSurfaces({
      surfaces: surfacesFor(bundle, repo),
      manifest: bundle.manifest,
      skipSkills: ["demo"],
    })

    assert.equal(await fs.readFile(target, "utf8"), V1, "a skipped skill's stock copy is not updated")
    assert.equal(
      await fs.access(path.join(repo, ".claude/skills/demo/notes.md")).then(() => true, () => false),
      false,
      "a skipped skill's missing file is not copied",
    )
    assert.deepEqual([result.updated, result.copied, result.customized], [[], [], []])
  })

  it("skips the bundle's own directory", async () => {
    const root = await fs.mkdtemp(path.join(tmp, "self-"))
    const bundle = await makeBundle(root)
    const result = await refreshSkillSurfaces({
      surfaces: [{ label: ".claude/skills", sourceDir: bundle.claudeSource, targetDir: bundle.claudeSource }],
      manifest: bundle.manifest,
    })
    assert.equal(result.surfaces[0].skippedReason, "self")
  })
})

describe("generate-skill-manifest", () => {
  let tmp
  before(async () => { tmp = await makeTmp("btrain-skill-manifest-") })
  after(async () => { await fs.rm(tmp, { recursive: true, force: true }) })

  async function git(cwd, ...args) {
    return (await exec("git", args, { cwd })).stdout
  }

  it("records every committed version, the working tree, and the localized text", async () => {
    const repo = path.join(tmp, "made-up-bundle")
    await fs.mkdir(repo)
    await git(repo, "init", "-q", "-b", "main")
    await git(repo, "config", "user.email", "test@example.com")
    await git(repo, "config", "user.name", "test")
    await write(path.join(repo, ".claude/skills/demo/SKILL.md"), V1)
    await write(path.join(repo, ".agents/skills/demo/SKILL.md"), AGENTS_V1)
    await git(repo, "add", "-A")
    await git(repo, "commit", "-q", "-m", "v1")
    await write(path.join(repo, ".claude/skills/demo/SKILL.md"), V2)
    await git(repo, "commit", "-q", "-am", "v2")
    await write(path.join(repo, ".claude/skills/demo/notes.md"), NOTES) // uncommitted

    const manifest = await buildSkillManifest({ repoRoot: repo })

    assert.equal(manifest.version, 3)
    const claude = new Set(manifest.surfaces[".claude/skills"]["demo/SKILL.md"])
    for (const text of [V1, V2]) assert.ok(claude.has(hashContent(text)), `missing hash for ${JSON.stringify(text)}`)
    const localized = new Set(manifest.localized[".claude/skills"]["demo/SKILL.md"])
    for (const text of [V1, V2]) {
      assert.ok(localized.has(hashContent(localizeStateText(text))), `missing localized hash for ${JSON.stringify(text)}`)
      assert.ok(!claude.has(hashContent(localizeStateText(text))), "a localized hash is not a tracked version")
    }
    assert.ok(!claude.has(hashContent(AGENTS_V1)), "agents text is not a Claude version")
    assert.deepEqual(manifest.surfaces[".agents/skills"]["demo/SKILL.md"], [hashContent(AGENTS_V1)])
    assert.deepEqual(manifest.surfaces[".claude/skills"]["demo/notes.md"], [hashContent(NOTES)])
  })

  it("keeps the hashes of an existing manifest", async () => {
    const repo = path.join(tmp, "made-up-bundle")
    const manifest = await buildSkillManifest({
      repoRoot: repo,
      existing: {
        version: 3,
        surfaces: { ".agents/skills": { "gone/SKILL.md": ["a".repeat(64)] } },
        localized: { ".agents/skills": { "gone/SKILL.md": ["b".repeat(64)] } },
      },
    })
    assert.deepEqual(manifest.surfaces[".agents/skills"]["gone/SKILL.md"], ["a".repeat(64)])
    assert.deepEqual(manifest.localized[".agents/skills"]["gone/SKILL.md"], ["b".repeat(64)])
  })

  it("fails when git history cannot be read, and reads the working tree alone outside a repository", async () => {
    // Only "not a git repository" may skip history; any other git failure
    // would silently drop shipped versions from the rebuild.
    const empty = path.join(tmp, "made-up-empty-repo")
    await write(path.join(empty, ".claude/skills/demo/SKILL.md"), V1)
    await git(empty, "init", "-q", "-b", "main") // no commits: git log fails
    await assert.rejects(buildSkillManifest({ repoRoot: empty }), /git/)

    const plain = path.join(tmp, "made-up-plain-dir")
    await write(path.join(plain, ".claude/skills/demo/SKILL.md"), V1)
    // Keep git from finding a repository above the temp directory.
    const ceiling = process.env.GIT_CEILING_DIRECTORIES
    process.env.GIT_CEILING_DIRECTORIES = tmp
    try {
      const manifest = await buildSkillManifest({ repoRoot: plain })
      assert.deepEqual(manifest.surfaces[".claude/skills"]["demo/SKILL.md"], [hashContent(V1)])
    } finally {
      if (ceiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES
      else process.env.GIT_CEILING_DIRECTORIES = ceiling
    }
  })
})

describe("the shipped skill manifest", () => {
  it("has every hash the generator finds in history and the working tree", async (t) => {
    // A skill edit must regenerate the manifest in the same change, or the
    // version it replaces would read as a local edit forever after. Rebuilt
    // without the shipped file, so a hash dropped by hand that git history
    // still has fails too. CI checks out full history for this; a shallow
    // clone only proves the working tree.
    const shallow = (await exec("git", ["rev-parse", "--is-shallow-repository"], { cwd: REPO_ROOT })).stdout.trim()
    if (shallow === "true") t.diagnostic("shallow clone: only the working tree and the commits present are checked")
    const shipped = await readSkillManifest(BUNDLED_SKILL_MANIFEST_PATH)
    const rebuilt = await buildSkillManifest({ repoRoot: REPO_ROOT })
    const missing = []
    for (const map of ["surfaces", "localized"]) {
      for (const [surface, files] of Object.entries(rebuilt[map])) {
        for (const [key, hashes] of Object.entries(files)) {
          if (hashes.some((hash) => !shipped[map][surface]?.[key]?.includes(hash))) missing.push(`${map}: ${surface}/${key}`)
        }
      }
    }
    assert.deepEqual(missing, [], "run: node scripts/generate-skill-manifest.mjs")
    assert.equal(
      serializeSkillManifest(shipped),
      await fs.readFile(BUNDLED_SKILL_MANIFEST_PATH, "utf8"),
      "the shipped file is in the generator's sorted form; run: node scripts/generate-skill-manifest.mjs",
    )
  })
})

describe("btrain init --refresh-skills", () => {
  let tmp
  let env
  before(async () => {
    tmp = await makeTmp("btrain-init-refresh-")
    env = {
      PATH: process.env.PATH,
      HOME: tmp,
      BRAIN_TRAIN_HOME: path.join(tmp, ".btrain-test-home"),
      BTRAIN_NO_REVIEW_DISPATCH: "1",
    }
  })
  after(async () => { await fs.rm(tmp, { recursive: true, force: true }) })

  // Flags go before the path so a boolean flag that swallowed the next token
  // would fail the run.
  async function init(repo, ...flags) {
    return exec(process.execPath, [CLI_PATH, "init", ...flags, repo, "--agent", "alpha", "--agent", "beta", "--no-hooks"], { cwd: repo, env })
  }

  it("updates stock copies, restores missing files, and keeps local edits", async (t) => {
    // An older version of feedback-triage/SKILL.md from btrain's own history
    // is a stock copy a tracked repo could still have.
    const stockRelative = ".claude/skills/feedback-triage/SKILL.md"
    const current = await fs.readFile(path.join(REPO_ROOT, stockRelative), "utf8")
    const commits = (await exec("git", ["log", "--format=%H", "--full-history", "--", stockRelative], { cwd: REPO_ROOT })).stdout.split("\n").filter(Boolean)
    let older = null
    for (const commit of commits) {
      const text = (await exec("git", ["show", `${commit}:${stockRelative}`], { cwd: REPO_ROOT })).stdout
      if (text !== current) { older = text; break }
    }
    if (!older) return t.skip("no older version of the fixture in this checkout's history")

    const repo = path.join(tmp, "made-up-repo")
    await fs.mkdir(repo)
    await exec("git", ["init", "-q", repo])
    await init(repo, "--tracked")

    const stockPath = path.join(repo, stockRelative)
    await fs.writeFile(stockPath, older)

    const customPath = path.join(repo, ".agents/skills/feedback-triage/SKILL.md")
    const custom = `${await fs.readFile(customPath, "utf8")}\nLocal rule: run the repro twice.\n`
    await fs.writeFile(customPath, custom)

    const skillDir = path.join(repo, ".claude/skills/feedback-triage")
    const skillFiles = await listFiles(skillDir)
    const nested = skillFiles.find((file) => file !== "SKILL.md")
    assert.ok(nested, "fixture needs a skill with more than one file")
    await fs.rm(path.join(skillDir, nested))

    // Default init leaves both files alone.
    await init(repo, "--tracked")
    assert.equal(await fs.readFile(stockPath, "utf8"), older)
    assert.equal(await fs.readFile(customPath, "utf8"), custom)

    await fs.rm(path.join(skillDir, nested))
    const { stdout } = await init(repo, "--refresh-skills", "--tracked")

    assert.equal(await fs.readFile(stockPath, "utf8"), current, "the stock copy is updated")
    assert.equal(await fs.readFile(customPath, "utf8"), custom, "the local edit is kept")
    await fs.access(path.join(skillDir, nested))
    assert.match(stdout, /skill refresh: updated 1 file, kept 1 customized file/)
    assert.match(stdout, /customized: \.agents\/skills\/feedback-triage\/SKILL\.md/)
    assert.match(stdout, /updated: \.claude\/skills\/feedback-triage\/SKILL\.md/)
  })

  it("leaves a disabled feature's skills alone", async () => {
    const repo = path.join(tmp, "made-up-feature-repo")
    await fs.mkdir(repo)
    await exec("git", ["init", "-q", repo])
    await init(repo, "--tracked", "--feature", "formal")
    const skillFile = path.join(repo, ".claude/skills/tla-author/SKILL.md")
    await fs.access(skillFile)
    await fs.rm(skillFile)

    const { stdout } = await init(repo, "--tracked", "--no-feature", "formal", "--refresh-skills")

    assert.equal(await fs.access(skillFile).then(() => true, () => false), false, "a disabled feature's file is not restored")
    assert.doesNotMatch(stdout, /tla-author/)
  })

  it("writes localized text in a local repo", async () => {
    // A local repo keeps skills under .btrain/ with localized paths. The raw
    // text of the current bundle is a version btrain shipped, so it is a stock
    // copy there, and the refresh writes the localized current text.
    const repo = path.join(tmp, "made-up-local-repo")
    await fs.mkdir(repo)
    await exec("git", ["init", "-q", repo])
    await init(repo, "--local")
    const target = path.join(repo, ".btrain/skills/feedback-triage/SKILL.md")
    const current = await fs.readFile(path.join(REPO_ROOT, ".claude/skills/feedback-triage/SKILL.md"), "utf8")
    assert.equal(await fs.readFile(target, "utf8"), localizeStateText(current), "fixture: local init writes localized text")
    await fs.writeFile(target, current)

    const { stdout } = await init(repo, "--refresh-skills")

    assert.equal(await fs.readFile(target, "utf8"), localizeStateText(current))
    assert.match(stdout, /updated: \.btrain\/skills\/feedback-triage\/SKILL\.md/)
  })

  it("rejects --refresh-skills with --core-only", async () => {
    const repo = path.join(tmp, "made-up-core-only")
    await fs.mkdir(repo)
    await exec("git", ["init", "-q", repo])
    await assert.rejects(init(repo, "--tracked", "--core-only", "--refresh-skills"), (error) => {
      assert.match(error.stderr, /--refresh-skills/)
      return true
    })
  })
})
