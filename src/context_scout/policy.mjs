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

const excluded = /^(?:\.|node_modules$|vendor$|dist$|build$|coverage$|__pycache__$|HANDOFF_|secrets?(?:\.|$)|credentials?(?:\.|$)|id_(?:rsa|ed25519)|.*\.(?:key|pem|p12|pfx|jks|env)$)/i

export function eligible(file, scopes) {
  if (/[\x00-\x1f\x7f\uFFFD]/.test(file) || file.split("/").some(part => excluded.test(part))) return false
  return !scopes.length || scopes.some(s => s === "." || file === s || file.startsWith(s + "/"))
}
