// Internal host contract. A worker cannot attest to its own work by adding
// fields to a draft. Resolve the current outcome from trusted local evidence.
const matches = (a, b) => a?.file === b.file && a.revision === b.revision && a.fingerprint === b.fingerprint

export function outcomeId(workOutcome, root, claim, source, text, requireValid) {
  const proof = workOutcome?.({ root, claim, source: Object.freeze({ ...source }) })
  if (proof?.then) Promise.resolve(proof).catch(() => {})
  requireValid(!proof?.then && proof?.kind === "verified-work" && proof.conflict === false &&
    proof.claim === claim && matches(proof.source, source))
  return text(proof.id)
}

export function nominationRow(state, claim, role, actor, evidence, requireValid) {
  const rows = state.prompts?.filter(row => row.claim === claim)
  requireValid(rows?.length === 1)
  const row = rows[0]
  const receipt = role === "writer" ? row.response : row.flag
  requireValid(receipt?.actor === actor && matches(receipt.source, evidence) &&
    (role === "reviewer" || ["local", "generic"].includes(receipt.choice)))
  return { row, source: receipt.source }
}

export function independent(row, actor) {
  return row && [row.offer, row.response, row.flag].every(item => !item ||
    item.actor.toLowerCase() !== actor.toLowerCase())
}
