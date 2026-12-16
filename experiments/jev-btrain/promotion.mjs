// FR-10 offline consistency check. The caller verifies the human approvals,
// benchmark gates and independent preregistration receipts at their source.
// This module never promotes a family or reads a live configuration.
import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { evaluationPinsFor } from "../../src/brain_train/jev/manifest.mjs"

const families = new Set(["pr-signal", "handoff-evidence", "verification-planner", "repository-rules",
  "end-of-turn-rules", "review-risk", "dispatch-context", "transcript-context",
  "eligible-routing", "memory-invalidation", "history-relevance"])
const count = value => Number.isSafeInteger(value) && value >= 0
const rate = value => Number.isFinite(value) && value >= 0 && value <= 1
const ref = value => typeof value === "string" && value.trim() !== "" && value.length <= 256
const hash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value)

export function evidenceHash(record) {
  return createHash("sha256").update(JSON.stringify(record)).digest("hex")
}

function checkEvaluation(run, trusted) {
  const pins = evaluationPinsFor(run.pins)
  if (!families.has(pins.family) || !hash(pins.policyHash) || !isDeepStrictEqual(pins, evaluationPinsFor(trusted.pins)) ||
      !ref(run.repository) || run.repository !== trusted.repository || !ref(run.id) || !ref(run.benchmark) ||
      !hash(run.datasetHash) || !hash(run.metricsHash) || run.provenance !== "real" ||
      run.split !== "test" || run.familyGate !== "passed") throw Error("Missing or mismatched evaluation evidence")
  const { decisions, eligible, attempted, failures } = run
  if (![decisions, eligible, attempted, failures].every(count) || !eligible || !attempted ||
      decisions > eligible || decisions > attempted - failures ||
      failures / attempted >= 0.01 || (pins.family !== "pr-signal" && decisions / eligible < 0.8)) {
    throw Error("Invalid offline decision coverage or failure rate")
  }
}

// Compare the JSON decimal values without an epsilon that could admit a
// smaller gain. The smallest positive Number is 5e-324.
function units(rate) {
  const [coefficient, exponent = "0"] = String(rate).split("e")
  const [whole, fraction = ""] = coefficient.split(".")
  return BigInt(whole + fraction) * 10n ** BigInt(324 + Number(exponent) - fraction.length)
}

function checkShadow(plan, run, family) {
  const { days, minimumCases, minimumGain, maxHarm, maxFailureRate } = plan
  if (!ref(plan.id) || !ref(plan.privacyApproval) || !count(days) || days < (family === "pr-signal" ? 14 : 7) ||
      !count(minimumCases) || minimumCases < 30 || !rate(minimumGain) || minimumGain <= 0 ||
      !count(maxHarm) || !rate(maxFailureRate)) throw Error("Invalid preregistration")
  const { eligible, attempted, failures, harm, candidate, baseline } = run
  if (!ref(run.id) || run.provenance !== "live" || run.continuous !== true || run.verdict !== "pass" ||
      !ref(run.adjudication) || run.end - run.start < days * 86400000 ||
      ![eligible, attempted, failures, harm].every(count) || eligible < minimumCases || attempted < eligible ||
      failures > attempted || failures / attempted > maxFailureRate || harm > eligible || harm > maxHarm ||
      !rate(candidate) || !rate(baseline) || units(candidate) - units(baseline) < units(minimumGain)) {
    throw Error("Incomplete or unsuccessful shadow run")
  }
}

export function inspectPromotion({ version, evaluation, registration, shadow, approval }, trusted) {
  if (version !== 1 || registration.evaluationHash !== evidenceHash(evaluation) ||
      shadow.registrationHash !== evidenceHash(registration) || shadow.registrationHash !== trusted.registrationHash ||
      approval.shadowHash !== evidenceHash(shadow) || trusted.approvalHash !== evidenceHash(approval)) {
    throw Error("Broken promotion evidence chain")
  }
  const times = [evaluation.completed, registration.at, shadow.start, shadow.end, approval.at, trusted.now]
  if (!times.every(count) || times.some((at, i) => i > 0 && at < times[i - 1]) || registration.at === shadow.start) {
    throw Error("Invalid rollout chronology")
  }
  checkEvaluation(evaluation, trusted)
  checkShadow(registration, shadow, evaluation.pins.family)
  if (!ref(approval.approver) || !ref(approval.action) || !ref(approval.trigger) ||
      !["assist", "advisory"].includes(approval.mode) || !["off", "shadow"].includes(approval.rollback)) {
    throw Error("Missing sign-off or rollback")
  }
  return { consistent: true, promotionAllowed: false, eligible: shadow.eligible,
    gain: Number(`${units(shadow.candidate) - units(shadow.baseline)}e-324`), failureRate: shadow.failures / shadow.attempted, harm: shadow.harm }
}
