import path from "node:path"
import { ScoutError } from "./contract.mjs"

export function checkStandalone(env) {
  if (env.BTRAIN_LANE_LOCKED === "1" || env.BTRAIN_PEER_REVIEW === "1") {
    throw new ScoutError("Standalone discovery is unavailable in a scoped btrain session.")
  }
}

export function scopePath(input) {
  if (!input || path.isAbsolute(input) || input.split(/[\\/]/).includes("..") || /[\x00-\x1f]/.test(input)) {
    throw new ScoutError("Use repository-relative paths within the worktree.")
  }
  return path.normalize(input).replace(/\/$/, "")
}

// Whether every requested path stays inside the permitted ones. No request
// means the whole checkout, which only an unrestricted permission covers.
export function within(scopes, permitted) {
  if (!permitted.length || permitted.includes(".")) return true
  return scopes.length > 0 && scopes.every(s => permitted.some(p => s === p || s.startsWith(p + "/")))
}

const excluded = /^(?:node_modules$|vendor$|dist$|build$|coverage$|__pycache__$|HANDOFF_|secrets?(?:\.|$)|credentials?(?:\.|$)|id_(?:rsa|ed25519)|.*\.(?:key|pem|p12|pfx|jks|env)$)/i

// Exception for tracked guidance only. Protected names win over a matching scope.
const guidance = [
  /^\.(?:agents|claude)\/skills\/[\w-]+\/SKILL\.md$/,
  /^\.github\/workflows\/[\w.-]+\.ya?ml$/,
  /^\.specify\/(?:templates\/[\w.-]+\.md|memory\/constitution\.md)$/,
]

export function eligible(file, scopes) {
  if (/[\x00-\x1f\x7f\uFFFD]/.test(file)) return false
  const parts = file.split("/")
  if (parts.some(part => excluded.test(part))) return false
  if (parts.slice(1).some(part => part.startsWith("."))) return false
  if (parts[0].startsWith(".") && !guidance.some(pattern => pattern.test(file))) return false
  return !scopes.length || scopes.some(s => s === "." || file === s || file.startsWith(s + "/"))
}
