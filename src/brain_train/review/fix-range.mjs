// Spec 023 FR-11. Inspect immutable commit ids, including intermediate edits
// that disappear in the net diff. A rename counts as deletion plus addition.
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { reviewCode } from "./code-rules.mjs"
import { evaluateFixRules, isTestPath } from "./fix-rules.mjs"

const exec = promisify(execFile)
const sha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

async function git(repoRoot, args) {
  const { stdout } = await exec("git", args, { cwd: repoRoot, maxBuffer: 8 * 1024 * 1024 })
  return stdout
}

export async function descends(repoRoot, base, head) {
  if (!sha.test(base) || !sha.test(head) || base === head) return false
  return (await git(repoRoot, ["merge-base", base, head])).trim() === base
}

async function rangeCommits(repoRoot, base, head) {
  const format = "%H%x00%P%x00%cI%x00%(trailers:key=Btrain-Agent,valueonly,separator=%x00)"
  const log = await git(repoRoot, ["log", "--reverse", "--no-show-signature", "--format=" + format, base + ".." + head])
  const commits = []
  let parent = base
  for (const line of log.trimEnd().split("\n")) {
    const [id, parents, committedAt, trailerAgent, duplicate] = line.split("\0")
    if (!sha.test(id) || parents !== parent) throw new Error("The fix must be a linear series of commits on the reviewed head.")
    if (duplicate !== undefined) throw new Error("Each fix commit must have exactly one Btrain-Agent trailer.")
    commits.push({ id, committedAt, trailerAgent })
    parent = id
  }
  if (parent !== head) throw new Error("The fix range does not reach the lane head.")
  return commits
}

async function measureChanges(repoRoot, commits) {
  const files = new Set()
  let changedLines = 0
  let testLinesRemovedOrChanged = 0
  for (const { id } of commits) {
    const stats = await git(repoRoot, ["diff", "--no-renames", "--numstat", "-z", id + "^", id, "--"])
    for (const row of stats.split("\0")) {
      if (!row) continue
      const match = /^(\d+)\t(\d+)\t(.+)$/u.exec(row)
      if (!match || match[3].trim() !== match[3] || match[3].includes("\uFFFD")) {
        throw new Error("Cannot verify the file paths or line count for this fix. Use request-changes.")
      }
      const [, added, removed, file] = match
      files.add(file)
      changedLines += Number(added) + Number(removed)
      if (isTestPath(file)) testLinesRemovedOrChanged += Number(removed)
    }
  }
  return { files: [...files], changedLines, testLinesRemovedOrChanged }
}

export async function verifyFixRange(repoRoot, { attempt, fixHead, lockedFiles, limits, round }) {
  const fixBase = attempt.head
  if (!await descends(repoRoot, fixBase, fixHead)) throw new Error("Commit the fix on top of the reviewed head.")
  const commits = await rangeCommits(repoRoot, fixBase, fixHead)
  const changes = await measureChanges(repoRoot, commits)
  if (!changes.files.length) throw new Error("A reviewer fix must change a locked file.")
  // Every commit is pushed. Check each parent edge and keep the net
  // comparison for findings that depend on the combined change.
  let weakenedTestFindings = 0
  const comparisons = commits.map(({ id }, i) => ({ base: commits[i - 1]?.id ?? fixBase, head: id }))
  if (commits.length > 1) comparisons.push({ base: fixBase, head: fixHead })
  for (const comparison of comparisons) {
    const { violations } = await reviewCode(repoRoot, comparison)
    for (const finding of violations) {
      if (finding.severity !== "hard") continue
      if (["hardcoded-secret", "cors-wildcard"].includes(finding.rule)) {
        throw new Error("Reviewer fix rejected by " + finding.rule + " at " + comparison.head + ". Use request-changes.")
      }
      weakenedTestFindings++
    }
  }
  const result = evaluateFixRules({
    attempt, tier: attempt.tier, fixesEnabled: limits.enabled, fixBase, fixHeadDescendsFromBase: true,
    commits, ...changes, lockedFiles, limits, round, weakenedTestFindings,
  })
  if (!result.ok) throw new Error(result.failures.map(failure => failure.message).join("\n"))
  return {
    fixBase, fixHead, round, commits: commits.map(commit => commit.id),
    files: changes.files, changedLines: changes.changedLines,
  }
}

// A dropped confirmation write must never let the fixer approve the range.
export async function rejectOwnUnconfirmedFix(repoRoot, events, head, actor) {
  const pending = new Map()
  for (const event of events) {
    if (event.type === "claim") pending.clear()
    if (event.type === "fix-applied" && event.actor === actor) {
      for (const id of event.details?.commits || []) pending.set(id, event)
    }
    if (event.type === "fix-confirmed") {
      for (const id of event.details?.confirmedCommits || []) {
        const applied = pending.get(id)
        if (applied && event.actor === applied.before?.owner && event.actor !== actor
            && applied.details.attemptId === event.details.attemptId && applied.details.fixHead === event.details.fixHead) {
          pending.delete(id)
        }
      }
    }
  }
  for (const id of pending.keys()) {
    if (!head || head === id || await descends(repoRoot, id, head)) {
      throw new Error("The lane head contains your unconfirmed fix. Ask the owner to confirm or amend it.")
    }
  }
}
