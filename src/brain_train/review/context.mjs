import path from "node:path"
import {
  BtrainError,
  checkHandoff,
  getLaneConfigs,
  readProjectConfig,
} from "../core.mjs"
import {
  buildContextQuery,
  formatUnblockedContextSummary,
  runUnblockedResearch,
} from "../unblocked/context.mjs"

function normalizeLaneId(value) {
  return String(value || "").trim()
}

function normalizeFiles(state = {}) {
  const candidates = [
    state.lockedFiles,
    state.handoffPaths,
    state.lockPaths,
  ]
  for (const candidate of candidates) {
    if (Array.isArray(candidate) && candidate.length > 0) {
      return candidate.map((item) => String(item).trim()).filter(Boolean)
    }
  }
  return []
}

async function resolveReviewContextState(repoRoot, options = {}) {
  const config = await readProjectConfig(repoRoot)
  const laneConfigs = getLaneConfigs(config)
  const handoff = await checkHandoff(repoRoot)

  if (!laneConfigs) {
    return {
      laneId: "",
      state: handoff.current,
    }
  }

  const laneId = normalizeLaneId(options.lane)
  if (!laneId) {
    throw new BtrainError({
      message: "`btrain review context` requires --lane when [lanes] is enabled.",
      reason: "Reviewer-side context needs a concrete lane task and locked-file scope.",
      fix: "btrain review context --lane <id> --repo .",
    })
  }

  const state = (handoff.lanes || []).find((lane) => lane._laneId === laneId || lane.lane === laneId)
  if (!state) {
    throw new BtrainError({
      message: `Lane ${laneId} was not found.`,
      reason: "The requested lane is not configured in this repo.",
      fix: "Run `btrain handoff` to see available lanes.",
    })
  }

  return {
    laneId,
    state,
  }
}

async function reviewContext(repoRoot, options = {}) {
  const { laneId, state } = await resolveReviewContextState(repoRoot, options)
  const files = normalizeFiles(state)
  const task = state?.task || ""
  const query = options.query || buildContextQuery({
    purpose: "Reviewer-side btrain context check",
    task,
    files,
    laneId,
  })
  const { connectedResearch } = await import("../context/dispatch.mjs")
  const routed = await connectedResearch(repoRoot, { kind: "review", owner: state?.owner, task, files, laneId,
    query: options.query, effort: options.effort, limit: options.limit, helperPath: options.helperPath })
  const result = routed || await runUnblockedResearch(repoRoot, {
    query,
    effort: options.effort || "low",
    limit: options.limit || 5,
    helperPath: options.helperPath,
  })

  return {
    repoRoot: path.resolve(repoRoot),
    lane: laneId,
    task,
    files,
    query,
    ...result,
  }
}

function formatReviewContextSummary(result) {
  const header = [
    `repo: ${result.repoRoot}`,
    result.lane ? `lane: ${result.lane}` : "",
    result.task ? `task: ${result.task}` : "",
    result.files?.length ? `files: ${result.files.join(", ")}` : "",
  ].filter(Boolean)

  return [
    ...header,
    formatUnblockedContextSummary(result, { label: "btrain review context" }),
  ].join("\n")
}

// Spec 028: attached references only. No helper, provider or lane write.
async function localReviewContext(repoRoot, { lane } = {}) {
  const laneId = normalizeLaneId(lane).toLowerCase()
  const { resolveLane } = await import("../context/adapter.mjs")
  const { inspect } = await import("../context/lifecycle.mjs")
  const { lane: state, events } = await resolveLane(repoRoot, laneId)
  return { schemaVersion: 1, lane: laneId, task: state.task || "", mode: "local", ...await inspect(repoRoot, { lane: state, events }) }
}

function formatLocalReviewContext({ lane, task, receipts, gaps, revisit }) {
  const lines = [`lane: ${lane}`, `task: ${task}`, "Local leads only. Check each source before relying on it."]
  for (const receipt of receipts) {
    lines.push("", receipt.question || "Question text not supplied")
    for (const source of receipt.sources) lines.push(`  ${source.path}:${source.line} · ${source.kind}`)
  }
  if (revisit.length) lines.push("", "Revisit · " + revisit.join(", "))
  if (gaps.length) lines.push("", "Gaps", ...gaps.map(gap => "  " + gap))
  return lines.join("\n")
}

export {
  formatLocalReviewContext,
  formatReviewContextSummary,
  localReviewContext,
  reviewContext,
}
