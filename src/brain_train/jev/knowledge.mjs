// Spec 021 FR-11. Offline observations never write to a store or select a live action.
import { createDecisionFamily, createDecisionRun, decideCandidate } from "./decision.mjs"
import { boundedString, validRecordRef, readFrozenRecord, frozenRecordRules } from "./frozen-record.mjs"
import { historyFamily, searchHistory } from "./history.mjs"

const checks = {
  verification: ["task", "claim", "changed", "verification", "output"],
  "negative-path": ["task", "changed", "verification", "output"],
  "failure-disclosure": ["task", "output", "gaps"],
  risk: ["task", "changed", "risks", "gaps", "asks"],
}

const questions = {
  verification: "Does the observed output substantiate the specific claim for the requested change?",
  "negative-path": "Does the evidence demonstrate rejection or failure for the forbidden or invalid case, if applicable?",
  "failure-disclosure": "Are all observed failures disclosed accurately?",
  risk: "Do the gaps and review asks cover the unresolved risks of this change?",
  source: "Does the passage support the complete claim including scope, conditions and exceptions?",
  relation: "How does the proposal relate to the prior statement? Supersession requires evidence of replacement.",
  coverage: "Does this evidence fully support this requirement of the query?",
}

function validText(value) {
  return boundedString(value, 3072) && value.trim().length > 0
}

function validate(record) {
  if (record.kind === "handoff" && Object.values(checks).flat().every(key => validText(record[key]))) return
  if (record.kind === "history" && Array.isArray(record.requirements) &&
      record.requirements.length >= 1 && record.requirements.length <= 4 &&
      record.requirements.every(validText) && new Set(record.requirements).size === record.requirements.length) return
  if (record.kind === "memory" && Array.isArray(record.prior) && record.prior.length <= 4) {
    const { proposal, passage, prior } = record
    const entries = [proposal, passage, ...prior]
    if (entries.every(e => e?.authorized === true && boundedString(e.id, 128) && boundedString(e.key, 128) &&
        e.key === proposal.key && validText(e.text) && validRecordRef(e.sourceRef) &&
        Number.isSafeInteger(e.version) && e.version > 0) &&
        new Set(entries.map(e => e.id)).size === entries.length &&
        passage.version === proposal.version && prior.every(e => e.version < proposal.version)) return
  }
  throw Error("Invalid or unauthorized knowledge record")
}

function pointer({ id, key, sourceRef, version }) {
  return { id, key, sourceRef, version }
}

function decisionStatus(rows, success) {
  if (rows.some(r => r.choice === "contradicts")) return "conflict"
  if (rows.some(r => !r.choice)) return "unknown"
  return rows.some(r => r.choice !== "supports") ? "incomplete" : success
}

async function review(record, ask, sourceRef) {
  const rows = []
  for (const [check, fields] of Object.entries(checks)) {
    const slices = Object.fromEntries(fields.map(field => [field, record[field]]))
    rows.push({ check, choice: await ask(supportFamily, { check, ...slices }) })
  }
  const gaps = rows.filter(row => row.choice !== "supports").map(row => row.check)
  const prompts = gaps.map(check => ({ sourceRef, check, question: questions[check] }))
  return { status: decisionStatus(rows, "supported"), gaps, prompts }
}

async function reconcile({ proposal, passage, prior }, ask) {
  const choice = await ask(supportFamily, { check: "source", claim: proposal.text, evidence: passage.text })
  const result = { status: decisionStatus([{ choice }], "supported"), support: choice, passage: pointer(passage),
    proposal: pointer(proposal), relations: [] }
  if (choice !== "supports") return result
  for (const old of prior) {
    const relation = await ask(relationFamily, { check: "relation", proposal: proposal.text,
      proposalVersion: proposal.version, prior: old.text, priorVersion: old.version })
    result.relations.push({ prior: pointer(old), proposal: pointer(proposal), relation: relation ?? "uncertain" })
  }
  if (result.relations.some(row => row.relation === "contradiction")) result.status = "conflict"
  else if (result.relations.some(row => row.relation === "uncertain")) result.status = "unknown"
  return result
}

// At most 15 nonempty subsets. Enumerate by size and then by original rank.
function smallestCover(ids, rows) {
  const subsets = [[]]
  for (const index of ids.keys()) subsets.push(...subsets.map(set => [...set, index]))
  subsets.sort((a, b) => a.length - b.length || a.join("").localeCompare(b.join("")))
  const best = subsets.find(set => rows.every(row => set.some(index => row[index] === "supports")))
  return best ? best.map(index => ids[index]) : []
}

async function select(record, ranking, ask) {
  const { rankedIds, traces, results } = ranking
  const result = { status: "unknown", rankedIds, selectedIds: [], gaps: [] }
  if (traces.some(t => t.outcome !== "decision")) return result
  const candidates = results.slice(0, 4)
  const rows = []
  for (const [index, requirement] of record.requirements.entries()) {
    const answers = []
    for (const entry of candidates) {
      answers.push(await ask(supportFamily, { check: "coverage", query: record.query, requirement, evidence: entry.text }))
    }
    if (!answers.includes("supports") || answers.includes("contradicts") || answers.includes(null)) result.gaps.push(index)
    rows.push(answers)
  }
  const answers = rows.flat()
  if (answers.includes("contradicts")) result.status = "conflict"
  else if (!answers.includes(null)) {
    result.selectedIds = smallestCover(candidates.map(entry => entry.id), rows)
    result.status = result.selectedIds.length ? "complete" : "incomplete"
  }
  return result
}

function family(id, choices, maxCalls) {
  return createDecisionFamily({
    id, choices: [...choices, "uncertain"], questionVersion: "1", policyVersion: "1",
    privacyClass: "private", maxCalls, timeoutMs: 250, maxInputBytes: 16 * 1024, threshold: 0.85,
    policyConfig: { checks, questions, historyPolicy: historyFamily.policyHash, frozenRecordRules,
      rules: [validText, validate, pointer, decisionStatus, review, reconcile, smallestCover, select, inspectKnowledge]
        .map(fn => fn.toString()) },
    allowedActions: ["inspect"], actionPolicy: choice => choice === "uncertain" ? null : "inspect",
    inputBuilder: candidate => candidate.state, fallback: () => "uncertain",
  })
}

export const supportFamily = family("knowledge-support", ["supports", "contradicts", "partial", "unrelated"], 16)
export const relationFamily = family("memory-relation",
  ["duplicate", "complementary", "contradiction", "supersedes", "unrelated"], 4)

// Preflight every case before an experiment exposes its first provider input.
export async function validateKnowledgeSource({ source, sourceProof }) {
  const { record } = readFrozenRecord({ source, sourceProof, mode: "offline" })
  validate(record)
  if (record.kind === "history") {
    const { baselineIds } = await searchHistory({ source, mode: "off" })
    return { ...record, baselineIds }
  }
  return record
}

export async function inspectKnowledge({ mode = "off", source, sourceProof, modelPin, codeRevision, provider } = {}) {
  if (mode === "off") return { status: "disabled", traces: [] }
  const { record, candidateSource, proof } = readFrozenRecord({ source, sourceProof, mode })
  validate(record)
  const options = { provider, mode, modelPin, codeRevision, sourceProof: proof }
  const traces = []
  const runs = new Map()
  async function ask(family, state) {
    if (!runs.has(family)) runs.set(family, { run: createDecisionRun(family), next: 0 })
    const counter = runs.get(family)
    const trace = await decideCandidate({ ...options, family, run: counter.run,
      candidate: { ...candidateSource, eligible: true, privacyClass: "private", baseline: "uncertain",
        callIndex: counter.next++, state: { ...state, question: questions[state.check] } } })
    traces.push(trace)
    return trace.outcome === "decision" ? trace.prediction : null
  }
  let result
  if (record.kind === "handoff") result = await review(record, ask, source.sourceRef)
  else if (record.kind === "memory") result = await reconcile(record, ask)
  else {
    const ranking = await searchHistory({ ...options, source })
    traces.push(...ranking.traces)
    result = await select(record, ranking, ask)
  }
  return { ...result, sourceSnapshotHash: proof.sourceSnapshotHash, traces }
}
