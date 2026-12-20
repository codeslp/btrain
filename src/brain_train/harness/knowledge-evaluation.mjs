// Offline diagnostic. The host retains the original manifest digest and supplies
// independently reviewed expectations. Observed results confer no authority.
import { createHash } from "node:crypto"
import { isDeepStrictEqual as equal } from "node:util"
import { validCodeRevision } from "../jev/manifest.mjs"
import { boundedString, stringList } from "../jev/frozen-record.mjs"
import { inspectKnowledge, supportFamily, relationFamily, validateKnowledgeSource } from "../jev/knowledge.mjs"
import { historyFamily } from "../jev/history.mjs"

const hash = text => createHash("sha256").update(text).digest("hex")
const cohorts = ["known", "fresh"]
export const knowledgePins = Object.freeze([supportFamily, relationFamily, historyFamily].map(f => f.policyHash))

export function sealKnowledge(plan) {
  const json = JSON.stringify(plan)
  return { json, digest: hash(json) }
}

function validExpectation(record, expected) {
  if (!expected || typeof expected !== "object") return false
  const { status, gaps, relations, support, selectedIds } = expected
  if (record.kind === "memory") {
    if (!["supports", "partial", "contradicts", "unrelated"].includes(support) ||
        !Array.isArray(relations) || relations.length !== (support === "supports" ? record.prior.length : 0) ||
        !relations.every(r => relationFamily.choices.includes(r) && r !== "uncertain")) return false
    const conflict = support === "contradicts" || relations.includes("contradiction")
    return status === (conflict ? "conflict" : support === "supports" ? "supported" : "incomplete") &&
      equal(expected, { status, support, relations })
  }
  const history = record.kind === "history"
  const order = history ? record.requirements.map((_, i) => i) : Object.keys(supportFamily.policyConfig.checks)
  if (!Array.isArray(gaps) || !equal(gaps, order.filter(k => gaps.includes(k)))) return false
  if (gaps.length ? !["incomplete", "conflict"].includes(status) : status !== (history ? "complete" : "supported")) return false
  if (!history) return equal(expected, { status, gaps })
  return stringList(selectedIds, 4) && Boolean(selectedIds.length) === !gaps.length &&
    selectedIds.every(id => record.baselineIds.includes(id)) && equal(expected, { status, gaps, selectedIds })
}

async function prepare(plan) {
  const { models, policies, cases, codeRevision, origin } = plan
  if (!equal(policies, knowledgePins) || !validCodeRevision(codeRevision) ||
      !["synthetic", "real"].includes(origin) || !stringList(models, 2) || models.length !== 2 ||
      !Array.isArray(cases) || cases.length < 2 || cases.length > 500) throw Error("Invalid knowledge comparison pins")
  const groups = new Map()
  const ids = new Set(), refs = new Set(), contents = new Set()
  for (const row of cases) {
    const { group, cohort, source, expected } = row
    const record = await validateKnowledgeSource(row)
    const key = typeof group === "string" && group.trim().toLowerCase()
    const fingerprint = hash(JSON.stringify(record))
    if (!boundedString(key, 128) || !cohorts.includes(cohort) || groups.has(key) && groups.get(key) !== cohort ||
        ids.has(source.id) || refs.has(source.sourceRef) || contents.has(fingerprint) ||
        !validExpectation(record, expected)) throw Error("Duplicate, leaking or invalid knowledge case")
    groups.set(key, cohort)
    ids.add(source.id)
    refs.add(source.sourceRef)
    contents.add(fingerprint)
  }
  if (new Set(groups.values()).size !== 2) throw Error("Both benchmark cohorts are required")
}

function observation(result) {
  const { status, gaps, support, relations, selectedIds } = result
  if (relations) return { status, support, relations: relations.map(r => r.relation) }
  return selectedIds ? { status, gaps, selectedIds } : { status, gaps }
}

function counters() {
  return { correct: 0, incomplete: 0, confidentErrors: 0, calls: 0, skipped: 0,
    failures: 0, abstentions: 0, cost: 0, latencyMs: 0 }
}

function score(result, expected, stats) {
  const { traces } = result
  for (const trace of traces) {
    if (trace.outcome === "failure") stats.failures++
    if (trace.outcome === "abstain") stats.abstentions++
    if (!trace.attemptedCall) { stats.skipped++; continue }
    stats.calls++
    stats.latencyMs += trace.latencyMs
    if (!Number.isFinite(trace.cost)) stats.cost = null
    else if (stats.cost !== null) stats.cost += trace.cost
  }
  if (!traces.length || traces.some(t => t.outcome !== "decision")) {
    stats.incomplete++
    return "incomplete"
  }
  if (equal(observation(result), expected)) {
    stats.correct++
    return "pass"
  }
  if (traces.every(t => t.probabilities[t.prediction] >= 0.9)) stats.confidentErrors++
  return "miss"
}

export async function compareKnowledge({ json, digest, providers }) {
  if (!boundedString(json, 16 * 1024 * 1024) || hash(json) !== digest) throw Error("Changed knowledge manifest")
  let plan
  try { plan = JSON.parse(json) } catch { throw Error("Invalid knowledge manifest") }
  if (!Array.isArray(providers) || providers.length !== 2) throw Error("Two local adapters required")
  const adapters = Array.from(providers, p => {
    if (p?.localOnly !== true || typeof p.decide !== "function") throw Error("Local adapter required")
    return { localOnly: true, decide: p.decide.bind(p) }
  })
  await prepare(plan)
  const report = { digest, policies: knowledgePins, codeRevision: plan.codeRevision, models: plan.models.map(hash),
    realCases: plan.origin === "real" ? plan.cases.length : 0, promotionAllowed: false }
  for (const cohort of cohorts) {
    const cases = plan.cases.filter(row => row.cohort === cohort)
    const stats = { cases: cases.length, baseline: counters(), candidate: counters(),
      gains: 0, losses: 0, persistentMisses: 0, rows: [] }
    for (const { source, sourceProof, expected } of cases) {
      const run = async (i, counts) => score(await inspectKnowledge({
        source, sourceProof, mode: "offline", codeRevision: plan.codeRevision,
        modelPin: plan.models[i], provider: adapters[i],
      }), expected, counts)
      const baseline = await run(0, stats.baseline)
      const candidate = await run(1, stats.candidate)
      if (baseline === "miss" && candidate === "pass") stats.gains++
      if (baseline === "pass" && candidate !== "pass") stats.losses++
      if (baseline === "miss" && candidate === "miss") stats.persistentMisses++
      stats.rows.push({ id: hash(source.id), baseline, candidate })
    }
    report[cohort] = stats
  }
  return report
}
