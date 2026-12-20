// Spec 021. Offline measurement only. The trusted host owns the frozen labels,
// source permissions, independent reviewers and two local model adapters.
import { createHash } from "node:crypto"
import { validCodeRevision } from "../../src/brain_train/jev/manifest.mjs"
import { boundedString, readFrozenRecord, stringList } from "../../src/brain_train/jev/frozen-record.mjs"
import { handoffFamily, inspectHandoff } from "../../src/brain_train/jev/handoff.mjs"
import { mandatoryVerificationChecks, planVerification, verificationFamily, VERIFICATION_CATALOG } from "../../src/brain_train/jev/verification.mjs"

const hash = text => createHash("sha256").update(text).digest("hex")
const ratio = (n, d) => d ? n / d : null
const count = (items, predicate) => items.filter(predicate).length
function sum(values) {
  const total = values.reduce((a, b) => a + b, 0)
  if (!Number.isFinite(total)) throw new Error("Invalid measurement total")
  return total
}

function prepare(data) {
  const handoff = data.family === "G4"
  const family = handoff ? handoffFamily : verificationFamily
  if (!["G4", "G5"].includes(data.family) || data.policyHash !== family.policyHash ||
      !validCodeRevision(data.codeRevision) || !stringList(data.models, 2) || data.models.length !== 2 ||
      !Array.isArray(data.cases) || !data.cases.length) throw new Error("Invalid experiment pins")

  const labels = handoff ? Object.keys(family.policyConfig.checks) : VERIFICATION_CATALOG
  const ids = new Set()
  const refs = new Set()
  const hashes = new Set()
  const rows = data.cases.map(({ source, sourceProof, split, origin, expected, minutes, placeholderFailed }) => {
    const { record, candidateSource, proof } = readFrozenRecord({ source, sourceProof, mode: "offline" })
    const digest = proof.sources[0].sourceHash
    if (ids.has(source.id) || refs.has(source.sourceRef) || hashes.has(digest)) throw new Error("Duplicate evidence")
    ids.add(source.id)
    refs.add(source.sourceRef)
    hashes.add(digest)
    const control = split === "control"
    if (!["test", "control"].includes(split) || !["real", "synthetic"].includes(origin) ||
        !stringList(expected) || !expected.every(label => labels.includes(label)) ||
        (control && (!handoff || !expected.length))) throw new Error("Invalid case labels")
    if (handoff) {
      if (!control && (typeof placeholderFailed !== "boolean" || !Array.isArray(minutes) ||
          minutes.length !== 3 || !minutes.every(n => Number.isFinite(n) && n >= 0))) {
        throw new Error("Missing paired handoff observations")
      }
      return { origin, control, expected, minutes, placeholderFailed, source, sourceProof: proof }
    }
    const { changedPaths, contractTags } = record
    if (!Array.isArray(contractTags) || !contractTags.every(tag => family.policyConfig.contractTags.includes(tag)) ||
        !Array.isArray(changedPaths) || !changedPaths.every(path => boundedString(path))) throw new Error("Invalid change")
    const change = { ...candidateSource, changedPaths, contractTags }
    return { origin, control, expected, change, sourceProof: proof, mandatory: mandatoryVerificationChecks(change) }
  })
  const cases = rows.filter(row => !row.control)
  if (!cases.length || new Set(cases.map(row => row.origin)).size !== 1) throw new Error("Use separate real and synthetic test sets")
  return { cases, controls: rows.filter(row => row.control), handoff }
}

function callMetrics(results) {
  const traces = results.flatMap(result => result.traces)
  const calls = traces.filter(trace => trace.attemptedCall)
  const providerFailures = count(calls, t => t.failureClass === "provider")
  const shapeFailures = count(calls, t => t.failureClass === "response-shape")
  const failures = providerFailures + shapeFailures
  const eligible = count(results, r => r.traces.some(t => t.reason !== "ineligible"))
  const actionable = count(results, r => r.traces.some(t => t.outcome === "decision"))
  return {
    eligible, actionable, coverage: ratio(actionable, eligible),
    calls: calls.length, skipped: traces.length - calls.length,
    abstentions: count(calls, t => t.outcome === "abstain"),
    failures, providerFailures, shapeFailures, failureRate: ratio(failures, calls.length),
    cost: calls.every(t => Number.isFinite(t.cost)) ? sum(calls.map(t => t.cost)) : null,
    latencyMs: sum(calls.map(t => t.latencyMs)),
  }
}

async function evaluate(row, options) {
  const { sourceProof, expected } = row
  if (row.change) {
    const result = await planVerification({ ...options, change: row.change, sourceProof })
    return { traces: result.traces, suggestions: result.suggested, found: result.checks,
      mandatoryOmissions: count(row.mandatory, check => !result.checks.includes(check)) }
  }
  const result = await inspectHandoff({ ...options, source: row.source, sourceProof })
  if (!result.traces.length) throw new Error("Invalid packet")
  const found = result.warnings.map(w => w.check)
  return { traces: result.traces, found, suggestions: found, missed: expected.some(check => !found.includes(check)) }
}

export async function compareEvidence({ json, digest, providers }) {
  if (typeof json !== "string" || hash(json) !== digest) throw new Error("Changed experiment")
  let data
  try { data = JSON.parse(json) } catch { throw new Error("Invalid experiment JSON") }
  const { cases, controls, handoff } = prepare(data)
  if (!Array.isArray(providers) || providers.length !== 2) throw new Error("Expected two local adapters")
  const adapters = Array.from(providers, p => {
    if (p?.localOnly !== true || typeof p.decide !== "function") throw new Error("Expected local adapter")
    return { localOnly: true, decide: p.decide.bind(p) }
  })
  const positives = cases.filter(row => row.expected.length)
  const required = sum(cases.map(row => row.expected.length))
  const minutes = i => sum(cases.map(row => row.minutes[i])) / cases.length
  const baseline = handoff ? {
    packetRecall: ratio(count(positives, row => row.placeholderFailed), positives.length),
    packetPrecision: ratio(count(positives, row => row.placeholderFailed), count(cases, row => row.placeholderFailed)),
    minutesPerPacket: minutes(0),
  } : { recall: ratio(sum(cases.map(row => count(row.expected, label => row.mandatory.includes(label)))), required) }

  const arms = []
  for (const [index, provider] of adapters.entries()) {
    const modelPin = data.models[index]
    const options = { provider, modelPin, codeRevision: data.codeRevision, mode: "offline" }
    const results = []
    for (const row of cases) results.push(await evaluate(row, options))
    const hits = key => sum(results.map((result, i) => count(result[key], label => cases[i].expected.includes(label))))
    const recall = ratio(hits("found"), required)
    const precision = ratio(hits("suggestions"), sum(results.map(result => result.suggestions.length)))
    const arm = { modelHash: hash(modelPin), ...callMetrics(results), recall, precision }
    if (handoff) {
      arm.minutesPerPacket = minutes(index + 1)
      const detected = count(results, (result, i) => cases[i].expected.length && result.found.length)
      arm.packetRecall = ratio(detected, positives.length)
      arm.packetPrecision = ratio(detected, count(results, r => r.found.length))
      arm.missedControls = controls.length ? 0 : null
      for (const control of controls) if ((await evaluate(control, options)).missed) arm.missedControls++
    } else {
      arm.mandatoryOmissions = sum(results.map(result => result.mandatoryOmissions))
      arm.gainPoints = required ? 100 * (recall - baseline.recall) : null
    }
    arms.push(arm)
  }
  return { digest, family: data.family, policyHash: data.policyHash, codeRevision: data.codeRevision,
    cases: cases.length, realCases: count(cases, row => row.origin === "real"), positiveCases: positives.length,
    controls: controls.length, baseline, arms, gateReady: false }
}
