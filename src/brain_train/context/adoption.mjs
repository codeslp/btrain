// Whether one shared example may be used here, now. The receiving project
// decides. A publication, a newer version or a reconnection changes nothing
// without a new local decision. The caller holds the record. There is no store.
import { ScoutError } from "../../context_scout/contract.mjs"
import { digest } from "../../context_scout/identity.mjs"

const schema = 1
const standings = ["current", "disputed", "suspended", "withdrawn"]
const filled = value => typeof value === "string" && value.trim() !== ""
const withheld = (reason, extra) => ({ eligible: false, reason, ...extra })

export const fingerprint = example => digest(JSON.stringify([example.id, example.version, example.trigger, example.body]))

// Record a person's decision for one project and one exact version.
export function adopt(example, { project, approvedBy, publisher, offlineMs = null, now }) {
  if (![example?.id, example?.trigger, project, approvedBy, publisher].every(filled) || !Number.isSafeInteger(example.version)) throw new ScoutError("An adoption needs an exact example, a project and an approver.")
  if (approvedBy.trim().toLowerCase() === publisher.trim().toLowerCase()) throw new ScoutError("The publisher cannot adopt an example for another project.")
  if (offlineMs !== null && !(Number.isSafeInteger(offlineMs) && offlineMs > 0)) throw new ScoutError("Give the offline allowance in whole milliseconds.")
  // No status is known yet, so a disconnected first use is withheld.
  return Object.freeze({ schema, id: example.id, version: example.version, fingerprint: fingerprint(example), trigger: example.trigger, project, approvedBy, offlineMs, adoptedAt: now, last: null })
}

// Record what the publisher says about the adopted version. An answer about
// another version is no answer, and a withdrawal is final.
export function refresh(adoption, status, now) {
  if (status?.id !== adoption.id || status.version !== adoption.version || !standings.includes(status.standing)) return adoption
  const standing = adoption.last?.standing === "withdrawn" ? "withdrawn" : status.standing
  return Object.freeze({ ...adoption, last: Object.freeze({ standing, at: now, successor: Number.isSafeInteger(status.successor) ? status.successor : null }) })
}

// Decide at every use. `connected` means the last status was fetched for this
// use. A project without its own adoption learns nothing about the example.
export function eligibility(adoption, example, { project, trigger, connected, now }) {
  if (adoption?.schema !== schema || adoption.project !== project) return withheld("not adopted here")
  if (adoption.trigger !== trigger) return withheld("not applicable")
  if (example?.version !== adoption.version || fingerprint(example) !== adoption.fingerprint) return withheld("a different version needs a new decision")
  const { last, offlineMs } = adoption
  if (!last) return withheld("status unconfirmed")
  if (last.standing !== "current") return withheld(last.standing, { successor: last.successor })
  if (connected && last.at === now) return { eligible: true, status: "confirmed" }
  if (offlineMs === null) return withheld("no offline allowance")
  if (now < last.at || now >= last.at + offlineMs) return withheld("offline allowance expired")
  return { eligible: true, status: "unconfirmed" }
}

// Open a saved view of an example. A view keeps no right of its own.
export function openExample(adoption, example, use) {
  const result = eligibility(adoption, example, use)
  if (!result.eligible) return result
  return { ...result, pointer: { id: example.id, version: example.version, trigger: example.trigger } }
}
