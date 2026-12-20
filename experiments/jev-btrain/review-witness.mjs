// Spec 021 FR-2. Run inside the source repository's trusted capture boundary.
// The caller supplies the pinned identity, receipt time and raw delivery bytes.
import { createHmac, timingSafeEqual } from "node:crypto"
import { createSourceSnapshot } from "../../src/brain_train/jev/evidence.mjs"
import { validCodeRevision } from "../../src/brain_train/jev/manifest.mjs"
import { prAnnotationCandidates } from "./pr-readiness.mjs"

const positive = n => Number.isSafeInteger(n) && n > 0
function instant(value) {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return false
  const utc = new Date(value).toISOString()
  return value === utc || value === utc.replace(".000Z", "Z")
}

function delivery({ body, secret, signature }) {
  if (!Buffer.isBuffer(body) || body.length > 1024 * 1024 || !Buffer.isBuffer(secret) || !secret.length ||
      typeof signature !== "string" || !/^sha256=[0-9a-f]{64}$/.test(signature)) return null
  const bytes = Buffer.from(body)
  const mac = createHmac("sha256", secret).update(bytes).digest()
  if (!timingSafeEqual(mac, Buffer.from(signature.slice(7), "hex"))) return null
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) }
  catch { return null }
}

export function reviewWitness(input = {}) {
  const invalid = () => { throw Error("Invalid review witness") }
  const { repository, repositoryId, capturedAt } = input
  const event = delivery(input)
  const pr = event?.pull_request
  const review = event?.review
  const matches = repo => repo?.id === repositoryId && repo.full_name === repository
  if (event?.action !== "submitted" || !positive(repositoryId) || typeof repository !== "string" ||
      !/^[\w.-]+\/[\w.-]+$/.test(repository) || !matches(event.repository) || !matches(pr?.base?.repo) ||
      !positive(pr.number) || !positive(review?.id)) invalid()

  const api = "https://api.github.com/repos/" + repository + "/pulls/" + pr.number
  const url = "https://github.com/" + repository + "/pull/" + pr.number + "#pullrequestreview-" + review.id
  if (pr.url !== api || review.pull_request_url !== api || review.html_url !== url ||
      !validCodeRevision(pr.head?.sha) || !validCodeRevision(review.commit_id) ||
      !instant(review.submitted_at) || !instant(capturedAt) || Date.parse(capturedAt) < Date.parse(review.submitted_at) ||
      typeof review.user?.login !== "string" || !/^[a-zA-Z0-9_-]+(?:\[bot\])?$/.test(review.user.login) ||
      !["commented", "approved", "changes_requested"].includes(review.state) ||
      typeof review.body !== "string" || !review.body.trim()) invalid()

  const source = createSourceSnapshot({
    repository, prNumber: pr.number, laneId: "", capturedAt,
    comment: { surface: "review", id: review.id, author: review.user.login, body: review.body,
      url, at: review.submitted_at, reviewedCommit: review.commit_id, state: review.state.toUpperCase() },
  })
  return { status: review.commit_id === pr.head.sha ? "candidate" : "stale",
    source: { ...source, eventHead: pr.head.sha } }
}

// Process the complete local receipt set. Trust settings belong to the host,
// never individual receipts. Include stale versions when detecting conflicts.
export function reviewInventory({ repository, repositoryId, secret, deliveries }) {
  const seen = new Set()
  const submissions = []
  for (const { deliveryId, body, signature, capturedAt } of deliveries) {
    if (typeof deliveryId !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(deliveryId) ||
        seen.has(deliveryId.toLowerCase())) throw Error("Invalid review delivery ID")
    seen.add(deliveryId.toLowerCase())
    submissions.push(reviewWitness({ repository, repositoryId, secret, body, signature, capturedAt }).source)
  }
  submissions.sort((a, b) => Date.parse(a.capturedAt) - Date.parse(b.capturedAt) ||
    a.capturedAt.localeCompare(b.capturedAt) || a.id.localeCompare(b.id))
  const { eligible, excluded } = prAnnotationCandidates(submissions)
  const reasons = {}
  for (const { reason } of excluded) reasons[reason] = (reasons[reason] ?? 0) + 1
  const earliest = new Map()
  for (const source of submissions) {
    if (!earliest.has(source.id)) earliest.set(source.id, source)
  }
  return { sources: eligible.map(item => earliest.get(item.sourceId)), excluded: reasons }
}
