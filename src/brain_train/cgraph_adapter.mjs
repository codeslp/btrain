/**
 * cgraph_adapter.mjs — btrain ↔ cgraph integration adapter
 *
 * Single integration point between btrain lane workflows and cgraph.
 * CLI-first, fail-open, optional.
 *
 * Design constraints (from Spec 005):
 *   - btrain owns all lane state and workflow-state writes
 *   - cgraph is a pure analysis service, never parses HANDOFF_*.md
 *   - If cgraph is missing, slow, or broken, btrain continues with degraded messaging
 *   - Daemon is an optimization, not a prerequisite
 */

import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { randomBytes } from "node:crypto"
import fs from "node:fs/promises"
import { constants as fsConstants } from "node:fs"
import path from "node:path"
import { resolveStateRoot } from "./worktree.mjs"
import net from "node:net"

const execFileAsync = promisify(execFile)

// ---------------------------------------------------------------------------
// Timeout budgets (ms) — tuned for interactive lane workflows
// ---------------------------------------------------------------------------
const TIMEOUTS = {
  // A cold `cgc manifest` on this adapter's reference machine took 8.4 s
  // (Python import cache empty); warm runs take under 1 s. 3 s made doctor
  // report "manifest probe failed" after any idle period and silently turned
  // every advisory off, so the budget covers a cold start.
  manifest:      15_000,
  blast_radius:   2_000,
  review_packet:  5_000,
  audit:        180_000,
  index:         30_000,
  advise:           200,
  drift_check:    2_000,
  sync_check:     5_000,
  health:         5_000,
}
const DEFAULT_TIMEOUT = 10_000

// A [cgraph.timeouts] table in .btrain/project.toml overrides any of the
// budgets above per command kind, in ms, for example `advise = "1000"` on a
// slow machine. The TOML reader returns numbers as strings, so both forms are
// accepted; anything that is not a positive integer keeps the default.
// Node's timers hold at most 2^31 - 1 ms and fire after 1 ms for anything
// larger, so a bigger value also keeps the default.
const MAX_TIMER_MS = 2_147_483_647

function resolveTimeouts(overrides) {
  const resolved = { ...TIMEOUTS }
  for (const kind of Object.keys(TIMEOUTS)) {
    const raw = overrides?.[kind]
    const isDigitString = typeof raw === "string" && /^\d+$/.test(raw.trim())
    if (!isDigitString && typeof raw !== "number") continue
    const value = Number(raw)
    if (Number.isInteger(value) && value > 0 && value <= MAX_TIMER_MS) resolved[kind] = value
  }
  return resolved
}
const DAEMON_CONNECT_TIMEOUT = 1_000
const STDERR_MAX_CHARS = 500
const MAX_BUFFER = 10 * 1024 * 1024 // 10 MB

// How many names one artifact tries before giving up. Each try draws a fresh
// random part, so a second try means an exact collision and a third is already
// vanishingly unlikely; the limit is only there so a filesystem that answers
// EEXIST for some other reason cannot spin forever.
const ARTIFACT_NAME_ATTEMPTS = 8

// What `link` reports on a filesystem that cannot give one file two names.
const NO_HARD_LINKS = new Set(["EPERM", "ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EMLINK", "EXDEV"])

// ---------------------------------------------------------------------------
// Binary resolution
// ---------------------------------------------------------------------------

/**
 * Resolve the cgraph binary path.
 *   1. [cgraph].bin_path from project config
 *   2. "cgc" on PATH
 *   3. Compatibility fallbacks: "cgraph", "kkg", "codegraphcontext"
 */
async function resolveBinary(config) {
  const cgraphConfig = config?.cgraph || {}

  if (cgraphConfig.bin_path) {
    if (await isExecutable(cgraphConfig.bin_path)) {
      return cgraphConfig.bin_path
    }
    return null
  }

  for (const name of ["cgc", "cgraph", "kkg", "codegraphcontext"]) {
    const resolved = await whichBinary(name)
    if (resolved) return resolved
  }

  return null
}

async function whichBinary(name) {
  try {
    const { stdout } = await execFileAsync("which", [name], { timeout: 2_000 })
    const p = stdout.trim()
    return p || null
  } catch {
    return null
  }
}

async function isExecutable(filePath) {
  try {
    await fs.access(filePath, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Manifest probe — discover available commands
// ---------------------------------------------------------------------------

/** @returns {import("./cgraph_adapter.mjs").AdapterResult} */
async function probeManifest(binPath, project, timeouts = TIMEOUTS) {
  const args = ["manifest", "--json"]
  if (project) args.push("--project", project)
  return execCommand(binPath, args, "manifest", { timeouts })
}

/**
 * Check whether a specific command is available in the manifest.
 * @param {object} manifest - Parsed manifest payload
 * @param {string} commandName - Command to check (e.g. "review-packet")
 */
function hasCommand(manifest, commandName) {
  if (!manifest?.commands) return false
  return manifest.commands.some((c) => c.name === commandName)
}

// ---------------------------------------------------------------------------
// Daemon communication
// ---------------------------------------------------------------------------

const DEFAULT_SOCKET = path.join(
  process.env.HOME || "/tmp",
  ".cache", "cgraph", "ipc.sock",
)

/**
 * Try to send a command to the warm daemon via Unix socket.
 * Returns null if the daemon is unreachable or unusable (fail-open).
 *
 * @param {string} socketPath - Daemon socket, or falsy for DEFAULT_SOCKET
 * @param {string} command
 * @param {string[]} args
 * @param {number} [timeoutMs] - Whole budget for connecting AND answering.
 *   Defaults to DAEMON_CONNECT_TIMEOUT. A caller whose own budget is smaller
 *   than a second must pass its share here, or a daemon that accepts the
 *   connection and then says nothing spends a full second of it.
 * @returns {Promise<object|null>} The parsed answer, or null
 */
async function tryDaemon(socketPath, command, args, timeoutMs = DAEMON_CONNECT_TIMEOUT) {
  socketPath = socketPath || DEFAULT_SOCKET
  const limit = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? Math.ceil(timeoutMs)
    : DAEMON_CONNECT_TIMEOUT

  return new Promise((resolve) => {
    let client = null
    let timer = null
    let settled = false

    // Every exit runs through here, so the timer is always cleared and the
    // socket always destroyed -- on the answer, on the time limit, on an
    // oversized answer and on an error. A leaked timer holds the event loop
    // open long after the caller has moved on.
    const finish = (value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      try { client?.destroy() } catch { /* already gone */ }
      resolve(value)
    }

    try {
      client = net.createConnection({ path: socketPath }, () => {
        try {
          client.write(JSON.stringify({ command, args }) + "\n")
        } catch {
          finish(null)
        }
      })
    } catch {
      resolve(null)
      return
    }

    timer = setTimeout(() => finish(null), limit)

    // Answers are collected as bytes and decoded once at the end: a multi-byte
    // character can straddle two packets, and decoding each packet on its own
    // turns the halves into replacement characters that silently corrupt the
    // payload.
    const chunks = []
    let size = 0

    client.on("data", (chunk) => {
      size += chunk.length
      if (size > MAX_BUFFER) {
        finish(null) // an answer this large is not worth buffering; use the CLI
        return
      }
      chunks.push(chunk)
    })
    client.on("end", () => {
      let parsed = null
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"))
      } catch {
        parsed = null
      }
      finish(parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null)
    })
    client.on("close", () => finish(null))
    client.on("error", () => finish(null))
  })
}

// The ways a daemon says "I do not know that command". Compared after
// normalizing: lowercased, every run of non-alphanumeric characters folded to
// a single space, ends trimmed -- so `UNKNOWN_COMMAND`, `unknown-command` and
// `Unknown command.` all arrive here as `unknown command`.
const UNKNOWN_COMMAND_ANSWERS = [
  "unknown",
  "unknown command",
  "unknown subcommand",
  "unknown method",
  "unsupported",
  "unsupported command",
  "unsupported operation",
  "command not found",
  "method not found",
  "no such command",
  "not implemented",
  "unimplemented",
]

// The multi-word forms also match inside a longer sentence ("Error: unknown
// command 'advise'"). The bare words do not: "audit failed, unknown standard
// id C99" is a real verdict, not a missing command.
const UNKNOWN_COMMAND_PHRASES = UNKNOWN_COMMAND_ANSWERS
  .filter((form) => form.includes(" "))
  .map((form) => form.split(" "))

function normalizeDaemonReason(value) {
  if (typeof value !== "string") return ""
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()
}

/**
 * The words of a daemon reason, for whole-word phrase matching.
 *
 * A value with no whitespace is an error code, where `-` and `_` only join its
 * parts: `unknown-command` and `ERR_UNSUPPORTED_COMMAND` are word lists.
 *
 * A value with whitespace is a sentence, and there a hyphen binds a compound
 * into a single word. That distinction is the whole point of this function:
 * "Unknown command-line option: --require-hard-zero" names the word
 * `command-line`, not `command`. It is a rejected flag -- a real verdict --
 * and matching it as "unknown command" re-ran the command and replaced the
 * daemon's answer with the second run's.
 */
function daemonReasonWords(value) {
  if (typeof value !== "string") return []
  const lowered = value.toLowerCase().trim()
  if (!lowered) return []
  const separator = /\s/.test(lowered) ? /[^a-z0-9-]+/ : /[^a-z0-9]+/
  return lowered
    .split(separator)
    .map((word) => word.replace(/^-+|-+$/g, "")) // "--scope" and a lone dash
    .filter(Boolean)
}

/** Does `words` hold `phrase`'s words next to each other, in order? */
function containsPhrase(words, phrase) {
  for (let i = 0; i + phrase.length <= words.length; i++) {
    if (phrase.every((word, offset) => words[i + offset] === word)) return true
  }
  return false
}

/**
 * Should execCommand run the subprocess after this daemon answer?
 *
 * Only two answers deserve a second run: nothing usable came back, and the
 * daemon said it does not know the command (an older daemon against a newer
 * btrain). Every other `ok: false` is a real result -- an audit with hard
 * violations, a blast-radius the graph could not resolve -- and re-running it
 * as a subprocess would double the work and report the same failure twice.
 *
 * @param {unknown} answer - Whatever the daemon returned, already parsed
 * @returns {boolean}
 */
function daemonAnswerNeedsSubprocess(answer) {
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) return true
  if (answer.ok !== false) return false

  for (const field of ["code", "error"]) {
    const reason = normalizeDaemonReason(answer[field])
    if (!reason) continue
    if (UNKNOWN_COMMAND_ANSWERS.includes(reason)) return true
    const words = daemonReasonWords(answer[field])
    if (UNKNOWN_COMMAND_PHRASES.some((phrase) => containsPhrase(words, phrase))) return true
  }
  return false
}

// ---------------------------------------------------------------------------
// Command execution — daemon-first with subprocess fallback
// ---------------------------------------------------------------------------

/**
 * Execute a cgraph command. Tries daemon first, falls back to subprocess.
 *
 * @param {string} binPath - Resolved cgraph binary path
 * @param {string[]} args - CLI arguments (e.g. ["audit", "--scope", "lane"])
 * @param {string} kind - Command kind for timeout lookup
 * @param {object} [opts]
 * @param {string} [opts.socketPath] - Override daemon socket path
 * @param {boolean} [opts.skipDaemon] - Force subprocess-only
 * @param {string} [opts.cwd] - Working directory
 * @param {object} [opts.env] - Extra environment variables
 * @param {object} [opts.timeouts] - Per-kind budgets from resolveTimeouts
 * @returns {AdapterResult}
 */
async function execCommand(binPath, args, kind, opts = {}) {
  const timeout = opts.timeouts?.[kind] || TIMEOUTS[kind] || DEFAULT_TIMEOUT
  const start = Date.now()

  // Try daemon first unless skipped. The daemon is an optimization, so it gets
  // at most half the command's budget -- and never more than the fixed connect
  // ceiling. Without that share, `advise`, whose whole budget is 200 ms, spent
  // a full second on a socket that accepted the connection and never answered.
  if (!opts.skipDaemon) {
    const daemonBudget = Math.max(1, Math.min(DAEMON_CONNECT_TIMEOUT, Math.floor(timeout / 2)))
    const daemonResult = await tryDaemon(opts.socketPath, args[0], args.slice(1), daemonBudget)
    if (!daemonAnswerNeedsSubprocess(daemonResult)) {
      const latency = Date.now() - start
      const ok = daemonResult.ok !== false
      return {
        ok,
        kind,
        payload: daemonResult,
        timed_out: false,
        unavailable: false,
        stderr_summary: "",
        latency_ms: latency,
        source: "daemon",
      }
    }
  }

  // Subprocess fallback. It gets whatever is left of the budget, and never
  // less than half of it, so the daemon probe can never leave it no time to
  // run in at all.
  const subprocessTimeout = Math.max(Math.ceil(timeout / 2), timeout - (Date.now() - start))

  try {
    const { stdout, stderr } = await execFileAsync(binPath, args, {
      cwd: opts.cwd || process.cwd(),
      env: { ...process.env, ...opts.env },
      timeout: subprocessTimeout,
      maxBuffer: MAX_BUFFER,
    })

    const latency = Date.now() - start
    let payload = null
    try {
      payload = JSON.parse(stdout)
    } catch {
      // stdout wasn't valid JSON
    }

    // Malformed stdout (no parseable JSON) is a failure, not ok
    const ok = payload !== null && payload.ok !== false
    return {
      ok,
      kind,
      payload,
      timed_out: false,
      unavailable: false,
      stderr_summary: (stderr || "").slice(0, STDERR_MAX_CHARS),
      latency_ms: latency,
      source: "subprocess",
    }
  } catch (error) {
    const latency = Date.now() - start
    // execFile also kills the child when it writes past maxBuffer. That kill
    // has nothing to do with the clock, so reporting it as a timeout tells the
    // caller to raise a budget that was never the problem.
    const overflowed = error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
    const timedOut = !overflowed && Boolean(error.killed || /timed out/i.test(error.message || ""))

    // Try to parse stdout even on non-zero exit (cgraph returns JSON on command failures)
    let payload = null
    if (error.stdout) {
      try { payload = JSON.parse(error.stdout) } catch { /* ignore */ }
    }

    // unavailable = binary not found (ENOENT) or spawn failure, NOT a non-zero exit
    // Non-zero exit with valid JSON payload is a normal command failure (e.g. audit hard violations)
    const isSpawnFailure = error.code === "ENOENT" || error.code === "EACCES"
    return {
      ok: false,
      kind,
      payload,
      timed_out: timedOut,
      unavailable: isSpawnFailure,
      stderr_summary: (error.stderr || error.message || "").slice(0, STDERR_MAX_CHARS),
      latency_ms: latency,
      source: "subprocess",
    }
  }
}

/**
 * The file names worth handing to `index`, in the order they were given.
 *
 * A lane's locked-file list can repeat a path and can hold empty entries (a
 * trailing comma in `--files`, a blank line in a lock table). Indexing those
 * spends the shared budget on a repeat of work already done, or on a call that
 * can only fail.
 */
function indexTargets(files) {
  const targets = new Set()
  for (const raw of files || []) {
    if (typeof raw !== "string") continue
    const file = raw.trim()
    if (file) targets.add(file)
  }
  return [...targets]
}

// ---------------------------------------------------------------------------
// High-level adapter API
// ---------------------------------------------------------------------------

/**
 * Create an adapter instance bound to a repo.
 *
 * @param {string} repoRoot - Absolute path to the repo
 * @param {object} config - Parsed .btrain/project.toml config
 * @returns {CgraphAdapter | null} - null if cgraph is not available
 */
async function createAdapter(repoRoot, config) {
  const cgraphConfig = config?.cgraph || {}
  if (cgraphConfig.enabled === false) return null
  // spec 022: [features].cgraph = false turns the whole integration off.
  if (config?.features?.cgraph === false) return null

  const binPath = await resolveBinary(config)
  if (!binPath) return null

  const manifestResult = await probeManifest(binPath, cgraphConfig.project, resolveTimeouts(cgraphConfig.timeouts))
  if (!manifestResult.ok) return null

  return new CgraphAdapter(repoRoot, config, binPath, manifestResult.payload)
}

class CgraphAdapter {
  constructor(repoRoot, config, binPath, manifest) {
    this.repoRoot = repoRoot
    this.config = config
    this.cgraphConfig = config?.cgraph || {}
    this.binPath = binPath
    this.manifest = manifest
    this._socketPath = this.cgraphConfig.socket_path || DEFAULT_SOCKET
    this._timeouts = resolveTimeouts(this.cgraphConfig.timeouts)
  }

  // ---- Capability checks ----

  supports(commandName) {
    return hasCommand(this.manifest, commandName)
  }

  // ---- Core commands ----

  async blastRadius(files, laneId, locksJson = null) {
    const args = ["blast-radius", "--files", files.join(",")]
    if (laneId) args.push("--lane", laneId)
    if (locksJson) args.push("--locks-json", JSON.stringify(locksJson))
    return flagInconclusiveBlastRadius(await this._exec(args, "blast_radius"))
  }

  async reviewPacket(opts = {}) {
    const args = ["review-packet"]
    if (opts.base) args.push("--base", opts.base)
    if (opts.head) args.push("--head", opts.head)
    if (opts.files?.length) args.push("--files", opts.files.join(","))
    if (opts.maxNodes) args.push("--max-nodes", String(opts.maxNodes))
    if (opts.project) args.push("--project", opts.project)
    return this._exec(args, "review_packet")
  }

  async audit(opts = {}) {
    // Incrementally re-index in-scope files so audit rules see the current
    // working tree, not stale graph state. Best-effort: index failures do
    // not block audit; audit reports against whatever the graph currently has.
    const index = opts.files?.length ? await this._indexFiles(indexTargets(opts.files)) : null

    const args = ["audit", "--format", "json"]
    if (opts.scope) args.push("--scope", opts.scope)
    if (opts.files?.length) args.push("--files", opts.files.join(","))
    if (opts.profile) args.push("--profile", opts.profile)
    if (opts.requireHardZero) args.push("--require-hard-zero")
    if (opts.project) args.push("--project", opts.project)
    const result = await this._exec(args, "audit")
    return index ? { ...result, index } : result
  }

  /**
   * Index files one at a time under a single shared budget.
   *
   * Fanning these out with Promise.all started one cgraph process per in-scope
   * file at the same moment, all writing the same graph store, and each one
   * carrying the full `index` budget -- so a 40-file lane could hold 40
   * processes for 30 s apiece. One at a time, inside one budget, keeps the
   * whole step bounded by `index` no matter how many files are in scope.
   *
   * @param {string[]} files - Already de-duplicated, non-empty file names
   * @returns {{indexed: number, failed: number, skipped: number}}
   */
  async _indexFiles(files) {
    const budget = this._timeouts.index || TIMEOUTS.index
    const deadline = Date.now() + budget
    let indexed = 0
    let failed = 0
    let skipped = 0

    for (let i = 0; i < files.length; i++) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        skipped = files.length - i
        break
      }
      // Cap the call at what is left of the shared budget, so one slow file
      // cannot spend the next file's time as well.
      const result = await this._indexFile(files[i], remaining)
      if (result?.ok) indexed += 1
      else failed += 1
    }

    return { indexed, failed, skipped }
  }

  async _indexFile(file, timeoutMs) {
    return this._exec(["index", file], "index", { timeoutMs })
  }

  async advise(situation, opts = {}, legacyContext = null) {
    const laneId =
      typeof opts === "string"
        ? opts
        : (opts && typeof opts === "object" && !Array.isArray(opts) ? opts.laneId : "")
    const context =
      typeof opts === "string"
        ? legacyContext
        : (opts && typeof opts === "object" && !Array.isArray(opts) ? opts.context : null)
    const args = ["advise", situation]
    if (context && typeof context === "object" && !Array.isArray(context) && Object.keys(context).length > 0) {
      args.push("--context", JSON.stringify(context))
    }
    if (laneId) args.push("--lane", laneId)
    return this._exec(args, "advise")
  }

  async driftCheck(opts = {}, legacyLaneId = "", legacySince = "") {
    const normalized = Array.isArray(opts)
      ? { files: opts, laneId: legacyLaneId, since: legacySince }
      : (opts || {})
    const args = ["drift-check"]
    if (normalized.files?.length) args.push("--files", normalized.files.join(","))
    if (normalized.since) args.push("--since", normalized.since)
    if (normalized.laneId) args.push("--lane", normalized.laneId)
    return this._exec(args, "drift_check")
  }

  async syncCheck(opts = {}) {
    const args = ["sync-check"]
    if (opts.sourceDir) args.push("--source-dir", String(opts.sourceDir))
    return this._exec(args, "sync_check")
  }

  async health() {
    return this._exec(["health"], "health")
  }

  // ---- Artifact persistence ----

  /**
   * Persist a review-packet artifact for a lane's needs-review transition.
   * Returns the path an event should carry (relative to repoRoot, absolute
   * where the artifact lands outside it) or null on failure.
   */
  async persistReviewPacket(laneId, payload) {
    return this._persistArtifact("review-packets", laneId, payload)
  }

  /**
   * Persist an audit summary artifact for a lane's needs-review transition.
   * Returns the path an event should carry (relative to repoRoot, absolute
   * where the artifact lands outside it) or null on failure.
   */
  async persistAuditSummary(laneId, payload) {
    return this._persistArtifact("audits", laneId, payload)
  }

  /**
   * Build the structured event metadata object for a handoff event.
   * @param {object} results - { reviewPacket, audit, blastRadius }
   * @param {string} graphMode - e.g. "working/a", "shared-working"
   * @returns {object} - Event metadata conforming to adapter-event-metadata.json
   */
  buildEventMetadata(results, graphMode) {
    const meta = { status: "ok", latency_ms: {} }

    if (results.reviewPacket) {
      const r = results.reviewPacket
      if (r.unavailable || r.timed_out) {
        meta.status = "degraded"
        meta.degraded_reason = r.timed_out ? "review-packet timed out" : "review-packet unavailable"
        meta.degraded_producer = "review-packet"
      } else if (!r.ok || !r.payload) {
        // Everything else the command can do. `unavailable` is set only for
        // ENOENT/EACCES, so the most ordinary failure -- a non-zero exit, or
        // stdout that does not parse -- landed here with status still "ok" and
        // no packet produced. The reviewer was told cgraph was healthy while
        // the packet they were sent to read did not exist.
        if (meta.status === "ok") {
          meta.status = "degraded"
          meta.degraded_reason = "review-packet produced no readable packet"
          meta.degraded_producer = "review-packet"
        }
      }
      if (r.ok && r.payload) {
        meta.review_packet = {
          path: results.reviewPacketArtifact || "",
          source: r.payload.source || "unknown",
          touched_nodes: Array.isArray(r.payload.touched_nodes) ? r.payload.touched_nodes.length : 0,
          advisory_count: Array.isArray(r.payload.advisories) ? r.payload.advisories.length : 0,
          truncated: r.payload.truncated || false,
        }
      }
      meta.latency_ms.review_packet = r.latency_ms
    }

    if (results.audit) {
      const a = results.audit
      if (a.ok && a.payload) {
        meta.audit = {
          path: results.auditArtifact || "",
          warn: a.payload.counts?.warn || 0,
          hard: a.payload.counts?.hard || 0,
          standards_evaluated: a.payload.standards_evaluated || 0,
        }
      } else if (meta.status === "ok") {
        // `!a.ok` was the only degrade branch, so an `ok` result carrying no
        // payload fell through as healthy.
        meta.status = "degraded"
        meta.degraded_reason = a.timed_out
          ? "audit timed out"
          : a.ok
            ? "audit returned no payload"
            : "audit failed"
        meta.degraded_producer = "audit"
      }
      meta.latency_ms.audit = a.latency_ms
    }

    if (results.blastRadius) {
      const b = results.blastRadius
      if (b.ok && b.blast_radius_inconclusive) {
        // No entities matched, so the summary's zeros describe nothing. Publishing
        // them as a blast_radius block is what made an unchecked lock look clean.
        meta.status = "degraded"
        meta.degraded_reason = b.inconclusive_reason || "blast-radius inconclusive"
        meta.degraded_producer = "blast-radius"
      } else if (b.ok && b.payload?.summary) {
        meta.blast_radius = {
          nodes_in_scope: b.payload.summary.nodes_in_scope || 0,
          transitive_callers: b.payload.summary.transitive_callers || 0,
          transitive_callees: b.payload.summary.transitive_callees || 0,
          lock_overlaps: b.payload.summary.lock_overlaps || 0,
        }
      } else if (meta.status === "ok") {
        // The claim path's only producer of persisted metadata. Without this an
        // unreadable blast-radius answer persisted `{"status":"ok"}` on the
        // claim event -- the pre-lock collision check this branch exists to
        // repair, reading as clean off an answer btrain could not parse. The
        // live path grew this catch-all; the persisted path did not.
        meta.status = "degraded"
        meta.degraded_reason = b.timed_out
          ? "blast-radius timed out"
          : b.ok
            ? "blast-radius returned a payload with no summary"
            : "blast-radius unavailable"
        meta.degraded_producer = "blast-radius"
      }
      meta.latency_ms.blast_radius = b.latency_ms
    }

    if (Array.isArray(results.freshAdvisories) && results.freshAdvisories.length > 0) {
      meta.fresh_advisories = results.freshAdvisories
    }

    if (Array.isArray(results.resolvedAdvisories) && results.resolvedAdvisories.length > 0) {
      meta.resolved_advisories = results.resolvedAdvisories
    }

    if (graphMode) meta.graph_mode = graphMode

    return meta
  }

  // ---- Doctor / health summary ----

  /**
   * Produce a compact health summary for `btrain doctor`.
   * Does NOT require KùzuDB access.
   */
  async doctorSummary() {
    const issues = []
    const info = []

    info.push(`cgraph binary: ${this.binPath}`)
    info.push(`commands: ${this.manifest.total_commands}`)
    if (this.cgraphConfig.project) {
      info.push(`project: ${this.cgraphConfig.project}`)
    }
    if (this.cgraphConfig.source_checkout) {
      try {
        await fs.access(this.cgraphConfig.source_checkout)
        info.push(`source checkout: ${this.cgraphConfig.source_checkout}`)
      } catch {
        issues.push(`source checkout missing: ${this.cgraphConfig.source_checkout}`)
      }
    }

    // Check daemon reachability
    const daemonResult = await tryDaemon(this._socketPath, "ping", [])
    if (daemonResult) {
      info.push("daemon: reachable")
    } else {
      info.push("daemon: not running (subprocess fallback active)")
    }

    // Check artifact directory is writable
    const artifactRoot = path.join(resolveStateRoot(this.repoRoot), ".btrain", "artifacts", "cgraph")
    try {
      await fs.mkdir(artifactRoot, { recursive: true })
      info.push("artifact dir: writable")
    } catch {
      issues.push(`artifact dir not writable: ${artifactRoot}`)
    }

    if (this.supports("sync-check")) {
      const syncResult = await this.syncCheck({ sourceDir: this.cgraphConfig.source_checkout })
      if (syncResult.ok && syncResult.payload) {
        if (syncResult.payload.skipped) {
          info.push(`sync-check: skipped (${syncResult.payload.reason || "not applicable"})`)
        } else {
          info.push(`upstream lag: ${Number(syncResult.payload.behind_by) || 0} commit(s)`)
          if (Array.isArray(syncResult.payload.new_commits) && syncResult.payload.new_commits.length > 0) {
            const latestCommit = syncResult.payload.new_commits[0]
            info.push(`latest upstream commit: ${latestCommit.subject || latestCommit.sha || "(unknown)"}`)
          }
        }
      } else if (syncResult.timed_out) {
        issues.push("sync-check timed out")
      } else if (!syncResult.unavailable) {
        issues.push("sync-check failed")
      }
    }

    return { ok: issues.length === 0, issues, info }
  }

  // ---- Startup summary ----

  /**
   * Produce a compact cgraph summary for `btrain startup`.
   * Returns null if nothing notable to report.
   */
  async startupSummary() {
    const lines = []

    // Quick health check
    const healthResult = this.supports("health") ? await this.health() : null
    if (healthResult?.ok && healthResult.payload) {
      const grade = healthResult.payload.grade
      if (grade) lines.push(`graph health: ${grade}`)
      if (healthResult.payload.stale_index) {
        lines.push("⚠ graph index may be stale")
      }
    }

    if (this.supports("sync-check")) {
      const syncResult = await this.syncCheck({ sourceDir: this.cgraphConfig.source_checkout })
      if (syncResult?.ok && syncResult.payload) {
        if (syncResult.payload.skipped) {
          lines.push(`sync-check: skipped (${syncResult.payload.reason || "not applicable"})`)
        } else {
          const behindBy = Number(syncResult.payload.behind_by) || 0
          const upstream = syncResult.payload.upstream || "upstream"
          lines.push(
            behindBy > 0
              ? `sync-check: ${behindBy} commit${behindBy === 1 ? "" : "s"} behind ${upstream}`
              : `sync-check: up to date with ${upstream}`,
          )
        }
      } else if (syncResult && !syncResult.ok) {
        lines.push("sync-check: unavailable")
      }
    }

    return lines.length > 0 ? lines : null
  }

  // ---- Internal helpers ----

  /**
   * @param {string[]} args - Not mutated: callers may reuse or retry with it
   * @param {string} kind - Timeout-budget key
   * @param {object} [opts]
   * @param {number} [opts.timeoutMs] - Budget for this one call, overriding `kind`
   */
  async _exec(args, kind, opts = {}) {
    const project = this.cgraphConfig.project
    const argv = project && !args.includes("--project")
      ? [...args, "--project", project]
      : [...args]
    const timeoutMs = opts.timeoutMs
    const timeouts = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? { ...this._timeouts, [kind]: Math.ceil(timeoutMs) }
      : this._timeouts
    return execCommand(this.binPath, argv, kind, {
      socketPath: this._socketPath,
      cwd: this.repoRoot,
      timeouts,
    })
  }

  /**
   * The millisecond stamp an artifact name starts with.
   *
   * A seam: tests freeze it to put many artifacts in one millisecond, which is
   * the collision this naming exists to survive.
   */
  _artifactTimestamp() {
    return new Date().toISOString().replace(/[:.]/g, "-").slice(0, -1)
  }

  /**
   * The random part between the stamp and `-needs-review.json`.
   *
   * A seam: tests make it repeat, to drive the retry.
   */
  _artifactSuffix() {
    return randomBytes(4).toString("hex")
  }

  /**
   * Give the finished temporary file its published name.
   *
   * A seam: tests make it fail the way a filesystem without hard links does.
   */
  _hardLink(from, to) {
    return fs.link(from, to)
  }

  /**
   * Put a finished file in place under its published name, in one step.
   *
   * A seam: tests look at the destination at the one moment it is not there.
   */
  _rename(from, to) {
    return fs.rename(from, to)
  }

  /**
   * Write one artifact and return how an event should name it.
   *
   * The name used to be the millisecond alone, so two artifacts of one lane
   * inside one millisecond shared a file: the second overwrote the first while
   * the first lane event still pointed at it, and the reviewer opened evidence
   * that was no longer theirs. A random part makes the names distinct, and the
   * exclusive create makes "distinct" a fact rather than a hope -- whoever
   * loses the race is told so and draws again.
   *
   * @returns {Promise<string|null>} The path for the event, or null on any
   *   failure (this is fail-open: a missing artifact degrades messaging, it
   *   never blocks a lane).
   */
  async _persistArtifact(category, laneId, payload) {
    if (!payload) return null
    // The lane id becomes a folder name. One that holds a separator, or is `.`
    // or `..`, would put a lane's evidence somewhere else entirely.
    if (!isUsableLaneSegment(laneId)) return null

    let tempPath = null
    try {
      const dir = path.join(
        resolveStateRoot(this.repoRoot), ".btrain", "artifacts", "cgraph",
        category, `lane-${laneId}`,
      )
      await fs.mkdir(dir, { recursive: true })

      // The payload is written under a name nothing points at and only then
      // put in place, in one step, so a reader following the event's path
      // never opens a half-written file. The temp name carries the pid and its
      // own random part: two processes persisting at once must not collide
      // here either.
      tempPath = path.join(dir, `.tmp-${process.pid}-${randomBytes(6).toString("hex")}`)
      await fs.writeFile(tempPath, JSON.stringify(payload, null, 2), { flag: "wx" })

      const filePath = await this._placeArtifact(tempPath, dir)
      return filePath ? artifactPathForEvent(this.repoRoot, filePath) : null
    } catch {
      return null
    } finally {
      // On success this drops the second name of a linked file, leaving the
      // artifact; on failure it drops the whole thing.
      if (tempPath) await fs.rm(tempPath, { force: true }).catch(() => {})
    }
  }

  /**
   * Publish `tempPath` under a name no other artifact of this lane holds.
   *
   * @param {string} tempPath - The finished file, written but not yet named
   * @param {string} dir - The lane's artifact folder
   * @returns {Promise<string|null>} The published path, or null if every name
   *   this tried was taken
   */
  async _placeArtifact(tempPath, dir) {
    const stamp = this._artifactTimestamp()
    for (let attempt = 0; attempt < ARTIFACT_NAME_ATTEMPTS; attempt++) {
      const name = `${stamp}-${this._artifactSuffix()}`
      const filePath = path.join(dir, artifactFileName(name))
      try {
        // link never replaces an existing name: it fails with EEXIST, which is
        // exactly the "someone got there first" answer a retry needs.
        await this._hardLink(tempPath, filePath)
        return filePath
      } catch (error) {
        if (error.code === "EEXIST") continue
        if (!NO_HARD_LINKS.has(error.code)) throw error

        // A filesystem with no hard links (some network and container mounts).
        const placed = await this._placeWithoutHardLink(tempPath, dir, name)
        if (placed === null) continue
        return placed
      }
    }
    return null
  }

  /**
   * Publish where one file cannot have two names.
   *
   * rename puts the finished file in place in one step, but unlike link it
   * also replaces whatever the name already holds, so the name has to be
   * claimed first. The claim is not an empty `-needs-review.json`: that name
   * is one a lane event points at, so a reader following the event would open
   * it as damaged evidence, and a process that stopped before its rename would
   * leave it there for good. The claim is a dot-prefixed copy of the finished
   * file instead -- a name no event carries and no reader looks for, holding
   * the whole payload, so the published name goes from absent to complete.
   *
   * The exclusive copy keeps another process of the same millisecond off this
   * name while the rename happens; the existence check covers a name an
   * earlier artifact already published and then released.
   *
   * @param {string} tempPath - The finished file
   * @param {string} dir - The lane's artifact folder
   * @param {string} name - Stamp and random part, without the suffix
   * @returns {Promise<string|null>} The published path, or null if this name
   *   is taken and the caller should draw another
   */
  async _placeWithoutHardLink(tempPath, dir, name) {
    const filePath = path.join(dir, artifactFileName(name))
    const claimPath = path.join(dir, `.claim-${name}.json`)
    try {
      await fs.copyFile(tempPath, claimPath, fsConstants.COPYFILE_EXCL)
    } catch (error) {
      if (error.code === "EEXIST") return null
      throw error
    }
    try {
      if (await pathExists(filePath)) return null
      await this._rename(claimPath, filePath)
      return filePath
    } finally {
      // Nothing to drop once the rename moved the claim onto the artifact;
      // on every other way out this is the claim itself.
      await fs.rm(claimPath, { force: true }).catch(() => {})
    }
  }
}

/**
 * The published file name for an artifact's stamp-and-random part.
 *
 * `-needs-review.json` is the part readers recognise, so it belongs in one
 * place: whatever carries this ending is evidence an event can point at.
 */
function artifactFileName(name) {
  return `${name}-needs-review.json`
}

/** Is there anything at `target`, file or otherwise? */
async function pathExists(target) {
  try {
    await fs.lstat(target)
    return true
  } catch {
    return false
  }
}

/**
 * Can `laneId` stand on its own as a folder name?
 *
 * The lane id is joined into the artifact path as `lane-<id>`, so a separator
 * or a `..` would write a lane's evidence outside the folder that names it --
 * and `path.join` would quietly accept it. Anything unusable here is refused
 * like every other failure in _persistArtifact: with a null, never a throw.
 */
function isUsableLaneSegment(laneId) {
  if (typeof laneId !== "string" || !laneId.trim()) return false
  if (laneId === "." || laneId === "..") return false
  if (laneId.includes("/") || laneId.includes("\\") || laneId.includes("\0")) return false
  return true
}

/**
 * How a lane event should name an artifact that was written to `filePath`.
 *
 * Lane state belongs to the repository, not to one checkout of it, so from a
 * linked worktree the artifact lands in the main checkout (resolveStateRoot)
 * -- outside repoRoot. `path.relative` answers `../../main/.btrain/...` there:
 * a path that resolves from the wrong place for anyone reading it from the
 * repository root, and from nowhere at all once `git worktree remove` has run.
 * Those get the absolute path, which stays true wherever it is read.
 *
 * Everything inside repoRoot keeps the relative form that handoff output has
 * always printed, and that resolves from the repository root.
 */
function artifactPathForEvent(repoRoot, filePath) {
  const relative = path.relative(path.resolve(repoRoot), filePath)
  const escapes = !relative
    || relative === ".."
    || relative.startsWith(`..${path.sep}`)
    || path.isAbsolute(relative)
  return escapes ? filePath : relative
}

// ---------------------------------------------------------------------------
// Convenience: fail-open wrapper for integration points
// ---------------------------------------------------------------------------

/**
 * Run an adapter operation, returning a degraded result on any failure.
 * Never throws. btrain commands should wrap cgraph calls in this.
 */
async function failOpen(fn) {
  try {
    return await fn()
  } catch {
    return null
  }
}

/**
 * Mark a blast-radius answer that tells btrain nothing about lane collisions.
 *
 * cgraph's blast-radius matches code-entity nodes (Function, Class, Variable,
 * ...) by EXACT path: `WHERE n.path IN [...]`. It never queries File nodes and
 * never expands a directory to its descendants. So `nodes_in_scope: 0` happens
 * for several unrelated reasons:
 *
 *   - the graph has never indexed those files;
 *   - the lock names a directory (`src/`), which no entity path equals;
 *   - the files hold only imports, comments, or constructs cgraph does not model.
 *
 * We deliberately do NOT try to tell these apart, because the payload cannot.
 * The single fact worth acting on is that cgraph returned nothing to reason
 * about, so the collision check is inconclusive rather than clean. btrain must
 * not read "0 overlaps" off an answer with no nodes behind it.
 *
 * The command still ran and the payload is still valid, so `ok` and
 * `unavailable` are left alone: those mean "the call worked" and "the binary
 * was missing". This is a third state, and it gets its own flag.
 *
 * @param {AdapterResult|null} result
 * @returns {AdapterResult|null}
 */
function flagInconclusiveBlastRadius(result) {
  const summary = result?.payload?.summary
  if (!result?.ok || !summary) return result

  const requested = summary.files_requested || 0
  if (requested === 0) return result

  const inScope = summary.nodes_in_scope || 0
  const callers = summary.transitive_callers || 0
  const callees = summary.transitive_callees || 0
  const overlaps = summary.lock_overlaps || 0
  const crossModule = Array.isArray(result.payload.cross_module_impact)
    ? result.payload.cross_module_impact.length
    : 0

  // cgraph computes `lock_overlaps` purely from the transitive caller and callee
  // lists (`_detect_lock_overlaps(callers, callees, locks, lane)`), which come
  // from CALLS edges. `nodes_in_scope` comes from a separate query over entity
  // nodes. Node presence therefore says nothing about whether the overlap
  // computation had any edges to work with.
  //
  // An earlier version of this guard used `nodes_in_scope > 0` as the
  // conclusiveness test, which is the wrong field: a graph holding entities but
  // no CALLS edges -- exactly what btrain has today -- answered "0 overlaps" and
  // read as conclusive. Adding tsconfig.json makes that state MORE likely, not
  // less, by moving the repo from "no entities" to "entities, few edges".
  //
  // Require positive evidence that the traversal produced something: any caller,
  // callee or overlap, or cross-module impact, which cgraph derives from IMPORTS
  // edges and is thus an independent witness that relationships exist at all.
  if (callers > 0 || callees > 0 || overlaps > 0 || crossModule > 0) return result

  const detail = inScope > 0
    ? `cgraph matched ${inScope} entit${inScope === 1 ? "y" : "ies"} for the ${requested} locked path(s) `
      + "but produced no call edges, so its overlap count was computed from nothing. "
      + "A genuine leaf file is indistinguishable from an unindexed one here."
    : `cgraph matched no code entities for the ${requested} locked path(s). `
      + "It matches entity paths exactly and does not expand directories, so this "
      + "is not evidence that the paths are collision-free."

  return {
    ...result,
    blast_radius_inconclusive: true,
    inconclusive_reason:
      detail + " Re-index, or lock files rather than directories, before trusting a clean result.",
  }
}

export {
  CgraphAdapter,
  createAdapter,
  daemonAnswerNeedsSubprocess,
  execCommand,
  failOpen,
  hasCommand,
  probeManifest,
  resolveBinary,
  resolveTimeouts,
  tryDaemon,
  // Constants for testing
  DEFAULT_TIMEOUT,
  DAEMON_CONNECT_TIMEOUT,
  MAX_BUFFER,
  STDERR_MAX_CHARS,
  TIMEOUTS,
}

/**
 * @typedef {object} AdapterResult
 * @property {boolean} ok
 * @property {string} kind
 * @property {object|null} payload
 * @property {boolean} timed_out
 * @property {boolean} unavailable
 * @property {string} stderr_summary
 * @property {number} latency_ms
 * @property {"daemon"|"subprocess"} source
 */
