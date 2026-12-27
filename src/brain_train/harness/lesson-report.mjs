// Trusted local projection only. A matching fingerprint is not an attachment.
// Only the immutable claim can join an authorized change to its prompt.
import { createHash } from "node:crypto"

// Keep the disposition join private to this store and this one nomination.
export function dispositionKey(store, claim, id) {
  return createHash("sha256").update(JSON.stringify([store, claim, id])).digest("hex")
}

function eligible(rows, scope) {
  const groups = new Map()
  for (const { source, items } of rows) {
    for (const item of items) {
      if (!scope.categories.includes(item.category) || (item.claim && !scope.claims.includes(item.claim))) continue
      const key = JSON.stringify(item.claim ? [item.claim] : [source, item.id])
      if (!groups.has(key)) groups.set(key, { source, items: [] })
      groups.get(key).items.push(item)
    }
  }
  return groups
}

function matches(items, source) {
  return items.every(item => item.revision === source?.revision && item.fingerprint === source?.fingerprint)
}

function nominationStatus(note, items, scope, recheck, state, claim) {
  if (note.status === "superseded" && note.approvedClaim === claim) {
    const canonical = state.notes.find(other => other.id === note.successor)
    if (!(note.expires > Date.now()) || canonical?.status !== "verified" ||
        canonical.version !== note.successorVersion) return "stale"
    // A contributor's independent approval is scoped to this exact version.
    // Older prompted duplicates without stored work identity need revalidation.
    if (note.key) {
      if (!note.proofId) return "stale"
      try {
        recheck({ claim, outcomeId: note.proofId, expires: note.expires, source: canonical.source })
      } catch { return "stale" }
    }
    note = canonical
  }
  if (["withdrawn", "rejected"].includes(note.status)) return note.status
  if (!["draft", "verified"].includes(note.status) || note.policy !== scope.version ||
      !(note.expires > Date.now()) || !matches(items, note.source)) return "stale"
  try { recheck(note) } catch { return "stale" }
  return note.status === "verified" ? "verified" : "pending"
}

export function renderReport({ rows, state, scope, sample, recheck, receipt }) {
  const groups = eligible(rows, scope)
  const changes = { distinct: groups.size, neverPrompted: 0, unanswered: 0, dismissed: 0, answered: 0 }
  const nominations = { pending: 0, verified: 0, rejected: 0, withdrawn: 0, stale: 0, unknown: 0 }
  const proposals = { awaitingReview: 0, awaitingPronto: 0, replayed: 0, stale: 0, unknown: 0 }
  const noise = { dismissalSample: [], reviewMs: null }
  const followUp = []
  const decisions = []
  for (const { source, items } of groups.values()) {
    const { claim, id } = items[0]
    const prompt = claim && state.prompts?.find(row => row.claim === claim)
    const choice = prompt?.response?.choice
    const disposition = !prompt?.offer ? "neverPrompted" : !choice ? "unanswered" :
      choice === "dismiss" ? "dismissed" : "answered"
    changes[disposition]++
    const identity = claim ? { claim } : { source, id }
    decisions.push({ ...identity, disposition })
    const local = claim ? receipt(claim) : null
    const follow = action => followUp.push({ ...identity, action, assignee: scope.actor,
      due: Number.isSafeInteger(local?.due) ? local.due : null })
    if (disposition === "unanswered") follow("respond")
    if (disposition === "dismissed" && noise.dismissalSample.length < sample) noise.dismissalSample.push(claim)
    if (Number.isSafeInteger(local?.reviewMs) && local.reviewMs >= 0) noise.reviewMs = (noise.reviewMs ?? 0) + local.reviewMs

    if (!claim) continue
    const notes = state.notes.filter(note => note.claim === claim || note.approvedClaim === claim || note.id === prompt?.nomination ||
      (note.dispositionKey && note.dispositionKey === dispositionKey(state.store, claim, note.id)))
    if (prompt?.nomination && !notes.some(note => note.id === prompt.nomination)) nominations.unknown++
    let stale = false, retired = false
    for (const note of notes) {
      const status = nominationStatus(note, items, scope, recheck, state, claim)
      nominations[status]++
      if (status === "stale") stale = true
      if (status === "withdrawn" || status === "rejected") retired = true
    }
    if (choice === "generic" || local?.status) {
      stale ||= (choice === "generic" && !matches(items, prompt.response.source)) || local?.stale === true
      let status = "unknown"
      if (stale || retired) status = "stale"
      else if (["awaitingReview", "awaitingPronto", "replayed"].includes(local?.status)) status = local.status
      proposals[status]++
      if (retired) follow("review-retirement")
    }
    if (stale) follow("revalidate")
  }
  return { changes, decisions, nominations, proposals, followUp, noise }
}
