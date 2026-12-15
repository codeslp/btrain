// Spec 026 E. Offline planning only. No provider, approval or profile writes.
import { isDeepStrictEqual } from "node:util"
import { createHash } from "node:crypto"
import { cases, verifierDigest } from "./evaluation.mjs"

const groups = ["useful", "irrelevant", "misleading"]
const label = value => typeof value === "string" && value.trim().length > 0
const timestamp = value => typeof value === "string" && Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value

function fingerprint(protocol, tasks) {
  return createHash("sha256").update(JSON.stringify({ protocol, tasks })).digest("hex")
}

export function freezePilot(input) {
  if (!Array.isArray(input?.tasks)) throw new Error("Missing held-out tasks")
  const protocol = {}
  for (const field of ["corpus", "library", "profile", "model", "reviewerTier", "rubric",
    "verifier", "runner", "quota", "gates", "scorer", "cutoff"]) {
    if (!label(input[field])) throw new Error("Missing protocol field: " + field)
    protocol[field] = input[field]
  }
  if (!timestamp(protocol.cutoff) || !Number.isSafeInteger(input.ceilingMicros) || input.ceilingMicros <= 0) {
    throw new Error("Invalid cutoff or ceiling")
  }
  protocol.ceilingMicros = input.ceilingMicros
  const tasks = input.tasks.map(({ id, group, startsAt, evidence, caseId, revision, files, tools, fixtureHash }) => {
    const scope = values => Array.isArray(values) && values.every(label) && new Set(values).size === values.length
    if (!label(revision) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision) ||
        !label(fixtureHash) || !/^[a-f0-9]{64}$/.test(fixtureHash) || !scope(files) || !scope(tools)) {
      throw new Error("Invalid fixture revision, digest or scope")
    }
    if (!label(caseId) || !Object.hasOwn(cases, caseId)) throw new Error("Unknown pilot case")
    if (!label(id) || !timestamp(startsAt) || startsAt < protocol.cutoff || !Array.isArray(evidence)) {
      throw new Error("Invalid held-out task")
    }
    // Only direct, pre-cutoff evidence. Never import generated summaries or solutions.
    const sources = evidence.map(({ digest, availableAt, kind }) => {
      if (kind !== "source" || !timestamp(availableAt) || availableAt >= protocol.cutoff ||
          typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) throw new Error("Ineligible evidence")
      return Object.freeze({ digest, availableAt })
    })
    return Object.freeze({ id, group, caseId, startsAt, revision, fixtureHash,
      files: Object.freeze([...files]), tools: Object.freeze([...tools]), sources: Object.freeze(sources) })
  })
  if (tasks.length !== 12 || new Set(tasks.map(t => t.id)).size !== 12 ||
      groups.some(g => tasks.filter(t => t.group === g).length !== 4)) throw new Error("Unbalanced corpus")
  protocol.caseByTask = Object.freeze(Object.fromEntries(tasks.map(t => [t.id, t.caseId])))
  protocol.verifierDigest = verifierDigest
  protocol.manifest = fingerprint(protocol, tasks)
  return Object.freeze({ protocol: Object.freeze(protocol), tasks: Object.freeze(tasks) })
}

// The first 24 rows are an exact prefix. A changed manifest changes every isolation key.
export function planTrials({ tasks, protocol }, stage = "screen") {
  if (!["screen", "full"].includes(stage)) throw new Error("Unknown stage")
  const rows = []
  for (let attempt = 1; attempt <= (stage === "screen" ? 1 : 3); attempt++) {
    for (const pair of stage === "screen" ? ["AB"] : ["AB", "CD"]) {
      tasks.forEach(({ id }, index) => {
        const arms = [...pair]
        if ((index + attempt) % 2 === 0) arms.reverse()
        for (const arm of arms) {
          rows.push({ taskId: id, attempt, arm, isolationKey: protocol.manifest + "-" + rows.length })
        }
      })
    }
  }
  return rows
}

// Preserve the decimal USD values supplied by the evaluator, including
// sub-micro charges. Scale both amounts and the ceiling to one integer unit.
function scaledCosts(a, b, ceilingMicros) {
  const parts = [a, b].map(cost => {
    const [mantissa, exponent = "0"] = String(cost).split("e")
    const [whole, fraction = ""] = mantissa.split(".")
    return { digits: BigInt(whole + fraction), places: fraction.length - Number(exponent) }
  })
  const scale = Math.max(6, ...parts.map(p => p.places))
  const units = parts.map(p => p.digits * 10n ** BigInt(scale - p.places))
  return [...units, BigInt(ceilingMicros) * 10n ** BigInt(scale - 6)]
}

// Consume the independent evaluator's A/B report. Eligibility is advisory only.
// The owner still decides whether to advance. No path here promotes a profile.
export function assessScreen({ protocol, tasks }, report, dispositions = new Map()) {
  const hold = reason => ({ eligible: false, reason })
  const { manifest, ...controls } = protocol
  if (protocol.verifierDigest !== verifierDigest || !Array.isArray(tasks) || tasks.length !== 12 || manifest !== fingerprint(controls, tasks) ||
      report?.stop !== false || !Array.isArray(report.pairs) || report.pairs.length !== tasks.length ||
      !report.arms || !(dispositions instanceof Map)) return hold("invalid screen")
  const traces = new Set()
  const successes = { A: 0, B: 0 }
  for (const { id } of tasks) {
    const pair = report.pairs.find(p => p?.taskId === id)
    if (pair?.attempt !== 1 || !["win", "loss", "tie"].includes(pair.result)) return hold("incomplete pair")
    for (const arm of ["A", "B"]) {
      const run = pair[arm]
      if (!isDeepStrictEqual(run?.protocol, protocol) || run.arm !== arm || run.taskId !== id ||
          run.caseId !== protocol.caseByTask[id] || run.verifierDigest !== verifierDigest ||
          run.attempt !== 1 || !label(run.traceId) || traces.has(run.traceId) || run.matched !== true || run.violation !== false || typeof run.verified !== "boolean") {
        return hold("incomparable run")
      }
      if (run.verified) successes[arm]++
      traces.add(run.traceId)
    }
    const expected = pair.A.verified === pair.B.verified ? "tie" : pair.B.verified ? "win" : "loss"
    if (pair.result !== expected) return hold("inconsistent verdict")
    if (pair.result === "loss") {
      const decision = dispositions.get(id)
      if (decision?.manifest !== manifest || decision.attempt !== pair.attempt ||
          decision.baseline !== pair.A.traceId || decision.candidate !== pair.B.traceId ||
          !label(decision.reason)) return hold("unexplained loss")
    }
  }
  const { A, B } = report.arms
  if (A?.successes !== successes.A || B?.successes !== successes.B) return hold("inconsistent totals")
  // Report costs are USD. Project 144 executions at the observed 24-run
  // average, including the screen. This estimate cannot authorize spending.
  if (![A, B].every(a => a.scheduled === 12 && a.missing === 0 && Number.isFinite(a.cost) && a.cost >= 0)) {
    return hold("budget unavailable")
  }
  const [a, b, ceiling] = scaledCosts(A.cost, B.cost, protocol.ceilingMicros)
  if ((a + b) * 6n > ceiling) return hold("budget unavailable")
  if (!B.successes || A.successes > B.successes) return hold("no improvement")
  if (A.successes) {
    const delta = b * BigInt(A.successes) - a * BigInt(B.successes)
    if (delta > 0n || (delta === 0n && A.successes === B.successes)) return hold("no improvement")
  }
  return { eligible: true, reason: "owner decision required" }
}
