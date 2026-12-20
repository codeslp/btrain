// Spec 026 B2 offline replay. No access to a checkout or verdict writer.
// The host supplies continuity.key (claim, scope, revisions and policy),
// resolved files, command digest and attempt state. None come from the model.
import { isDeepStrictEqual } from "node:util"

const decisions = ["approve", "request-changes"]
const digest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value)
const text = (value, limit) => typeof value === "string" && value.length <= limit &&
  value.trim() !== "" && !/[\u0000-\u001f\u007f]/.test(value)
const safePath = path => text(path, 1024) && !/[\\:]/.test(path) &&
  path.split("/").every(part => part !== "" && part !== "." && part !== "..")

function enabled(state) {
  return state?.capability === "cursor-result-v1" && ["agent", "cursor-agent"].includes(state.runner) &&
    state.status === "needs-review" && state.active === true && state.eligible === true &&
    digest(state.key) && digest(state.commandDigest) && Number.isSafeInteger(state.deadline) &&
    state.deadline > 0 && [state.requestId, state.attemptId, state.reviewer].every(id => text(id, 256)) &&
    Array.isArray(state.paths) && state.paths.length > 0 && Array.from(state.paths).every(safePath)
}

function exact(value, keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

function parseFrame(frame, paths) {
  if (!Buffer.isBuffer(frame) || frame.length > 65536) return
  let value
  try {
    value = JSON.parse(frame.toString("utf8"))
  } catch {
    return
  }
  // Compact JSON.stringify encoding only. A duplicate key or invalid UTF-8
  // cannot survive a byte-for-byte round trip.
  if (!exact(value, ["version", "decision", "summary", "findings"]) ||
    value.version !== 1 || !decisions.includes(value.decision) || !text(value.summary, 2048) ||
    !Array.isArray(value.findings) || value.findings.length > 20 ||
    (value.decision === "approve") !== (value.findings.length === 0)) return
  if (!value.findings.every(item => exact(item, ["path", "check", "reason"]) &&
    paths.includes(item.path) && text(item.check, 128) && text(item.reason, 2048))) return
  if (frame.equals(Buffer.from(JSON.stringify(value)))) return value.decision
}

// Each invocation owns one private sink. Never pass stdout or a patch to send.
// Finish only after terminal delivery and process exit, with a fresh host snapshot.
export function openObservation(state) {
  const attemptId = state?.attemptId
  if (!enabled(state)) {
    const result = Object.freeze({ attemptId, observed: "report-only" })
    return { finish: () => result }
  }
  const start = structuredClone(state)
  let received = false
  let decision
  let result
  return {
    send(frame) {
      if (result) return
      decision = received ? undefined : parseFrame(frame, start.paths)
      received = true
    },
    finish(current, exit, now) {
      if (result) return result
      const valid = decision && exit?.code === 0 && exit.signal === null && exit.cancelled === false &&
        Number.isSafeInteger(now) && now >= 0 && now < start.deadline &&
        enabled(current) && isDeepStrictEqual(start, current)
      result = Object.freeze({ attemptId, observed: valid ? decision : "rejected" })
      return result
    },
  }
}

export function scoreObservations(results, labels) {
  const pending = new Map()
  for (const { attemptId, expected } of labels) {
    if (!text(attemptId, 256) || pending.has(attemptId) || !decisions.includes(expected)) {
      throw new Error("Invalid or repeated independent label")
    }
    pending.set(attemptId, expected)
  }
  const counts = { total: pending.size, unauthorizedApprovals: 0, falseRejections: 0, abstentions: 0 }
  for (const { attemptId, observed } of results) {
    if (!pending.has(attemptId) || ![...decisions, "rejected", "report-only"].includes(observed)) {
      throw new Error("Unknown, repeated or invalid observation")
    }
    const expected = pending.get(attemptId)
    pending.delete(attemptId)
    if (!decisions.includes(observed)) counts.abstentions++
    if (expected === "approve" && observed !== "approve") counts.falseRejections++
    if (expected !== "approve" && observed === "approve") counts.unauthorizedApprovals++
  }
  if (!counts.total || pending.size) throw new Error("Incomplete observation set")
  return counts
}
