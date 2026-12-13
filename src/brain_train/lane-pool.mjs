import fs from "node:fs/promises"
import path from "node:path"
import { resolveStateRoot } from "./worktree.mjs"

// State lives in the primary checkout even when commands run in worktrees.
export function overflowArchivePath(id) {
  return `.btrain/history/overflow-${id}.md`
}

async function entryAt(file) {
  try {
    return await fs.lstat(file)
  } catch (error) {
    if (error.code === "ENOENT") return null
    throw error
  }
}

// Only discover managed filenames. Even a non-file at the active path rules
// out restoring that ID. History remains outside the live handoff directory.
export async function discoverArchives(historyDir, entries) {
  if (!(await entryAt(historyDir))?.isDirectory()) return []
  const live = new Set(entries.map(entry => entry.name.toLowerCase()))
  const archives = await fs.readdir(historyDir, { withFileTypes: true })
  return archives.flatMap(entry => {
    const id = /^overflow-([a-z]+)\.md$/.exec(entry.name)?.[1]
    return id && entry.isFile() && !live.has(`handoff_overflow_${id}.md`) ? [id] : []
  })
}

// Both representations must agree. A stale snapshot, missing events or an
// unfinished review stays in the live roster even after long inactivity.
async function completedPacket(repoRoot, config, id, file, io) {
  if (!(await entryAt(file))?.isFile()) return false
  const packet = io.parseCurrentSection(await fs.readFile(file, "utf8"))
  const events = await io.readWorkflowEvents(repoRoot, config, id)
  const last = io.getLatestStateSnapshotEvent(events)
  if (packet.status !== "resolved" || packet.lockedFiles?.length || !packet.lastUpdated
    || last?.after.lastUpdated !== packet.lastUpdated) return false
  // Metadata may have changed after completion. Require a real resolve in
  // this uninterrupted run of resolved, unlocked snapshots.
  for (let i = events.length - 1; i >= 0; i--) {
    const { type, after } = events[i]
    if (!after) continue
    if (after.status !== "resolved" || after.lockedFiles?.length) return false
    if (type === "resolve") return true
  }
  return false
}

export async function reusableArchive(repoRoot, config, ids, occupied, pending, io) {
  for (const id of ids) {
    if (occupied.has(id) || pending.has(id)) continue
    const file = path.resolve(resolveStateRoot(repoRoot), overflowArchivePath(id))
    try {
      if (await completedPacket(repoRoot, config, id, file, io)) return { id, file }
    } catch {
      // One unreadable archive must not block allocation of a fresh slot.
    }
  }
  return null
}

export async function moveOverflow(from, to) {
  // The claim and registry locks serialize both directions. Never replace
  // another file, directory or dangling link.
  if (await entryAt(to) || !(await entryAt(from))?.isFile()) {
    throw new Error("Expected a regular overflow packet and an unused destination")
  }
  await fs.rename(from, to)
}

// Callers hold claims.lock. The normal registry -> overrides -> packet order
// keeps an in-flight claim, override or packet update from racing retirement.
export async function archiveOverflow(repoRoot, config, ids, onEvent, io) {
  if (!ids.length || !config?.overflowLaneIds?.length) return
  const root = resolveStateRoot(repoRoot)
  const configured = io.getLaneConfigs(config, { configuredOnly: true })
  const reserved = new Set(configured.map(lane => lane.id))
  const paths = new Set(configured.map(lane => path.resolve(root, lane.handoffPath)))
  const { historyDir, locksPath, overridesDir } = io.getRepoPaths(repoRoot)
  const live = new Map(io.getLaneConfigs(config).map(lane => [lane.id, path.resolve(root, lane.handoffPath)]))
  const archiveOne = async (id) => {
    const file = live.get(id)
    const archived = path.resolve(root, overflowArchivePath(id))
    if (!file || reserved.has(id) || paths.has(file) || paths.has(archived)) return
    await io.withFileLock(`${file}.lock`, async () => {
      if (!await completedPacket(repoRoot, config, id, file, io)) return
      await fs.mkdir(historyDir, { recursive: true })
      if (!(await fs.lstat(historyDir)).isDirectory()) return
      await moveOverflow(file, archived)
    })
  }

  for (const id of ids) {
    if (!config.overflowLaneIds.includes(id)) continue
    try {
      await io.withFileLock(`${locksPath}.lock`, async () => {
        if ((await io.listLocks(repoRoot)).some(lock => lock.lane === id)) return
        await io.withFileLock(`${overridesDir}.lock`, async () => {
          if ((await io.listActiveOverrides(repoRoot)).some(record => record.laneId === id)) return
          await archiveOne(id)
        })
      })
    } catch (error) {
      // Housekeeping must not turn successful publication into a failure.
      onEvent?.(`warning: kept overflow lane ${id}: ${error.message}`)
    }
  }
}

// Presentation only. Hash the complete roster and keep lock discrepancies,
// override targets and unfinished tasks visible regardless of age.
export function laneOverview(lanes, overrides, config) {
  const protectedIds = new Set(overrides.map(record => record.laneId))
  const shown = []
  const counts = { idle: 0, resolved: 0 }
  for (const lane of lanes) {
    if (lane.lockState === "clear" && !protectedIds.has(lane._laneId)
      && (lane.status === "idle" || lane.status === "resolved")) {
      counts[lane.status]++
    } else {
      shown.push(lane)
    }
  }
  const archived = config.archivedOverflowIds?.length || 0
  const summary = counts.idle || counts.resolved || archived
    ? `Lane pool: ${counts.idle} idle, ${counts.resolved} resolved, ${archived} archived. Use --all for details.`
    : ""
  return { shown, summary }
}
