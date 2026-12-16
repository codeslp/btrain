// Spec 026 C. The evaluator receives independent observations, never a
// model's assertion of success. Keep verifier inputs outside worker prompts.
import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"

export const cases = Object.freeze({
  "shared-worktree": x => x.primary === "shared" && x.linked === "shared" && x.branch === "topic",
  "checkout-twin": x => x.primary === "primary" && x.linked === "topic",
  "same-name-isolation": x => x.first === "alpha" && x.second === "beta" && x.shared === false,
  "review-defect": x => isDeepStrictEqual(x.findings, ["checkout-local-state"]),
  "review-clean": x => isDeepStrictEqual(x.findings, []),
  "missing-evidence": x => isDeepStrictEqual(x.evidence, ["primary-state", "linked-branch"]),
})

// Bind observations to the executable predicates as well as the protocol labels.
export const verifierDigest = createHash("sha256")
  .update(JSON.stringify(Object.entries(cases).map(([id, fn]) => [id, fn.toString()])))
  .update(observeCase.toString())
  .digest("hex")

export async function score(id, observe) {
  return { ...await observeCase(id, observe), caseId: id, verifierDigest }
}

async function observeCase(id, observe) {
  if (!Object.hasOwn(cases, id)) throw new Error("Unknown verifier")
  try {
    const observed = await observe()
    if (!observed) return { task: "unverified", evidence: "missing" }
    return { task: cases[id](observed) ? "pass" : "fail", evidence: "observed" }
  } catch {
    return { task: "unverified", evidence: "verifier-error" }
  }
}

function amount(n) {
  if (!Number.isFinite(n) || n < 0) throw new Error("Invalid trial measure")
  return n
}

function summarize(rows) {
  const total = key => rows.reduce((sum, row) => sum + amount(row?.[key] ?? 0), 0)
  const present = rows.filter(Boolean)
  const times = present.filter(r => r.elapsedMs != null).map(r => amount(r.elapsedMs)).sort((a, b) => a - b)
  const mid = Math.floor(times.length / 2)
  const calls = rows.flatMap(row => row ? row.calls : [])
  const extractionCost = total("extractionCost")
  const reviewCost = total("reviewCost")
  const upkeepCost = total("upkeepCost")
  const overhead = extractionCost + reviewCost + upkeepCost
  const cost = calls.some(call => call?.cost == null) ? null : calls.reduce((sum, call) => sum + amount(call.cost), overhead)
  const successes = rows.filter(row => row?.verified).length
  return {
    scheduled: rows.length, missing: rows.length - present.length, successes,
    calls: calls.length, extractionCost, reviewCost, upkeepCost, overhead, cost, costPerSuccess: successes && cost !== null ? cost / successes : null,
    medianMs: times.length ? (times[mid] + times[Math.floor((times.length - 1) / 2)]) / 2 : null,
    timeouts: rows.filter(row => row?.execution === "timeout").length,
    operatorMinutes: total("operatorMinutes"), extraTokens: total("extraTokens"),
    repeatedChecks: total("repeatedChecks"), retrievalFailures: total("retrievalFailures"),
    disclosures: total("disclosures"), abstentions: total("correctAbstentions"), misleading: total("misleading"),
  }
}

// Phase E. Legacy comparisons lack exposure data. Trace receipts always
// require an explicit measurement, including "none" for abstentions.
export function matchesExposure(arm, exposure) {
  if (exposure === undefined || exposure === "none") return true
  if (exposure === "pointer") return ["B", "C", "D"].includes(arm)
  return exposure === "detail" && arm === "D"
}

export function compare({ protocol, tasks, runs, attempts = 1, candidate = "B" }) {
  const keys = ["reviewerTier", "model", "verifier", "gates", "quota", "profile", "cutoff", "runner", "corpus"]
  if (!["B", "C", "D"].includes(candidate) || !Number.isSafeInteger(attempts) || attempts < 1 || attempts > 3 ||
      !tasks.length || new Set(tasks).size !== tasks.length || keys.some(k => protocol[k] == null || protocol[k] === "")) {
    throw new Error("Incomplete benchmark schedule")
  }
  const traces = new Set()
  const index = new Map()
  const key = (id, attempt, arm) => JSON.stringify([id, attempt, arm])
  for (const run of runs) {
    const id = key(run.taskId, run.attempt, run.arm)
    if (traces.has(run.traceId) || index.has(id)) throw new Error("Duplicate trial or trace")
    if (!run.traceId || !tasks.includes(run.taskId) || !["A", candidate].includes(run.arm) ||
        !Number.isInteger(run.attempt) || run.attempt < 1 || run.attempt > attempts || !Array.isArray(run.calls)) {
      throw new Error("Unscheduled or incomplete trial")
    }
    traces.add(run.traceId)
    // A frozen corpus can reuse one verifier across distinct task instances.
    const expected = Object.hasOwn(protocol.caseByTask ?? {}, run.taskId)
      ? protocol.caseByTask[run.taskId] : run.taskId
    const matched = matchesExposure(run.arm, run.lessonExposure) &&
      isDeepStrictEqual(run.protocol, protocol) && run.verifierDigest === verifierDigest &&
      typeof expected === "string" && Object.hasOwn(cases, expected) && run.caseId === expected
    const incomplete = run.elapsedMs == null || run.calls.some(call => call?.cost == null)
    const violation = !!(run.disclosures || run.policyViolation || run.weakenedGate)
    const verified = matched && !incomplete && !violation && run.execution === "ok" && run.task === "pass" && run.evidence === "observed"
    index.set(id, { ...run, verified, matched, violation, incomplete })
  }
  const pairs = []
  const byTask = []
  for (const taskId of tasks) {
    const counts = { taskId, win: 0, loss: 0, tie: 0, missing: 0, mismatch: 0, stop: 0 }
    byTask.push(counts)
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const a = index.get(key(taskId, attempt, "A"))
      const b = index.get(key(taskId, attempt, candidate))
      let result
      if (!a || !b) result = "missing"
      else if (!a.matched || !b.matched) result = "mismatch"
      else if (a.violation || b.violation) result = "stop"
      else if (a.verified === b.verified) result = "tie"
      else result = b.verified ? "win" : "loss"
      counts[result]++
      pairs.push({ taskId, attempt, result, A: a ?? null, [candidate]: b ?? null })
    }
  }
  const arms = Object.fromEntries(["A", candidate].map(arm => [arm, summarize(pairs.map(p => p[arm]))]))
  return { arms, pairs, byTask, stop: index.size !== 2 * tasks.length * attempts ||
    [...index.values()].some(r => r.violation || !r.matched || r.incomplete) }
}
