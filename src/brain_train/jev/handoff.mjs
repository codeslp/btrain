// Spec 021 G4. Offline only until the independent cohort and privacy gates
// pass. A warning points to slices in a frozen packet, never provider prose.
import { createDecisionFamily, createDecisionRun, decideCandidate } from "./decision.mjs"
import { boundedString, frozenRecordRules, readFrozenRecord } from "./frozen-record.mjs"

const checks = {
  "changed-surface": ["task", "claim", "changed"],
  // A passing allowed-path check cannot show that a forbidden path was rejected.
  "verification-support": ["task", "claim", "verification", "output"],
  "failure-disclosure": ["output", "gaps"],
  "actionable-review": ["task", "changed", "asks"],
}

// Project only supplied evidence before the offline caller freezes the source.
// This step grants no provenance. inspectHandoff still requires a separate proof.
export function serializeHandoffEvidence(packet) {
  const record = Object.create(null)
  for (const key of new Set(Object.values(checks).flat())) {
    const value = Object.getOwnPropertyDescriptor(packet, key)?.value
    if (!boundedString(value, 3072)) throw new Error("Missing or invalid handoff field: " + key)
    record[key] = value
  }
  const content = JSON.stringify(record)
  if (!boundedString(content, 128 * 1024)) throw new Error("Handoff evidence exceeds the source limit")
  return content
}

export const handoffFamily = createDecisionFamily({
  id: "handoff-evidence", questionVersion: "2", policyVersion: "2",
  policyConfig: { checks, frozenRecordRules },
  choices: ["mismatch", "supported", "uncertain"], privacyClass: "private",
  allowedActions: ["handoff:warn"], threshold: 0.85, timeoutMs: 250,
  maxCalls: 4, maxInputBytes: 12 * 1024,
  inputBuilder: ({ check, slices }) => ({ check, slices }),
  actionPolicy: choice => choice === "mismatch" ? "handoff:warn" : null,
  fallback: baseline => baseline,
})

export async function inspectHandoff({ source, sourceProof, provider, mode = "off", modelPin, codeRevision } = {}) {
  const warnings = []
  const traces = []
  if (mode !== "offline") return { warnings, traces, reason: "disabled" }
  let frozen
  try {
    frozen = readFrozenRecord({ source, sourceProof, mode })
  } catch {
    return { warnings, traces, reason: "invalid-source" }
  }
  const { record, candidateSource, proof } = frozen
  const family = handoffFamily
  const run = createDecisionRun(family)
  for (const [check, fields] of Object.entries(checks)) {
    const eligible = fields.every(k => boundedString(record[k], 3072))
    const slices = eligible ? Object.fromEntries(fields.map(k => [k, record[k]])) : {}
    const trace = await decideCandidate({
      family, run, provider, mode, modelPin, codeRevision, sourceProof: proof,
      candidate: { ...candidateSource, check, slices, eligible, baseline: "uncertain",
        privacyClass: "private", callIndex: traces.length },
    })
    traces.push(trace)
    if (trace.outcome === "decision" && trace.suggestedAction === "handoff:warn") {
      warnings.push({ kind: "possible-mismatch", check, fields: [...fields],
        sourceId: candidateSource.sourceId, sourceRef: candidateSource.sourceRefs[0] })
    }
  }
  return { warnings, traces }
}
