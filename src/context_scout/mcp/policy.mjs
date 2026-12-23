// What one local client may do, fixed when the server starts. No request can
// change the root, scope, client or write permission. The core's own limits
// apply unchanged, so this adds no allowance.
import { realpathSync } from "node:fs"
import { limits, ScoutError } from "../contract.mjs"
import { locate } from "../identity.mjs"
import { budget } from "../limits.mjs"
import { checkStandalone, scopePath, within } from "../policy.mjs"

const refused = () => new ScoutError("The checkout is not the one this server was started for.")

export async function bindPolicy({ root, scope = [], client, allowSave = false }) {
  checkStandalone(process.env)
  if (!root || !client?.trim() || client.length > 100) throw new ScoutError("Supply --root and --client.")
  const scopes = Object.freeze(scope.map(scopePath))
  let place
  try { place = await locate(root, budget(limits.timeoutMs)) }
  catch { throw new ScoutError("Use a local Git checkout as the root.") }
  // A folder inside a checkout would silently widen to all of it.
  if (place.root !== realpathSync(root)) throw new ScoutError("Use the top folder of the checkout. Narrow it with --scope.")
  return Object.freeze({ root: place.root, binding: place.binding, scopes, client, save: allowSave })
}

// The folder can be replaced or relinked while the server runs.
export async function checkRoot(policy, signal) {
  let place
  try { place = await locate(policy.root, budget(limits.timeoutMs, signal)) }
  catch { throw signal?.aborted ? new ScoutError("Search cancelled", 1) : refused() }
  // The binding covers the owner, the folder and its Git data.
  if (place.binding !== policy.binding) throw refused()
}

// A request may narrow the scope and never widen it.
export function narrow(policy, scope) {
  if (scope === undefined) return policy.scopes
  const scopes = scope.map(scopePath)
  if (!within(scopes, policy.scopes)) throw new ScoutError("The scope is wider than this server permits.")
  return scopes
}
