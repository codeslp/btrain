import { contextSourceHash, contextManifestHash, selectContext,
  dispatchContextFamily, transcriptContextFamily } from "../../src/brain_train/jev/context.mjs"
import { routingFamily, rankEligibleRoutes } from "../../src/brain_train/jev/routing.mjs"
import { memoryFamily, inspectMemoryClaim } from "../../src/brain_train/jev/memory.mjs"
import { historyFamily, searchHistory } from "../../src/brain_train/jev/history.mjs"

const ref = id => "https://example.invalid/" + id
const ids = ["first", "second", "excluded"]

function checked(result, expected) {
  const calls = result.traces.filter(trace => trace.attemptedCall)
  if (calls.length !== expected || calls.some(trace => trace.outcome !== "decision" || trace.cost !== 0)) {
    throw Error("Unexpected offline decision or fallback")
  }
  return result
}

function contextInput(kind) {
  const items = ["required", "optional"].map(id => ({
    id, pinned: id === "required", sourceRef: ref(id), content: id, tokens: 10,
    kind: kind === "dispatch" ? "artifact" : "transcript",
    evidenceClass: kind === "dispatch" ? "low-risk-artifact" : "older-transcript",
  }))
  const frozenSources = items.map(({ content, tokens, ...metadata }, index) =>
    ({ ...metadata, sourceSnapshotHash: contextSourceHash(items[index]) }))
  return { kind, items, frozenSources, expectedManifestHash: contextManifestHash(frozenSources) }
}

// Build once for both models. Report actual gateway outputs without assigning
// a hypothetical task completion, routing success or reviewer outcome.
export function selectionFixtures(frozen) {
  const contexts = [[dispatchContextFamily, contextInput("dispatch")], [transcriptContextFamily, contextInput("transcript")]]
  const routes = ["task", "lane", "reviewer", "runner", "skill"].map(kind => [kind, frozen({
    kind, objective: "Select a reviewer", ownerId: "owner", requiredCapabilities: ["review"],
    candidates: ids.map(id => ({ id, actorId: id, authorized: true, available: true, lockCompatible: id !== "excluded",
      capabilities: ["review"], description: "Candidate " + id })),
  })])
  const memory = frozen({ asOfSequence: 20,
    claim: { id: "old", key: "policy", version: 1, observedSequence: 10, leaseUntilSequence: 15,
      sourceRef: ref("old"), text: "Original policy" },
    events: [{ id: "replacement", key: "policy", version: 2, sequence: 12, authorized: true,
      sourceRef: ref("replacement"), text: "Updated policy" }],
  })
  const historyInput = frozen({ query: "review policy", principal: { id: "reader", roles: ["reviewer"] },
    filters: { repositories: ["fixture/repo"], kinds: ["event"] },
    records: ids.map(id => ({ id, repository: "fixture/repo", kind: "event", sourceRef: ref(id),
      text: "review policy", access: { principalIds: [], roles: [id === "excluded" ? "other" : "reviewer"] } })),
  })

  return async options => {
    const context = {}
    for (const [family, input] of contexts) {
      const result = checked(await selectContext({ ...input, ...options(family) }), 1)
      context[input.kind] = Object.fromEntries(result.selections.map(item => [item.id, item.selection]))
    }
    const routing = {}
    for (const [kind, input] of routes) {
      const result = checked(await rankEligibleRoutes({ ...input, ...options(routingFamily) }), 2)
      routing[kind] = result.rankedIds
    }
    const { warnings } = checked(await inspectMemoryClaim({ ...memory, ...options(memoryFamily) }), 1)
    const { rankedIds } = checked(await searchHistory({ ...historyInput, ...options(historyFamily) }), 2)
    return { context, routing, staleWarnings: warnings.map(item => item.eventId), history: rankedIds }
  }
}
