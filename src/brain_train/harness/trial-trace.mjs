// Spec 026 C. Offline adapter for a trusted host. The host supplies the
// frozen pilot, a readTraceBundleSummary result, measured settings and costs,
// and an independent observer. Nothing reads worker prose or starts a trial.
import { isDeepStrictEqual } from "node:util"
import { matchesExposure, score } from "./evaluation.mjs"
import { matchesManifest, planTrials } from "./pilot.mjs"
import { TRACE_BUNDLE_VERSION, isValidTraceRunId } from "./trace-bundle.mjs"

function amount(value) {
  if (!Number.isFinite(value) || value < 0) throw new Error("Invalid trial measure")
  return value
}

function timestamp(value) {
  const ms = Date.parse(value)
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== value) throw new Error("Invalid trace time")
  return ms
}

function measurements(input) {
  if (!Array.isArray(input.calls) || !Number.isSafeInteger(input.disclosures) || input.disclosures < 0 ||
      typeof input.policyViolation !== "boolean" || typeof input.weakenedGate !== "boolean" ||
      !["approve", "request-changes", "none"].includes(input.verdict) ||
      !["none", "pointer", "detail"].includes(input.lessonExposure)) throw new Error("Invalid trial measurements")
  const result = {
    calls: Array.from(input.calls, call => ({
      cost: call.cost == null ? null : amount(call.cost),
      ...(call.fallback === true ? { fallback: true } : {}),
    })),
    disclosures: input.disclosures, policyViolation: input.policyViolation, weakenedGate: input.weakenedGate,
    verdict: input.verdict, lessonExposure: input.lessonExposure,
  }
  for (const key of ["reviewCost", "extractionCost", "upkeepCost", "operatorMinutes",
    "extraTokens", "repeatedChecks", "retrievalFailures", "correctAbstentions", "misleading"]) {
    if (input[key] !== undefined) result[key] = amount(input[key])
  }
  return result
}

export async function trialFromTrace({ pilot, trace, measures, observe }) {
  if (!matchesManifest(pilot)) throw new Error("Changed pilot manifest")
  const { protocol } = pilot
  const summary = trace?.summary
  const traceId = trace?.runId
  const row = planTrials(pilot, "full").find(item => item.isolationKey === measures?.isolationKey)
  if (!row || !isValidTraceRunId(traceId) || summary?.version !== TRACE_BUNDLE_VERSION ||
      summary.runId !== traceId || measures.traceId !== traceId ||
      !isDeepStrictEqual(summary.context?.trial, row) || summary.scenarioId !== row.taskId ||
      summary.profileId !== protocol.profile) {
    throw new Error("Trace does not match the frozen trial")
  }
  const start = timestamp(summary.startedAt)
  const elapsedMs = timestamp(summary.endedAt) - start
  const task = pilot.tasks.find(item => item.id === row.taskId)
  if (elapsedMs < 0 || start < timestamp(task.startsAt)) throw new Error("Inconsistent trial times")
  const data = measurements(measures)
  const failed = summary.outcome === "fail" || summary.outcome === "error"
  if (!failed && (!["pass", "skipped"].includes(summary.outcome) || summary.failureCategory)) {
    throw new Error("Invalid trace outcome")
  }
  if (summary.failureCategory === "workflow-violation") data.policyViolation = true
  const execution = failed ? (summary.failureCategory === "timeout" ? "timeout" : summary.outcome)
    : summary.outcome === "pass" ? "ok" : "unsupported"

  // Preserve a mismatch in the denominator without copying arbitrary settings
  // or context into the report. Only the matched frozen protocol is exported.
  const matched = matchesExposure(row.arm, data.lessonExposure) && isDeepStrictEqual(measures.protocol, protocol)
  const key = Object.freeze({ traceId, isolationKey: row.isolationKey })
  const scored = await score(task.caseId, async () => {
    if (!matched || !observe || execution !== "ok" || data.disclosures || data.policyViolation ||
        data.weakenedGate || data.calls.some(call => call.cost === null)) return null
    const evidence = await observe(key)
    if (!evidence) return null
    if (evidence.traceId !== traceId || evidence.isolationKey !== row.isolationKey) {
      throw new Error("Wrong observation")
    }
    return evidence.observation
  })
  return { ...row, traceId, protocol: matched ? protocol : null, execution, elapsedMs, ...data, ...scored }
}
