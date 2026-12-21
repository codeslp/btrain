// Spec 023 FR-8 / 017 FR-3. The caller selects an eligible reviewer and
// constructs read-only peer arguments. This module never launches a process.
import { randomUUID } from "node:crypto"
import { basename } from "node:path"
import { findRejectedRunnerArgs, freshSessionArgs, getRunnerEntry } from "./runner-table.mjs"

function safeArgs(executable, args) {
  if (!Array.isArray(args) || Array.from(args).some(arg => typeof arg !== "string" || arg.includes("\0"))) return false
  if (findRejectedRunnerArgs(executable, args).length) return false
  // Reject attached short resume arguments and caller-selected session IDs.
  // Codex -c is configuration, not Claude's continue switch.
  const shortResume = executable === "claude" ? /^-[A-Za-z]*[rc]/ : /^-[A-Za-z]*r/
  return !args.some(arg => /^--session(?:-id|Id)(?:=|$)/.test(arg) ||
    executable !== "codex" && shortResume.test(arg))
}

// Inspect both token vectors. Peer normalization may already have discarded
// forbidden options in the original configuration. Never reparse a shell line.
export function freshReviewArgs(command, configuredArgs, peerArgs) {
  const executable = basename(command)
  const fresh = freshSessionArgs(executable, { sessionId: randomUUID() })
  if (!fresh || !safeArgs(executable, configuredArgs) || !safeArgs(executable, peerArgs)) {
    throw Error("Unsafe fresh review arguments")
  }
  if (executable === "gemini") return [...fresh, ...peerArgs]
  const codex = executable === "codex"
  if (codex ? peerArgs[0] !== "exec" : !["-p", "--print"].includes(peerArgs[0])) {
    throw Error("Expected normalized peer arguments")
  }
  const flag = fresh.at(-1)
  const rest = peerArgs.slice(1)
  if (rest[0] === flag) rest.shift()
  if (rest.some(arg => arg.split("=")[0] === flag)) throw Error("Conflicting fresh review options")
  return [peerArgs[0], flag, ...rest]
}

const inherited = new Set([
  "PATH", "HOME", "TMPDIR", "TERM", "LANG", "SHELL", "USER",
  "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CONFIG_DIR",
  "CODEX_HOME", "GOOGLE_CLOUD_PROJECT", "GOOGLE_APPLICATION_CREDENTIALS",
])

const dispatchKeys = new Set([
  "BTRAIN_AGENT", "BRAIN_TRAIN_AGENT", "BTRAIN_LOOP_ACTIVE", "BTRAIN_PEER_REVIEW",
  "BTRAIN_PEER_REVIEW_ROUND", "BTRAIN_LANE", "BTRAIN_LANE_LOCKED", "BTRAIN_REPO",
  "BTRAIN_VERDICT_DONE_FILE",
])

function names(list = []) {
  if (!Array.isArray(list) || Array.from(list).some(k => typeof k !== "string" || !/^[A-Za-z_]\w*$/.test(k))) {
    throw Error("Invalid review environment list")
  }
  return new Set(list)
}

// Use in place of process.env BEFORE buildLoopRunnerEnv adds its own scope.
// A previous assignment must never supply the reviewer's identity or round.
export function freshReviewParentEnv(parent, { env_allow, env_deny } = {}) {
  const allow = names(env_allow)
  const deny = names(env_deny)
  return Object.fromEntries(Object.entries(parent).filter(([key, value]) => {
    if (typeof value !== "string" || deny.has(key) || dispatchKeys.has(key.toUpperCase())) return false
    return inherited.has(key) || allow.has(key) || /_API_(KEY|TOKEN)$/.test(key) ||
      /^(?:https?|all|no)_proxy$/i.test(key)
  }))
}

export function prepareSameLabPeerRunner(command, configuredArgs, peerArgs, BtrainError) {
  const executable = basename(command)
  if (!getRunnerEntry(executable)) {
    throw new BtrainError({
      message: `Cannot dispatch ${executable} as a same-lab reviewer.`,
      reason: "The runner table has no fresh-session entry for this executable.",
      fix: "Use a claude, codex, or gemini runner for same-lab review, or configure an other-lab reviewer.",
    })
  }
  if (findRejectedRunnerArgs(executable, configuredArgs).length) {
    throw new BtrainError({
      message: "Same-lab review refused the configured runner.",
      reason: "The runner configuration includes resume or session-continuation flags.",
      fix: "Remove resume, continue, and session flags from the agent runner before same-lab dispatch.",
    })
  }
  try {
    return freshReviewArgs(command, configuredArgs, peerArgs)
  } catch {
    throw new BtrainError({
      message: "Same-lab review refused the configured runner.",
      reason: "Fresh-session arguments could not be applied safely.",
      fix: "Use a supported claude, codex, or gemini runner without resume flags for same-lab review.",
    })
  }
}
