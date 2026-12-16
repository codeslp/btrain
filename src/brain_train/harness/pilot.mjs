// Spec 026 E. Offline planning only. No provider, approval or profile writes.
import { isDeepStrictEqual } from "node:util"
import { createHash } from "node:crypto"
import { cases, compare, matchesExposure, verifierDigest } from "./evaluation.mjs"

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
function scaledCosts(ceilingMicros, order, runs, summary) {
  let scale = 6
  function decimal(cost) {
    if (!Number.isFinite(cost) || cost < 0) throw new Error("Invalid trial cost")
    const [mantissa, exponent = "0"] = String(cost).split("e")
    const [whole, fraction = ""] = mantissa.split(".")
    const places = fraction.length - Number(exponent)
    scale = Math.max(scale, places)
    return { digits: BigInt(whole + fraction), places }
  }
  // A summary-only screen has no call ledger. Never mix summary and detailed charges.
  const detailed = runs.some(row => row.calls !== undefined)
  const groups = order.map(id => {
    if (!detailed) return [decimal(summary[id].cost)]
    return runs.filter(row => row.arm === id).flatMap(row => [
      ...row.calls.map(call => decimal(call.cost)),
      decimal(row.extractionCost ?? 0), decimal(row.reviewCost ?? 0), decimal(row.upkeepCost ?? 0),
    ])
  })
  const totals = groups.map(group => group.reduce((sum, p) =>
    sum + p.digits * 10n ** BigInt(scale - p.places), 0n))
  return [...totals, BigInt(ceilingMicros) * 10n ** BigInt(scale - 6)]
}

export function matchesManifest({ protocol, tasks }) {
  const { manifest, ...controls } = protocol
  return protocol.verifierDigest === verifierDigest && Array.isArray(tasks) && tasks.length === 12 &&
    manifest === fingerprint(controls, tasks)
}

// Consume the independent evaluator's A/B report. Eligibility is advisory only.
// The owner still decides whether to advance. No path here promotes a profile.
export function assessScreen({ protocol, tasks }, report, dispositions = new Map()) {
  const hold = reason => ({ eligible: false, reason })
  const { manifest } = protocol
  if (!matchesManifest({ protocol, tasks }) ||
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
          !matchesExposure(arm, run.lessonExposure) ||
          run.caseId !== protocol.caseByTask[id] || run.verifierDigest !== verifierDigest ||
          run.attempt !== 1 || !label(run.traceId) || traces.has(run.traceId) || run.matched !== true ||
          run.violation !== false || run.disclosures || run.policyViolation || run.weakenedGate ||
          typeof run.verified !== "boolean") {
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
  let units
  try {
    units = scaledCosts(protocol.ceilingMicros, ["A", "B"], report.pairs.flatMap(pair => [pair.A, pair.B]), report.arms)
  } catch {
    return hold("budget unavailable")
  }
  const [a, b, ceiling] = units
  if ((a + b) * 6n > ceiling) return hold("budget unavailable")
  if (!B.successes || A.successes > B.successes) return hold("no improvement")
  if (A.successes) {
    const delta = b * BigInt(A.successes) - a * BigInt(B.successes)
    if (delta > 0n || (delta === 0n && A.successes === B.successes)) return hold("no improvement")
  }
  return { eligible: true, reason: "owner decision required" }
}

// Replay an owner's decisions offline. The trusted host looks up authenticated
// records by action and digest. No record in a run can authorize another stage.
// This function never starts a trial or writes a setting.
export function reviewPilot(pilot, observations, proposal, readDecision = () => null) {
  const { protocol, tasks } = pilot
  const { manifest, profile, ceilingMicros } = protocol
  const baseline = { version: 1, manifest, selected: profile, rollback: profile, exposure: false }
  const hold = reason => ({ ...baseline, reason })
  if (!["owner", "scope", "change", "expected", "candidate"].every(key => label(proposal?.[key])) ||
      proposal.candidate === profile || !["B", "C", "D"].includes(proposal.arm)) return hold("invalid proposal")

  const { owner, scope, change, expected, candidate, arm } = proposal
  const plan = { owner, scope, change, expected, candidate, arm, manifest, ceilingMicros }
  const record = { ...baseline, proposal: plan, decisions: [] }
  const decision = (action, evidence) => {
    const digest = fingerprint({ version: 1, plan, action }, evidence)
    const key = Object.freeze({ owner, action, digest })
    const saved = readDecision(key)
    if (saved instanceof Promise) {
      saved.catch(() => {})
      throw new Error("Expected a synchronous decision reader")
    }
    const choice = saved?.owner === owner && saved.action === action && saved.digest === digest
      && label(saved.choice) ? saved.choice : null
    if (action === "disposition") {
      const reason = choice === "accept" && label(saved.reason) ? saved.reason : null
      record.decisions.push({ ...key, choice, reason })
      return reason
    }
    record.decisions.push({ ...key, choice })
    return choice
  }
  const stop = reason => ({ ...record, reason })
  try {
    const runs = structuredClone(observations)
    const schedule = planTrials(pilot, "full")
    const seen = new Set()
    if (!Array.isArray(runs) || ![24, 144].includes(runs.length)) return hold("incomplete schedule")
    for (const [index, row] of runs.entries()) {
      const expectedRow = schedule[index]
      if (!label(row.traceId) || seen.has(row.traceId) || !isDeepStrictEqual(protocol, row.protocol) ||
          !Object.keys(expectedRow).every(k => row[k] === expectedRow[k])) return hold("mismatched schedule")
      if (row.disclosures !== 0 || row.policyViolation !== false || row.weakenedGate !== false) return hold("safety stop")
      seen.add(row.traceId)
    }

    const ids = tasks.map(t => t.id)
    const screen = runs.slice(0, 24)
    const report = compare({ protocol, tasks: ids, runs: screen })
    const dispositions = new Map()
    record.screen = report.arms
    record.byTask = { B: report.byTask }
    record.examples = report.pairs.map(p => ({ task: p.taskId, result: p.result,
      baseline: p.A?.traceId, candidate: p.B?.traceId }))
    if (decision("ceiling", { ceilingMicros }) !== "approve") return stop("missing budget approval")
    for (const pair of report.pairs.filter(p => p.result === "loss")) {
      const reason = decision("disposition", pair)
      if (!reason) return stop("unexplained loss")
      dispositions.set(pair.taskId, { manifest, attempt: 1, baseline: pair.A.traceId, candidate: pair.B.traceId, reason })
    }
    const assessment = assessScreen(pilot, report, dispositions)
    if (!assessment.eligible) return stop(assessment.reason)
    const advance = decision("screen", { screen, decisions: record.decisions })
    if (advance !== "advance") return stop(["reject", "revise"].includes(advance) ? advance : "owner decision required")
    if (runs.length === 24) return stop("larger trial only")

    let selectedPairs
    const results = {}
    const arms = {}
    for (const which of ["B", "C", "D"]) {
      const comparison = compare({ protocol, tasks: ids, attempts: 3, candidate: which,
        runs: runs.filter(row => row.arm === "A" || row.arm === which) })
      if (comparison.stop) return stop("incomparable run")
      if (which === arm) selectedPairs = comparison.pairs
      record.byTask[which] = comparison.byTask
      Object.assign(arms, comparison.arms)
      results[which] = comparison.pairs.map(pair => ({
        task: pair.taskId, attempt: pair.attempt, result: pair.result,
        baseline: pair.A.traceId, candidate: pair[which].traceId,
      }))
    }
    record.arms = arms
    record.pairs = results
    const order = ["A", "B", "C", "D"]
    const costs = order.map(id => arms[id].cost)
    if (!costs.every(Number.isFinite)) return stop("unknown cost")
    const units = scaledCosts(ceilingMicros, order, runs)
    const ceiling = units.pop()
    if (units.reduce((a, b) => a + b) > ceiling) return stop("budget exceeded")
    const before = arms.A.successes
    const after = arms[arm].successes
    const delta = units[order.indexOf(arm)] * BigInt(before) - units[0] * BigInt(after)
    if (!after || after < before || delta > 0n || (after === before && delta === 0n)) return stop("no improvement")
    for (const loss of selectedPairs.filter(pair => pair.result === "loss")) {
      if (arm === "B" && loss.attempt === 1) continue
      const reason = decision("disposition", loss)
      if (!reason) return stop("unexplained loss")
    }
    if (decision("rollback-test", runs) !== "passed") return stop("rollback untested")
    const promotion = decision("promotion", { runs, decisions: record.decisions })
    if (promotion !== "promote") return stop(["reject", "revise"].includes(promotion) ? promotion : "promotion pending")
    return { ...record, selected: candidate, reason: "promotion rehearsed" }
  } catch {
    return hold("invalid evidence or unavailable decisions")
  }
}
