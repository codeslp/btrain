import { git } from "./git.mjs"

const window = 200
const sweep = 50

// Joint commits describe habit only. They never establish a dependency.
// The caller decides which paths may be shown and reports shallow history.
export async function cochange({ root, seeds, cutoff, usable }, limit, gaps) {
  let raw
  try {
    raw = await git(root, ["log", "-" + window, "--no-merges", "--name-status", "-M", "-z", "--no-ext-diff", "--no-textconv",
      "--no-show-signature", "--format=%x01%H", cutoff, "--"], limit)
  } catch {
    gaps.add("Co-change history unavailable")
    return []
  }
  const wanted = new Set(seeds)
  const current = new Map()
  const now = path => current.get(path) ?? path
  const totals = new Map(), joint = new Map()
  // Newest first, so an older name maps onto the name it later received.
  for (const entry of raw.split("\x01").slice(1)) {
    const fields = entry.split("\0").map(x => x.replace(/^\n+/, "")).slice(1).filter(Boolean)
    const paths = [], moves = []
    for (let i = 0; i < fields.length;) {
      if (/^[RC]\d/.test(fields[i])) {
        if (fields[i][0] === "R") moves.push([fields[i + 1], now(fields[i + 2])])
        paths.push(now(fields[i + 2]))
        i += 3
      } else { paths.push(now(fields[i + 1])); i += 2 }
    }
    for (const [from, to] of moves) current.set(from, to)
    const kept = [...new Set(paths)]
    if (paths.length > sweep) continue
    for (const seed of kept.filter(p => wanted.has(p))) {
      totals.set(seed, (totals.get(seed) ?? 0) + 1)
      for (const path of kept) {
        if (wanted.has(path) || !usable(path)) continue
        const key = seed + "\0" + path
        joint.set(key, (joint.get(key) ?? 0) + 1)
      }
    }
  }
  const best = new Map()
  for (const [key, count] of joint) {
    if (count < 2) continue
    const [seed, path] = key.split("\0")
    const row = { path, seed, joint: count, commits: totals.get(seed) }
    const old = best.get(path)
    if (!old || row.joint / row.commits > old.joint / old.commits) best.set(path, row)
  }
  return [...best.values()].sort((a, b) => b.joint / b.commits - a.joint / a.commits || (a.path < b.path ? -1 : 1)).slice(0, 3)
}
