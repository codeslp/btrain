#!/usr/bin/env node
// Five optional-provider cases with a scripted service and a simulated clock.
// Nothing here can reach a network or start a program.
// node src/brain_train/harness/scout-simulation.mjs
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { ledger, providerPolicy } from "../context/budget.mjs"
import { dispatch } from "../context/dispatch.mjs"
import { reauthorize, scopesOf } from "../context/recovery.mjs"
import { simulated } from "./scout-score.mjs"

const minute = 60_000, hour = 60 * minute, day = 24 * hour
const start = Date.UTC(2027, 0, 15)
const answered = { availability: "available", coverage: "answered", summary: "Prior decision", sources: [{ title: "Decision", url: "https://example.invalid/1", sourceType: "doc" }] }
const quota = at => ({ availability: "quota", resetAt: start + at })

// Each step is one moment. Its questions are asked at the same time.
const cases = [
  { id: "no-service", service: () => ({ availability: "missing-tool" }),
    steps: Array.from({ length: 31 }, (_, i) => ({ at: i * day, ask: ["q" + i], investigation: "task" + i })) },
  { id: "quota", service: at => at < 6 * hour ? quota(6 * hour) : at < 12 * hour ? quota(12 * hour) : answered,
    steps: [0, 1, 2].map(n => ({ at: n * hour, ask: ["q1"] })).concat({ at: 6 * hour, ask: ["q1", "q2"] }, { at: 7 * hour, ask: ["q1"] },
      { at: 12 * hour, ask: ["q1"] }, { at: 13 * hour, ask: ["q1"] }) },
  { id: "subscription", service: at => at < 3 * day ? { availability: "subscription" } : answered,
    steps: [{ at: 0, ask: ["q"] }, { at: day, ask: ["q"] }, { at: 2 * day, ask: ["q"] }, { at: 3 * day, ask: ["q"], recheck: true }, { at: 3 * day + hour, ask: ["q"] }] },
  { id: "partial-coverage", service: (at, { project }) => ({ working: answered, empty: { availability: "available", coverage: "no-matches" },
    citations: { ...answered, coverage: "leads", summary: "" } })[project],
    steps: [0, hour].flatMap(at => ["working", "empty", "citations"].map(project => ({ at, ask: ["q"], project }))) },
  { id: "transient", service: at => at < 5 * minute ? { availability: "outage" } : answered,
    steps: [0, minute / 2, 2 * minute, 3 * minute, 5 * minute, 6 * minute].map(at => ({ at, ask: ["q"] })) },
]

const key = [
  { id: "no-service", calls: 0, outcomes: Array(31).fill("missing-tool") },
  { id: "quota", calls: 3, outcomes: ["quota", "quota", "quota", "quota", "quota", "quota", "answered", "answered again"] },
  { id: "subscription", calls: 2, outcomes: ["subscription", "subscription", "subscription", "answered", "answered again"] },
  { id: "partial-coverage", calls: 3, outcomes: ["answered", "no-matches", "leads", "answered again", "no-matches again", "leads again"] },
  { id: "transient", calls: 3, outcomes: ["outage", "outage", "outage", "outage", "answered", "answered again"] },
]

async function simulate({ id, service, steps }, dir) {
  const store = ledger(join(dir, id)), outcomes = [], baseline = [], candidate = []
  await store.create()
  const policy = { ...providerPolicy({ context_provider: { mode: "connected", tier: "deep", monthly_calls: "50" } }) }
  let accessChanged = false
  const record = (log, at, project, query, answer) => {
    // A missing program sends nothing, so it is not an external call.
    if (answer.availability !== "missing-tool") log.push({ at: start + at, key: project + query, availability: answer.availability, resetAt: answer.resetAt, accessChanged })
    return answer
  }
  for (const { at, ask, project = "one", investigation = "task", recheck } of steps) {
    const now = () => start + at, scope = { project, investigation }
    if (recheck) {
      accessChanged = true
      await store.transact(state => reauthorize(state.health, scopesOf({ ...policy, project, operation: "research" }), now()))
    }
    for (const query of ask) record(baseline, at, project, query, service(at, { project }))
    const results = await Promise.all(ask.map(query => dispatch([{ operation: "research", query }], { store, scope, now, readPolicy: async () => policy,
      authorize: async () => true, send: async () => record(candidate, at, project, query, service(at, { project })) })))
    for (const [result] of results) outcomes.push(result.status === "gap" ? result.reason : result.coverage + (result.shared ? " again" : ""))
  }
  return { id, outcomes, baseline, candidate }
}

export async function simulation() {
  const dir = mkdtempSync(join(tmpdir(), "scout-simulation-"))
  try {
    return simulated(await Promise.all(cases.map(item => simulate(item, dir))), key)
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(JSON.stringify(await simulation(), null, 2))
