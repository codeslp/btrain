// Safe refresh of bundled skills (`btrain init --refresh-skills`).
//
// `btrain init` copies only missing skill files, so a repo keeps whatever
// version it first received. `--refresh-skills` also replaces a file that is
// a stock copy: one whose sha256 matches a version btrain shipped at that
// path on that surface (.claude/skills and .agents/skills ship different
// text at some paths). The known versions come from bundled-skill-hashes.json, generated
// from git history by scripts/generate-skill-manifest.mjs, because an
// installed CLI may have no history to ask. Any other file that differs from
// the bundle is a local edit: it is kept and reported by path.
//
// The refresh only enters skill directories the repo already has. Which
// skills a repo gets (features, exclusions) stays with init's ordinary sync.
// It writes only through real directories below the skill directory: a
// symlinked skill, file or directory, or a file where the bundle has a
// directory, is the repo's own arrangement and is reported as customized.
import { createHash, randomBytes } from "node:crypto"
import { constants as fsConstants } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { isLocalizableTextFile } from "./repo_mode.mjs"

export const BUNDLED_SKILL_MANIFEST_PATH = fileURLToPath(new URL("./bundled-skill-hashes.json", import.meta.url))

export function hashContent(content) {
  return createHash("sha256").update(content).digest("hex")
}

// Version 3: `surfaces` holds the hashes of the bytes btrain shipped, and
// `localized` the hashes of the same versions after localizeStateText (what
// a local-mode init writes), keyed the same way. A tracked repo matches only
// `surfaces`; a local repo matches both.
export async function readSkillManifest(manifestPath = BUNDLED_SKILL_MANIFEST_PATH) {
  const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"))
  const isMap = (value) => typeof value === "object" && value !== null
  if (manifest?.version !== 3 || !isMap(manifest.surfaces) || !isMap(manifest.localized)) {
    throw new Error(`${manifestPath} is not a version 3 skill manifest`)
  }
  return manifest
}

async function realpathOrNull(target) {
  try {
    return await fs.realpath(target)
  } catch (error) {
    if (error.code === "ENOENT") return null
    throw error
  }
}

async function lstatOrNull(target) {
  try {
    return await fs.lstat(target)
  } catch (error) {
    if (error.code === "ENOENT") return null
    throw error
  }
}

// "missing", "file", or "blocked", from an lstat of each component below the
// skill directory. Any symlink (dangling or not) or non-directory on the way
// blocks the path, so the refresh never writes through a link. lstat never
// follows a link and each parent is checked before its child, so ENOTDIR and
// ELOOP cannot arise here.
async function classifyTarget(skillDir, relative) {
  const parts = relative.split(path.sep)
  let current = skillDir
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part)
    const stats = await lstatOrNull(current)
    if (!stats) return "missing"
    if (index === parts.length - 1) return stats.isFile() ? "file" : "blocked"
    if (!stats.isDirectory()) return "blocked"
  }
  return "blocked"
}

// Every regular file under `dir` (symlinks followed, as init's copy does),
// as a path relative to it.
async function listSourceFiles(dir, relative = "") {
  const files = []
  for (const name of (await fs.readdir(path.join(dir, relative))).sort()) {
    const entryRelative = relative ? path.join(relative, name) : name
    const stats = await fs.stat(path.join(dir, entryRelative))
    if (stats.isDirectory()) files.push(...(await listSourceFiles(dir, entryRelative)))
    else if (stats.isFile()) files.push(entryRelative)
  }
  return files
}

async function expectedContent(sourcePath, transformText) {
  const raw = await fs.readFile(sourcePath)
  return transformText && isLocalizableTextFile(sourcePath) ? Buffer.from(transformText(raw.toString("utf8")), "utf8") : raw
}

function surfaceResult(label, targetDir, skippedReason = "") {
  return { label, targetDir, updated: [], copied: [], customized: [], unchanged: 0, skippedReason }
}

// The whole file is written to a new temporary file beside the target
// first, so a failed write never leaves the target empty or partial (that
// would read as a local edit and block every later refresh). A stock copy is
// then replaced by rename, which swaps the directory entry and never follows
// a link put there after classifyTarget; a new file is hard-linked into
// place, which fails if anything appeared at the path meanwhile.
async function writeFromBundle(targetPath, content, sourcePath, { create }) {
  const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW = 0 } = fsConstants
  const mode = (await fs.stat(sourcePath)).mode & 0o7777
  if (create) await fs.mkdir(path.dirname(targetPath), { recursive: true })
  const temp = path.join(path.dirname(targetPath), `.${path.basename(targetPath)}.btrain-${randomBytes(6).toString("hex")}`)
  try {
    const handle = await fs.open(temp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, mode)
    try {
      await handle.writeFile(content)
      await handle.chmod(mode)
    } finally {
      await handle.close()
    }
    if (create) await fs.link(temp, targetPath)
    else await fs.rename(temp, targetPath)
  } finally {
    await fs.rm(temp, { force: true })
  }
}

async function refreshSurface({ label, sourceDir, targetDir }, { manifest, transformText, skipSkills }) {
  const result = surfaceResult(label, targetDir)
  const sourceReal = await realpathOrNull(sourceDir)
  if (!sourceReal) {
    result.skippedReason = "bundle-missing"
    return result
  }
  const targetReal = await realpathOrNull(targetDir)
  if (!targetReal) return result
  if (targetReal === sourceReal) {
    result.skippedReason = "self"
    return result
  }

  for (const skill of (await fs.readdir(sourceReal)).sort()) {
    if (skill.startsWith(".") || skipSkills.has(skill)) continue
    const skillDir = path.join(targetDir, skill)
    const targetSkillStats = await lstatOrNull(skillDir)
    if (!targetSkillStats) continue
    // A linked skill (or a file under a skill's name) is the repo's own.
    if (!targetSkillStats.isDirectory()) {
      result.customized.push(skillDir)
      continue
    }
    const shipped = manifest.surfaces[label] || {}
    const localized = transformText ? manifest.localized[label] || {} : {}

    for (const relative of await listSourceFiles(path.join(sourceReal, skill))) {
      const sourcePath = path.join(sourceReal, skill, relative)
      const targetPath = path.join(targetDir, skill, relative)
      // The manifest keys paths with "/" whatever the platform.
      const manifestKey = [skill, ...relative.split(path.sep)].join("/")
      const expected = await expectedContent(sourcePath, transformText)
      const kind = await classifyTarget(skillDir, relative)

      if (kind === "blocked") {
        result.customized.push(targetPath)
        continue
      }
      if (kind === "missing") {
        await writeFromBundle(targetPath, expected, sourcePath, { create: true })
        result.copied.push(targetPath)
        continue
      }

      const targetHash = hashContent(await fs.readFile(targetPath))
      if (targetHash === hashContent(expected)) {
        result.unchanged += 1
      } else if (shipped[manifestKey]?.includes(targetHash) || localized[manifestKey]?.includes(targetHash)) {
        await writeFromBundle(targetPath, expected, sourcePath, { create: false })
        result.updated.push(targetPath)
      } else {
        result.customized.push(targetPath)
      }
    }
  }
  return result
}

// The deepest directory that contains every one of `dirs` (absolute paths).
function commonAncestor(dirs) {
  let ancestor = path.dirname(dirs[0])
  while (!dirs.every((dir) => dir.startsWith(ancestor.endsWith(path.sep) ? ancestor : ancestor + path.sep))) {
    ancestor = path.dirname(ancestor)
  }
  return ancestor
}

// Whether a symlink sits on `dir`'s path anywhere below `ancestor` (`dir`
// itself included). Links above the ancestor (macOS /var -> /private/var)
// are shared by every surface and do not count.
async function linkedBelow(ancestor, dir) {
  let current = ancestor
  for (const part of path.relative(ancestor, dir).split(path.sep).filter(Boolean)) {
    current = path.join(current, part)
    if ((await lstatOrNull(current))?.isSymbolicLink()) return true
  }
  return false
}

// `surfaces` is a list of { label, sourceDir, targetDir }; `label` names the
// surface's list in the manifest (".claude/skills", ".agents/skills"). When
// two surfaces resolve to one directory (a repo that links one skills
// directory, or its parent such as .claude, to the other), only one bundle
// refreshes it, so one bundle is never written over the other: the surface
// whose path has no symlink below the surfaces' common ancestor, whatever
// the list order. If every one of them has a link, the first listed
// refreshes it. `skipSkills` names skills the refresh never enters (those
// init's ordinary sync skips: excluded skills and disabled features).
export async function refreshSkillSurfaces({ surfaces, manifest, transformText, skipSkills = [] } = {}) {
  const skip = new Set(skipSkills)
  const ancestor = commonAncestor(surfaces.map((surface) => path.resolve(surface.targetDir)))
  const resolved = []
  for (const surface of surfaces) {
    const targetReal = await realpathOrNull(surface.targetDir)
    const isLink = Boolean(targetReal) && (await linkedBelow(ancestor, path.resolve(surface.targetDir)))
    resolved.push({ surface, targetReal, isLink })
  }
  const owners = new Map()
  for (const entry of resolved) {
    if (!entry.targetReal) continue
    const owner = owners.get(entry.targetReal)
    if (!owner || (owner.isLink && !entry.isLink)) owners.set(entry.targetReal, entry)
  }
  const results = []
  for (const entry of resolved) {
    const { surface, targetReal } = entry
    if (targetReal && owners.get(targetReal) !== entry) {
      results.push(surfaceResult(surface.label, surface.targetDir, "same-directory"))
      continue
    }
    results.push(await refreshSurface(surface, { manifest, transformText, skipSkills: skip }))
  }
  return {
    surfaces: results,
    updated: results.flatMap((surface) => surface.updated),
    copied: results.flatMap((surface) => surface.copied),
    customized: results.flatMap((surface) => surface.customized),
  }
}

const PACKAGE_ROOT = fileURLToPath(new URL("../..", import.meta.url))

// The refresh `btrain init --refresh-skills` runs: both skill surfaces of a
// repo against the bundles and manifest this package ships.
export async function refreshBundledSkills({ skillsPath, agentSkillsPath, transformText, skipSkills } = {}) {
  return refreshSkillSurfaces({
    surfaces: [
      { label: ".claude/skills", sourceDir: path.join(PACKAGE_ROOT, ".claude", "skills"), targetDir: skillsPath },
      { label: ".agents/skills", sourceDir: path.join(PACKAGE_ROOT, ".agents", "skills"), targetDir: agentSkillsPath },
    ],
    manifest: await readSkillManifest(),
    transformText,
    skipSkills,
  })
}
