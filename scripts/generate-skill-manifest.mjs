#!/usr/bin/env node
// Writes src/brain_train/bundled-skill-hashes.json: for every bundled skill
// file on each surface, the sha256 of each version btrain has shipped at that
// path on that surface.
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
// Each surface (".claude/skills", ".agents/skills") has its own map, keyed by
// path inside the skills directory ("bug-fix/SKILL.md"): the two surfaces
// ship different text at some paths, so a version from one is not a stock
// copy on the other. The hash of each text version's localized text (the
// form a local-mode init writes) goes in a separate `localized` map with the
// same keys, so a tracked repo never matches it.
import { execFileSync, spawnSync } from "node:child_process"
import fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { isLocalizableTextFile, localizeStateText } from "../src/brain_train/repo_mode.mjs"
import { BUNDLED_SKILL_MANIFEST_PATH, hashContent, readSkillManifest } from "../src/brain_train/skill_refresh.mjs"

export const SKILL_SURFACES = [".claude/skills", ".agents/skills"]

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

// "<surface>/<key>" → { surface, key }, or null for a path outside a skill
// directory (a dotfile at the top of a surface is not a skill).
function manifestEntry(repoPath) {
  const surface = SKILL_SURFACES.find((prefix) => repoPath.startsWith(`${prefix}/`))
  if (!surface) return null
  const key = repoPath.slice(surface.length + 1)
  return key.includes("/") && !key.startsWith(".") ? { surface, key } : null
}

function gitLines(repoRoot, args, separator = "\n") {
  return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] })
    .split(separator)
    .filter(Boolean)
}

// Every (surface, key, blob) in the history of the skill surfaces.
function historyBlobs(repoRoot) {
  let commits
  try {
    // --full-history keeps commits a simplified history would skip, such as
    // a merge side whose version was later replaced.
    commits = gitLines(repoRoot, ["log", "--format=%H", "--full-history", "--", ...SKILL_SURFACES])
  } catch (error) {
    // Not a git checkout: the existing manifest and working tree only. Any
    // other failure would silently drop shipped versions, so it is fatal.
    if (/not a git repository/i.test(String(error.stderr))) return []
    throw new Error(`git log failed in ${repoRoot}: ${String(error.stderr || error.message).trim()}`)
  }
  const pairs = new Map()
  for (const commit of commits) {
    for (const line of gitLines(repoRoot, ["ls-tree", "-r", "-z", commit, "--", ...SKILL_SURFACES], "\0")) {
      // "<mode> <type> <sha>\t<path>"; symlinks (120000) hold a link target, not content.
      const match = /^(\d+) blob ([0-9a-f]+)\t(.+)$/.exec(line)
      if (!match || match[1] === "120000") continue
      const entry = manifestEntry(match[3])
      if (entry) pairs.set(`${match[3]}\0${match[2]}`, { ...entry, blob: match[2] })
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
  const maps = { surfaces: new Map(), localized: new Map() }
  for (const map of Object.values(maps)) for (const surface of SKILL_SURFACES) map.set(surface, new Map())
  const add = (map, surface, key, hash) => {
    const hashes = maps[map]
    if (!hashes.has(surface)) hashes.set(surface, new Map())
    const byKey = hashes.get(surface)
    if (!byKey.has(key)) byKey.set(key, new Set())
    byKey.get(key).add(hash)
  }
  const addVersion = ({ surface, key }, content) => {
    const raw = hashContent(content)
    add("surfaces", surface, key, raw)
    if (!isLocalizableTextFile(key)) return
    const localized = hashContent(localizeStateText(content.toString("utf8")))
    if (localized !== raw) add("localized", surface, key, localized)
  }

  for (const map of Object.keys(maps)) {
    for (const [surface, files] of Object.entries(existing?.[map] || {})) {
      for (const [key, list] of Object.entries(files)) {
        for (const hash of list) add(map, surface, key, hash)
      }
    }
  }
  const pairs = historyBlobs(repoRoot)
  const contents = readBlobs(repoRoot, pairs.map((pair) => pair.blob))
  for (const pair of pairs) addVersion(pair, contents.get(pair.blob))
  for (const file of await workingTreeFiles(repoRoot)) {
    const entry = manifestEntry(file)
    if (entry) addVersion(entry, await fs.readFile(path.join(repoRoot, file)))
  }

  const sorted = (hashes) => {
    const out = {}
    for (const surface of [...hashes.keys()].sort()) {
      const byKey = hashes.get(surface)
      out[surface] = {}
      for (const key of [...byKey.keys()].sort()) out[surface][key] = [...byKey.get(key)].sort()
    }
    return out
  }
  return {
    version: 3,
    generated_by: "node scripts/generate-skill-manifest.mjs",
    surfaces: sorted(maps.surfaces),
    localized: sorted(maps.localized),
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
    // No manifest yet, or the unshipped version 2 layout (raw and localized
    // hashes mixed): rebuild from history and the working tree.
    if (error.code !== "ENOENT" && !/not a version 3/.test(error.message)) throw error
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
  const lists = [manifest.surfaces, manifest.localized].flatMap((map) => Object.values(map).flatMap((files) => Object.values(files)))
  const count = lists.reduce((sum, list) => sum + list.length, 0)
  console.log(`Wrote ${relative}: ${lists.length} paths, ${count} hashes.`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2))
}
