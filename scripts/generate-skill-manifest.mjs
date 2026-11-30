#!/usr/bin/env node
// Writes src/brain_train/bundled-skill-hashes.json: for every bundled skill
// file, the sha256 of each version btrain has shipped at that path.
// `btrain init --refresh-skills` replaces a repo's file only when its hash is
// in this list (a stock copy) and reports any other difference as a local
// edit. The installed CLI may have no git history, so the list ships with it.
//
//   node scripts/generate-skill-manifest.mjs           # rewrite the manifest
//   node scripts/generate-skill-manifest.mjs --check   # exit 1 if it is stale
//
// Sources, merged: the existing manifest (entries are never dropped, so a
// squashed or rewritten history cannot forget a version), every version in
// git history of .claude/skills and .agents/skills, and the working tree.
// Keys are paths inside a skills directory ("bug-fix/SKILL.md"), shared by
// both surfaces: a file btrain shipped at that path on either surface is a
// stock copy. Each text version also records its localized text, the form
// a local-mode init writes.
import { execFileSync, spawnSync } from "node:child_process"
import fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { isLocalizableTextFile, localizeStateText } from "../src/brain_train/repo_mode.mjs"
import { BUNDLED_SKILL_MANIFEST_PATH, hashContent, readSkillManifest } from "../src/brain_train/skill_refresh.mjs"

export const SKILL_SURFACES = [".claude/skills", ".agents/skills"]

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

// "<surface>/<key>" → "<key>", or null for a path outside a skill directory
// (a dotfile at the top of a surface is not a skill).
function manifestKey(surfacePath) {
  const surface = SKILL_SURFACES.find((prefix) => surfacePath.startsWith(`${prefix}/`))
  if (!surface) return null
  const key = surfacePath.slice(surface.length + 1)
  return key.includes("/") && !key.startsWith(".") ? key : null
}

function gitLines(repoRoot, args, separator = "\n") {
  return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", maxBuffer: 1 << 28 })
    .split(separator)
    .filter(Boolean)
}

// Every (key, blob) pair in the history of the skill surfaces.
function historyBlobs(repoRoot) {
  let commits
  try {
    commits = gitLines(repoRoot, ["log", "--format=%H", "--", ...SKILL_SURFACES])
  } catch {
    return [] // not a git checkout: the existing manifest and working tree only
  }
  const pairs = new Map()
  for (const commit of commits) {
    for (const line of gitLines(repoRoot, ["ls-tree", "-r", "-z", commit, "--", ...SKILL_SURFACES], "\0")) {
      // "<mode> <type> <sha>\t<path>"; symlinks (120000) hold a link target, not content.
      const match = /^(\d+) blob ([0-9a-f]+)\t(.+)$/.exec(line)
      if (!match || match[1] === "120000") continue
      const key = manifestKey(match[3])
      if (key) pairs.set(`${key}\0${match[2]}`, { key, blob: match[2] })
    }
  }
  return [...pairs.values()]
}

// Blob contents in one `git cat-file --batch` call.
function readBlobs(repoRoot, blobs) {
  const unique = [...new Set(blobs)]
  if (unique.length === 0) return new Map()
  const { stdout, status, stderr } = spawnSync("git", ["cat-file", "--batch"], {
    cwd: repoRoot,
    input: `${unique.join("\n")}\n`,
    maxBuffer: 1 << 30,
  })
  if (status !== 0) throw new Error(`git cat-file failed: ${stderr}`)
  const contents = new Map()
  let offset = 0
  for (const blob of unique) {
    const headerEnd = stdout.indexOf(0x0a, offset)
    const [sha, type, size] = stdout.subarray(offset, headerEnd).toString("utf8").split(" ")
    if (sha !== blob || type !== "blob") throw new Error(`unexpected git cat-file header for ${blob}`)
    const start = headerEnd + 1
    contents.set(blob, stdout.subarray(start, start + Number(size)))
    offset = start + Number(size) + 1
  }
  return contents
}

async function workingTreeFiles(repoRoot) {
  const files = []
  async function walk(relative) {
    let entries
    try {
      entries = await fs.readdir(path.join(repoRoot, relative))
    } catch (error) {
      if (error.code === "ENOENT") return
      throw error
    }
    for (const name of entries) {
      const entryRelative = `${relative}/${name}`
      const stats = await fs.stat(path.join(repoRoot, entryRelative))
      if (stats.isDirectory()) await walk(entryRelative)
      else if (stats.isFile()) files.push(entryRelative)
    }
  }
  for (const surface of SKILL_SURFACES) await walk(surface)
  return files
}

export async function buildSkillManifest({ repoRoot = PACKAGE_ROOT, existing = null } = {}) {
  const hashes = new Map()
  const add = (key, hash) => {
    if (!hashes.has(key)) hashes.set(key, new Set())
    hashes.get(key).add(hash)
  }
  const addVersion = (key, content) => {
    add(key, hashContent(content))
    if (isLocalizableTextFile(key)) add(key, hashContent(localizeStateText(content.toString("utf8"))))
  }

  for (const [key, list] of Object.entries(existing?.files || {})) {
    for (const hash of list) add(key, hash)
  }
  const pairs = historyBlobs(repoRoot)
  const contents = readBlobs(repoRoot, pairs.map((pair) => pair.blob))
  for (const { key, blob } of pairs) addVersion(key, contents.get(blob))
  for (const file of await workingTreeFiles(repoRoot)) {
    const key = manifestKey(file)
    if (key) addVersion(key, await fs.readFile(path.join(repoRoot, file)))
  }

  const files = {}
  for (const key of [...hashes.keys()].sort()) files[key] = [...hashes.get(key)].sort()
  return {
    version: 1,
    generated_by: "node scripts/generate-skill-manifest.mjs",
    files,
  }
}

export function serializeSkillManifest(manifest) {
  return `${JSON.stringify(manifest, null, 2)}\n`
}

async function main(argv) {
  let existing = null
  try {
    existing = await readSkillManifest(BUNDLED_SKILL_MANIFEST_PATH)
  } catch (error) {
    if (error.code !== "ENOENT") throw error
  }
  const manifest = await buildSkillManifest({ repoRoot: PACKAGE_ROOT, existing })
  const next = serializeSkillManifest(manifest)
  const relative = path.relative(PACKAGE_ROOT, BUNDLED_SKILL_MANIFEST_PATH)
  if (argv.includes("--check")) {
    const current = existing ? serializeSkillManifest(existing) : ""
    if (current !== next) {
      console.error(`${relative} is stale. Run: node scripts/generate-skill-manifest.mjs`)
      process.exitCode = 1
      return
    }
    console.log(`${relative} is current.`)
    return
  }
  await fs.writeFile(BUNDLED_SKILL_MANIFEST_PATH, next, "utf8")
  const count = Object.values(manifest.files).reduce((sum, list) => sum + list.length, 0)
  console.log(`Wrote ${relative}: ${Object.keys(manifest.files).length} paths, ${count} hashes.`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2))
}
