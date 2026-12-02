// Spec 023 FR-1, FR-4, FR-8: what btrain knows about each runner executable
// that runs one lab's models. Pure: no I/O, no import of core.mjs.
//
// One entry per executable basename. An executable with no entry (`agent`,
// `cursor-agent`, `npx`, `env`, a shell script) has no lab and no fresh-session
// flags: it gets a lab only from `[agents.labs]`.
//
// Signal patterns ship only with a captured sample under
// test/fixtures/runner-signals/ (implementation plan, "Runner table": no
// sample, no pattern). Each entry names its sample file so the test can check
// the pattern against it. `[review.signals.<executable>]` adds patterns for one
// repository without a release.

export const FAILURE_CLASSES = Object.freeze({
  TOOL_UNAVAILABLE: "tool_unavailable",
  POLICY_BLOCKED: "policy_blocked",
  FAILED: "failed",
})

// How many trailing output lines a pattern is matched against.
export const SIGNAL_TAIL_LINES = 50

function freeze(entry) {
  return Object.freeze({
    ...entry,
    probeArgs: Object.freeze([...entry.probeArgs]),
    freshSessionArgs: Object.freeze([...entry.freshSessionArgs]),
    rejectedFlags: Object.freeze([...entry.rejectedFlags]),
    rejectedFlagPrefixes: Object.freeze([...entry.rejectedFlagPrefixes]),
    rejectedSubcommands: Object.freeze([...entry.rejectedSubcommands]),
    signals: Object.freeze(entry.signals.map((signal) => Object.freeze({ ...signal }))),
  })
}

export const RUNNER_TABLE = Object.freeze({
  claude: freeze({
    lab: "anthropic",
    probeArgs: ["--version"],
    // Spec 017 FR-3: no persisted session in print mode.
    freshSessionArgs: ["--no-session-persistence"],
    freshSessionNeedsId: false,
    rejectedFlags: ["--resume", "-r", "--continue", "-c", "--fork-session", "--from-pr"],
    rejectedFlagPrefixes: [],
    rejectedSubcommands: [],
    signals: [
      {
        class: FAILURE_CLASSES.TOOL_UNAVAILABLE,
        kind: "authentication",
        pattern: /Not logged in\b.*\/login/i,
        sample: "claude-not-logged-in.txt",
      },
    ],
  }),
  codex: freeze({
    lab: "openai",
    probeArgs: ["--version"],
    freshSessionArgs: ["exec", "--ephemeral"],
    freshSessionNeedsId: false,
    rejectedFlags: [],
    rejectedFlagPrefixes: ["--session"],
    rejectedSubcommands: ["resume", "fork"],
    signals: [
      {
        class: FAILURE_CLASSES.TOOL_UNAVAILABLE,
        kind: "quota",
        // The CLI writes a curly apostrophe ("You’ve"); match the stable tail.
        pattern: /hit your usage limit|usage_limit_exceeded/i,
        sample: "codex-usage-limit.txt",
      },
    ],
  }),
  gemini: freeze({
    lab: "google",
    probeArgs: ["--version"],
    // A fresh `--session-id <id>` for each dispatch; the caller supplies the id.
    freshSessionArgs: ["--session-id"],
    freshSessionNeedsId: true,
    rejectedFlags: ["-r", "--resume"],
    rejectedFlagPrefixes: [],
    rejectedSubcommands: [],
    signals: [],
  }),
})

/**
 * Split a runner command line into words, honoring single and double quotes
 * and backslash escapes. Enough for the first word and flag scans; the loop
 * runner in core.mjs keeps its own tokenizer for execution.
 */
export function splitRunnerWords(value) {
  const words = []
  let current = ""
  let quote = ""
  let hasWord = false
  const text = typeof value === "string" ? value : ""
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (quote) {
      if (char === quote) {
        quote = ""
      } else if (char === "\\" && quote === "\"" && index + 1 < text.length) {
        index += 1
        current += text[index]
      } else {
        current += char
      }
      continue
    }
    if (char === "'" || char === "\"") {
      quote = char
      hasWord = true
      continue
    }
    if (char === "\\" && index + 1 < text.length) {
      index += 1
      current += text[index]
      hasWord = true
      continue
    }
    if (/\s/.test(char)) {
      if (hasWord) {
        words.push(current)
        current = ""
        hasWord = false
      }
      continue
    }
    current += char
    hasWord = true
  }
  if (hasWord) {
    words.push(current)
  }
  return words
}

function basenameOf(command) {
  const parts = String(command || "").split(/[\\/]/)
  return parts[parts.length - 1] || ""
}

/**
 * The executable basename of a runner value: `"/opt/bin/codex exec"` is
 * `codex`. A `notify` runner and an empty value have none.
 */
export function runnerExecutable(runnerValue) {
  const words = splitRunnerWords(runnerValue)
  if (words.length === 0) {
    return ""
  }
  if (words.length === 1 && words[0].trim().toLowerCase() === "notify") {
    return ""
  }
  return basenameOf(words[0])
}

/** The table entry for an executable basename, or null. */
export function getRunnerEntry(executable) {
  const key = String(executable || "")
  return Object.hasOwn(RUNNER_TABLE, key) ? RUNNER_TABLE[key] : null
}

/** The lab of an executable that runs one lab's models only, or "". */
export function labOfExecutable(executable) {
  return getRunnerEntry(executable)?.lab || ""
}

/**
 * The fresh-session arguments for a same-lab dispatch (spec 017 FR-3), or null
 * when the table has no entry: such a runner is not dispatched at the
 * same-lab tier. `sessionId` is required for an executable whose entry needs
 * one (gemini).
 */
export function freshSessionArgs(executable, { sessionId = "" } = {}) {
  const entry = getRunnerEntry(executable)
  if (!entry) {
    return null
  }
  if (entry.freshSessionNeedsId) {
    if (!sessionId) {
      throw new Error(`A fresh ${executable} session needs a new session id.`)
    }
    return [...entry.freshSessionArgs, sessionId]
  }
  return [...entry.freshSessionArgs]
}

/**
 * The arguments that would resume or fork an earlier session, which a
 * same-lab attempt must not carry (spec 023 FR-8). Returns the offending
 * tokens, empty when there are none or the executable has no entry.
 */
export function findRejectedRunnerArgs(executable, args = []) {
  const entry = getRunnerEntry(executable)
  if (!entry) {
    return []
  }
  const found = []
  const list = Array.isArray(args) ? args.map(String) : []
  for (const token of list) {
    const flag = token.split("=")[0]
    if (entry.rejectedFlags.includes(flag)) {
      found.push(token)
      continue
    }
    if (entry.rejectedFlagPrefixes.some((prefix) => flag.startsWith(prefix))) {
      found.push(token)
    }
  }
  // A resume subcommand can follow flag values (`codex -m gpt resume`) or
  // another subcommand (`codex exec resume`), so any word equal to one counts.
  for (const token of list) {
    if (entry.rejectedSubcommands.includes(token)) {
      found.push(token)
    }
  }
  return found
}

// Terminal provider quota signatures, used to authorize the local-review
// fallback. Separate from RUNNER_TABLE on purpose:
//
//   * RUNNER_TABLE classifies an exit to pick the next reviewer. A wrong label
//     there costs one attempt. These signatures authorize a review gate, so
//     they must not match a reviewer that merely *wrote about* a quota error.
//   * `agent` (Cursor CLI) still has no table entry, so it still has no lab
//     and no fresh-session flags.
//
// Each signature carries the source of its wording, like the table's samples.
// `anchored` patterns match at the start of an output line only, which is
// where a CLI writes its own terminal error; a quotation inside a sentence
// does not match. `requiresFailureExit` is false only for a machine-emitted
// error envelope, which no agent writes as prose on a line of its own.
const CURSOR_QUOTA_SIGNATURES = Object.freeze([
  Object.freeze({
    kind: "quota",
    pattern: /^\s*ActionRequiredError: Weekly usage limit reached\b/m,
    requiresFailureExit: true,
    sample: "cursor-weekly-usage-limit.txt",
    source: "Cursor CLI 2026.12.01-2cce722 exit 1 captured on this machine, 2026-12-02",
  }),
  Object.freeze({
    kind: "quota",
    // The CLI writes a curly apostrophe; accept either spelling.
    pattern: /^\s*Error: You[’']ve hit your usage limit\b/m,
    requiresFailureExit: true,
    sample: "cursor-usage-limit-forum.txt",
    source: "https://forum.cursor.com/t/cursor-agent-cli-limit-hit/128577",
  }),
])

export const PROVIDER_QUOTA_SIGNATURES = Object.freeze({
  codex: Object.freeze([
    Object.freeze({
      kind: "quota",
      // The turn-error envelope the CLI writes; the code, not the prose, matches.
      pattern: /^\s*\{"error":\{.*"codex_error_info":"usage_limit_exceeded"/m,
      requiresFailureExit: false,
      sample: "codex-usage-limit.txt",
      source: "Codex CLI session log captured on this machine, 2026-11-23",
    }),
  ]),
  // The Cursor CLI ships under both names. One signature list, two spellings.
  agent: CURSOR_QUOTA_SIGNATURES,
  "cursor-agent": CURSOR_QUOTA_SIGNATURES,
})

/** The sourced quota signatures of an executable basename, empty when none. */
export function providerQuotaSignatures(executable) {
  const key = String(executable || "").trim().toLowerCase()
  return Object.hasOwn(PROVIDER_QUOTA_SIGNATURES, key) ? PROVIDER_QUOTA_SIGNATURES[key] : []
}

/**
 * The terminal quota error of one runner exit, or null.
 *
 * Only an exit of the named executable counts, so a Cursor wording in a Codex
 * run proves nothing. An exit code of 0 counts only for an error envelope
 * (`requiresFailureExit: false`); a runner killed by a signal (exit code
 * null) never counts, because a kill is a generic failure.
 */
export function classifyProviderQuota({ executable = "", exitCode = 0, tail = "" } = {}) {
  const signatures = providerQuotaSignatures(executable)
  if (signatures.length === 0) return null
  const text = tailText(tail)
  const failed = typeof exitCode === "number" || typeof exitCode === "string"
    ? Number(exitCode) !== 0 && Number.isFinite(Number(exitCode))
    : false
  for (const signature of signatures) {
    if (signature.requiresFailureExit && !failed) continue
    const found = signature.pattern.exec(text)
    if (!found) continue
    return {
      outcome: FAILURE_CLASSES.TOOL_UNAVAILABLE,
      kind: signature.kind,
      executable: String(executable).trim().toLowerCase(),
      match: String(signature.pattern),
      sample: signature.sample,
      source: signature.source,
      line: text.slice(0, found.index).split("\n").length,
    }
  }
  return null
}

function tailText(tail) {
  const text = Array.isArray(tail) ? tail.join("\n") : String(tail ?? "")
  return text.split("\n").slice(-SIGNAL_TAIL_LINES).join("\n")
}

function normalizeExtraPatterns(list) {
  if (!Array.isArray(list)) {
    return []
  }
  return list.map((item) => String(item).trim()).filter(Boolean)
}

/**
 * Classify a runner's exit (implementation plan, request loop rule 4).
 *
 * A quota or authentication signal is `tool_unavailable`; a refusal signal is
 * `policy_blocked`; any other non-zero exit is `failed`. An exit 0 with no
 * signal has no failure class (`outcome: null`): whether it gave a verdict is
 * read from the lane, not from the exit.
 *
 * `extraSignals` is the `[review.signals.<executable>]` table: `unavailable`
 * and `refused` lists, matched as case-insensitive substrings.
 */
export function classifyExit({ executable = "", exitCode = 0, tail = "", extraSignals = {} } = {}) {
  const text = tailText(tail)
  const lowered = text.toLowerCase()
  const entry = getRunnerEntry(executable)

  const builtIn = entry ? entry.signals : []
  const ordered = [
    ...builtIn.filter((signal) => signal.class === FAILURE_CLASSES.TOOL_UNAVAILABLE),
    ...builtIn.filter((signal) => signal.class === FAILURE_CLASSES.POLICY_BLOCKED),
  ]
  for (const signal of ordered) {
    if (signal.pattern.test(text)) {
      return { outcome: signal.class, kind: signal.kind, source: "built-in", match: String(signal.pattern) }
    }
  }

  const extras = extraSignals && typeof extraSignals === "object" ? extraSignals : {}
  for (const [key, outcome] of [["unavailable", FAILURE_CLASSES.TOOL_UNAVAILABLE], ["refused", FAILURE_CLASSES.POLICY_BLOCKED]]) {
    for (const pattern of normalizeExtraPatterns(extras[key])) {
      if (lowered.includes(pattern.toLowerCase())) {
        return { outcome, kind: key, source: "config", match: pattern }
      }
    }
  }

  // A runner killed by a signal has a null exit code: that is not a clean exit.
  if (exitCode === 0 || exitCode === "0") {
    return { outcome: null, kind: "", source: "", match: "" }
  }
  return { outcome: FAILURE_CLASSES.FAILED, kind: "", source: "", match: "" }
}
