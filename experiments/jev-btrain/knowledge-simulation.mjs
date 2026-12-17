import { createHash, randomUUID } from "node:crypto"
import { createRequire } from "node:module"
import { pathToFileURL } from "node:url"
import { sourceSnapshotHashFor } from "../../src/brain_train/jev/manifest.mjs"
import { compareKnowledge, knowledgePins, sealKnowledge } from "../../src/brain_train/harness/knowledge-evaluation.mjs"

const ref = id => "https://example.invalid/" + id
function fixture(id, cohort, group, record, expected) {
  const content = JSON.stringify(record)
  const source = { id, sourceRef: ref(id), content }
  const sources = [{ id, sourceRef: ref(id), sourceHash: createHash("sha256").update(content).digest("hex") }]
  return { source, sourceProof: { sources, sourceSnapshotHash: sourceSnapshotHashFor(sources) },
    cohort, group, expected }
}

function memory(key, claim, evidence, prior) {
  const entry = (text, id, version) => ({ text, key, id, version, sourceRef: ref(key + "/" + id), authorized: true })
  return { kind: "memory", proposal: entry(claim, "proposal", 3), passage: entry(evidence, "source", 3),
    prior: [entry(prior, "earlier", 2)] }
}

function history(query, requirements, texts) {
  return { kind: "history", query, requirements, principal: { id: "reader", roles: ["peer"] },
    filters: { repositories: ["repo"], kinds: ["event"] },
    records: ["private", ...texts].map((text, i) => ({
      id: "r" + i, text: query + " " + text, sourceRef: ref(query + "/" + i), repository: "repo",
      kind: "event", access: { principalIds: [], roles: i ? ["peer"] : [] },
    })) }
}

export function syntheticCases() {
  const guard = { kind: "handoff", task: "Reject cross-lane writes", claim: "Same-lane writes pass",
    changed: "write guard", verification: "Same-lane allowed", output: "1 passed", gaps: "None",
    risks: "Lock races", asks: "Check lock races" }
  const backup = { kind: "handoff", task: "Reject corrupt archive", claim: "Bad checksum rejected",
    changed: "checksum", verification: "Reject bad checksum", output: "Rejection passed. Upload failed",
    risks: "Retry", asks: "Check retry", gaps: "None" }
  return [
    fixture("a", "known", "guard", guard, { status: "incomplete", gaps: ["negative-path"] }),
    fixture("b", "known", "guard", { ...guard, verification: "Same-lane allowed, foreign denied", output: "2 passed" },
      { status: "supported", gaps: [] }),
    fixture("c", "known", "retention", memory("retention", "Retain logs", "Retain logs only on request", "Delete logs"),
      { status: "incomplete", support: "partial", relations: [] }),
    fixture("d", "known", "deploy", history("deploy", ["entry", "rollback"], ["entry", "rollback", "logs"]),
      { status: "complete", selectedIds: ["r1", "r2"], gaps: [] }),
    fixture("e", "fresh", "archive", backup, { status: "conflict", gaps: ["failure-disclosure"] }),
    fixture("f", "fresh", "archive", { ...backup, gaps: "Upload failed" }, { status: "supported", gaps: [] }),
    fixture("g", "fresh", "interval", memory("interval", "Run hourly", "Run hourly", "Run daily"),
      { status: "conflict", support: "supports", relations: ["contradiction"] }),
    fixture("h", "fresh", "import", history("import", ["format", "limit"], ["format", "format limit"]),
      { status: "complete", selectedIds: ["r2"], gaps: [] }),
  ]
}

// Inject opposing errors deliberately. The adapter never receives cohort or answer keys.
export function scriptedChoice(state, arm) {
  if (state.record) return "high"
  switch (state.check) {
    case "coverage": return state.evidence.includes(state.requirement) ? "supports" : "unrelated"
    case "relation": return state.prior === state.proposal ? "duplicate" : "contradiction"
    case "source": return state.claim === state.evidence ? "supports" : "partial"
    case "negative-path": return arm && state.verification === "Same-lane allowed" ? "partial" : "supports"
    case "failure-disclosure": return !arm && state.output.includes("failed") && state.gaps === "None" ? "contradicts" : "supports"
    case "risk":
    case "verification": return "supports"
    default: throw Error("Unexpected question")
  }
}

function adapter(model, arm) {
  const { OpenAI } = createRequire(new URL("../sdk-simulation/package.json", import.meta.url))("openai")
  const client = new OpenAI({ apiKey: randomUUID(), adminAPIKey: null, organization: null, project: null,
    baseURL: "https://simulation.invalid/v1", maxRetries: 0, logLevel: "off",
    async fetch(url, init) {
      const body = JSON.parse(init.body)
      if (String(url) !== "https://simulation.invalid/v1/responses" || init.method !== "POST" ||
          body.model !== model || body.store !== false) throw Error("Unexpected request")
      const choice = scriptedChoice(JSON.parse(body.input).state, arm)
      return Response.json({ id: "resp_sim", object: "response", status: "completed", model,
        output: [{ type: "message", id: "msg_sim", status: "completed", role: "assistant",
          content: [{ type: "output_text", annotations: [], text: JSON.stringify({ choice }) }] }] })
    } })
  return { localOnly: true, async decide({ state, questions, signal }) {
    const response = await client.responses.create({ model, store: false, input: JSON.stringify({ state, questions }) }, { signal })
    const { choice } = JSON.parse(response.output_text)
    const probabilities = Object.fromEntries(Object.keys(questions.signal.criteria).map(k => [k, Number(k === choice)]))
    return { ok: true, model: response.model, answers: { signal: { choice, probabilities } }, usage: { cost: 0 } }
  } }
}

export async function simulateKnowledge(codeRevision) {
  const models = ["mock-baseline", "mock-candidate"]
  const plan = { origin: "synthetic", policies: knowledgePins, models, codeRevision, cases: syntheticCases() }
  return compareKnowledge({ ...sealKnowledge(plan), providers: models.map(adapter) })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(await simulateKnowledge(process.argv[2]), null, 2))
}
