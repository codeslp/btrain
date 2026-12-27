#!/usr/bin/env node

import fs from "node:fs/promises"
import { runFormal, guidance as formalGuidance, preflightPlan } from "./formal/index.mjs"
import { planSummary, writerInput } from "./formal/writer.mjs"
import { realpathSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { resolveStateRoot } from "./worktree.mjs"
import {
  BtrainError,
  checkHandoff,
  claimHandoff,
  compactHandoffHistory,
  consumeOverride,
  disposeRepair,
  doctor,
  extractSpillPathFromNextAction,
  forceReleaseLockAudited,
  getBrainTrainHome,
  getLaneConfigs,
  getReviewStatus,
  getStartupSnapshot,
  getStatus,
  grantOverride,
  initRepo,
  installGitHooks,
  listActiveOverrides,
  listLocks,
  listRepos,
  parseCsvList,
  patchHandoff,
  pruneRepos,
  readProjectConfig,
  readSpilledNextActionBody,
  registerRepo,
  removeRepo,
  releaseLaneLocksAudited,
  requestChangesHandoff,
  resolveHandoff,
  resolveRepoRoot,
  runReview,
  runLoop,
  setRepoEnabled,
  syncActiveAgents,
  syncSkills,
  syncTemplates,
  waitForHandoffStateChange,
  parseCurrentSection,
  withFileLock,
  readWorkflowEvents,
  appendWorkflowEvent,
  detectCurrentAgent,
} from "./core.mjs"
import { markVerdictReturnedAtExit } from "./review/verdict-return.mjs"
import { activityKindFor, recordReviewActivity } from "./review/activity.mjs"
import { acknowledge, lateDecision, lateWarnings } from "./review/late.mjs"
import { idleVerdict } from "./review/idle-verdict.mjs"
import { branchTip, reviewRound, verifyAttempt } from "./review/continuity.mjs"
import { activeAttempt, foldReviewRecord, formatReviewLine } from "./review/record.mjs"
import { verdictIntentProblem } from "./review/verdict-intent.mjs"
import { requestLockPath, reconcileStopped } from "./review/request-lock.mjs"
import { runSlackCommand, SLACK_SUBCOMMANDS } from "./slack/cli.mjs"
import { buildSlackReaders, readLaneStates } from "./slack-readers.mjs"
import { deliverAfterCommand, threadLines } from "./slack/index.mjs"
import {
  getConfiguredHarnessProfileId,
  inspectHarnessProfile,
  listHarnessProfiles,
} from "./harness/index.mjs"
import {
  ensureDashboard,
  getDashboardStatus,
  openDashboardUrl,
  shouldAutoStartDashboard,
  stopDashboard,
} from "./dashboard.mjs"
import {
  HARNESS_TRACE_FAILURE_CATEGORIES,
  HARNESS_TRACE_OUTCOMES,
  listTraceBundles,
  readTraceBundleSummary,
} from "./harness/trace-bundle.mjs"
import {
  inspectBenchmarkScenario,
  listBenchmarkScenarios,
} from "./harness/benchmark-registry.mjs"
import {
  listTraces,
  showTrace,
} from "./harness/trace-discovery.mjs"
import { pullPrComments } from "./handoff/pr-comments.mjs"
import { findInternalOnlyOptions, internalOnlyOptionError } from "./internal_options.mjs"
import {
  runPrCreate,
  runPrPoll,
  runPrRequestReview,
  runPrStatus,
  fetchPrMergeState,
} from "./pr-flow.mjs"
import { reviewCode, formatSummary as formatReviewCodeSummary } from "./review/code-rules.mjs"
import { reviewContext, formatReviewContextSummary } from "./review/context.mjs"
import { runUnblockedHelper } from "./unblocked/context.mjs"
import { TRANSITION_ROWS, formatTransitionsMermaid } from "./transitions.mjs"
import { refreshBundledSkills } from "./skill_refresh.mjs"
import {
  DEFAULT_INIT_AGENTS,
  DEV_TOOL_FEATURE_IDS,
  FEATURES,
  FEATURE_IDS,
  SKILL_FEATURE_IDS,
  featureDisabledMessage,
  getAllOnFeatureMap,
  getDefaultFeatureMap,
  getEffectiveFeatureMap,
  getFeatureMapFromConfig,
  getNewRepoFeatureBase,
  getStorageMode,
  singleHandoffPath,
  hasFeaturesTable,
  isFeatureEnabled,
  localizeStateText,
  normalizeStorageMode,
  parseAgentList,
  parseFeatureList,
  promptInitChoices,
  removeManagedGitHooks,
  renderLocalInstructionsHint,
  resolveFeatureMap,
  shouldPromptForInit,
} from "./repo_mode.mjs"

function printHelp() {
  console.log(`btrain

Usage:
  btrain init <repo-path> [--tracked|--local|--exclude-local] [--features a,b] [--feature x] [--no-feature x]
               [--agents a,b | --agent <name>...] [--reviewer <name>] [--yes] [--hooks|--no-hooks] [--lanes-per-agent <n>] [--core-only] [--refresh-skills]
                                                                                Bootstrap a repo. Local by default: all state in .btrain/, added to .gitignore.
  btrain features [list|enable|disable] [<name>[,<name>...]] [--repo <path>]    Show or change per-repo feature toggles ([features] in project.toml)
  btrain agents set --repo <path> --agent <name>... [--lanes-per-agent <n>]     Replace the active agent list and refresh docs/lanes
  btrain agents add --repo <path> --agent <name>... [--lanes-per-agent <n>]     Add agent(s) and scaffold any newly required lanes
  btrain handoff [--repo <path>] [--lane <id>] [--all] [--since <hash>]         Show work and a lane summary (--all includes idle, resolved and archived lanes)
  btrain handoff wait [--lane <id>] [--since <hash>] [--timeout <sec>]          Wait for a lane state change, then print its new canonical guidance (timeout exits 2)
  btrain handoff show-next [--lane <id>] [--repo <path>]                         Print the full Next Action body, expanding any .btrain/handoff-notes/ pointer
  btrain handoff claim --task <text> --owner <name> [--reviewer <name|any-other>] [--pr <number|url>] [options]
                                                                              Claim a new task. --pr links a GH PR; --unblocked-context records a soft claim-time context check.
  btrain handoff update [--pr <number|url>] [--no-dispatch] [options]              Update the current handoff state. Use --pr to link or relink the PR after the lane is claimed.
  btrain handoff fix --lane <id> --summary <text> --actor <reviewer>               Submit a bounded reviewer fix
  btrain handoff confirm-fix --lane <id> --summary <text> --actor <owner>          Confirm the reviewed fix range
  btrain handoff request-changes [--summary <text>] [--next <text>] [--actor <name>]
                                                                              Return review findings to the writer
  btrain handoff resolve [--summary <text>] [--next <text>] [--actor <name>]    Resolve the current handoff
  btrain handoff pull-pr --lane <id> --pr <number> [--show] [--acknowledge]     Fetch GH PR comments (issue, review, inline) into .btrain/pr-comments/ JSONL log
  btrain dashboard start [--repo <path>] [--port <n>] [--no-open]              Start the repo HUD and open it unless --no-open is set
  btrain dashboard status [--repo <path>]                                       Show the repo HUD process and URL
  btrain dashboard open [--repo <path>]                                         Start if needed, then open the repo HUD
  btrain dashboard stop [--repo <path>]                                         Stop the repo HUD started by btrain
  btrain formal doctor|init [--mode advisory|off] [--apply] [--json]             Inspect or opt into clone-local advisory checks
  btrain formal scan|assess|check|show [--lane <id>] [--base <ref>] [--head <ref>] [--contract <id>] [--json]
  btrain formal decide|draft --lane <id> --contract <id> --head <sha>           Reconfirm on the final review commit
  btrain formal author --lane <id> --contract <finding> --base <sha> --head <sha> --source <file> --heading <title>   Stage writer JSON from stdin
  btrain formal decide --action model --source <file> --heading <title> [--machine <file>]  Confirm a committed machine
  btrain formal check --contract <id> [--budget-ms <ms>] [--probe-sha <digest>] [--fresh]
  btrain formal migrate [--pilot-runtime git-venv] [--head <sha> --hook-sha <hash> --candidate-sha <hash> --probe-sha <hash> | --rollback] [--apply]
  btrain formal promote --lane <id> --contract <id> --head <sha> --digest <digest> [--apply]  Record reviewed acceptance
  btrain formal import --from manifest|local-pilot [--contract <id>] [--head <sha>] [--apply]  Stage a candidate
  btrain harness list [--repo <path>]                                            List bundled and repo-local harness profiles
  btrain harness inspect [--repo <path>] [--profile <name>]                      Inspect one harness profile (defaults to active)
  btrain harness trace list [--repo <path>] [--limit <n>]                        List harness trace bundles under .btrain/harness/runs
  btrain harness trace show --run-id <id> [--repo <path>]                        Show one harness trace bundle summary
  btrain harness eval list [--repo <path>] [--category <name>]                   List bundled and repo-local benchmark scenarios
  btrain harness eval inspect --scenario <id> [--repo <path>]                    Inspect one benchmark scenario manifest
  btrain loop [--repo <path>] [--lane <id>] [--dry-run] [--max-rounds <n>] [--timeout <sec>]
                                                                                Relay one lane between configured agent runners
  btrain factory intake [--days <n>] [--charter <file>]                         Show recent sessions, lanes and PRs before a run
  btrain factory check|start --charter <file>                                   Test and start unattended work under your charter
  btrain factory status|pause|resume|stop|decide|recover                        Follow and control a factory run
  btrain review run [--repo <path>] [--mode <manual|parallel|hybrid>] [--base <ref>]   Run the configured review workflow
  btrain review status [--repo <path>]                                           Show review mode and latest review artifact
  btrain review check --lane <id> [--fresh] -- npm test | node --test [files]     Verify or resume a dispatched review check
  btrain review reconcile --lane <id> --attempt <id> --confirmed-stopped --reason <text>
                                                                                Owner records a verified stopped review without approving
  btrain review code --lane <id> [--repo <path>] [--base <ref>] [--head <ref>] [--format json|summary]
                                                                                Run deterministic code-review rules (hardcoded-secret, cors-wildcard, unprotected-route, env-var-required, new-dependency) against the lane diff. Exit 2 if any hard violation. Per-line "// btrain-allow: <rule-id>" suppresses.
  btrain review context --lane <id> --local [--format json|summary]
                                                                                Recheck the lane's attached local receipt. Read-only, with no provider call or Slack delivery. Needs [features].context_scout.
  btrain context attach <saved-id> --lane <id> [--task <original question>]
                                                                                Owner only: bind a saved context-scout investigation to the active claim.
  btrain context recheck --lane <id> --failed <path>
                                                                                Owner only: mark the criteria that cite a failing file for another look.
  btrain review context --lane <id> [--repo <path>] [--effort low|medium|high] [--limit <n>] [--format json|summary]
                                                                                Fetch reviewer-side Unblocked context for the lane task and locked files without mutating handoff state.
  btrain pr create --lane <id> [--base <ref>] [--bots all|codex,unblocked|none] [--draft]
                                                                                Push the current branch, create a GitHub PR, link it to the lane, and request configured bot reviews.
  btrain pr status --lane <id> [--pr <number>] [--format json|summary]          Classify current PR bot review state.
  btrain pr poll --lane <id> [--pr <number>] [--apply] [--format json|summary]  Fetch PR comments, classify bot feedback, and optionally update lane status.
  btrain pr request-review --lane <id> [--pr <number>] [--bots all|codex,unblocked]
                                                                                Post configured bot review trigger comments such as @codex review and @unblocked review again.
  btrain slack setup [--channel <id>] [--operator <id>]                          Read the Slack bot token from stdin into ~/.btrain/slack.json (0600) and map this repo to a channel
  btrain slack status                                                            Show the publisher toggle, token source, channel, pending entries, pause, and board pin
  btrain slack channels                                                          Print the path-to-channel map and the catch-all
  btrain slack test                                                              Call auth.test, post one test message, and clear a delivery pause
  btrain slack whois [--channel <id>]                                            Show the author fields (no text) of a channel's last ten messages
  btrain slack flush                                                             Deliver this repo's queued Slack entries now, with no time budget
  btrain slack refresh                                                           Re-render every active lane card and the board from current lane state
  btrain slack listen [--stop|--resume]                                          Run the Slack listener in the foreground; --stop ends it, --resume clears a pause
  btrain locks [--repo <path>]                                                   List all active file locks
  btrain locks release --path <path> [--repo <path>]                             Force-release a file lock
  btrain locks release-lane --lane <id> [--repo <path>]                          Release all locks for a lane
  btrain register <repo-path>                                                    Register an existing repo without bootstrapping it
  btrain sync-templates [--repo <path>] [--dry-run]                              Sync managed AGENTS/CLAUDE blocks from templates
  btrain sync-skills [--repo <path>] [--force] [--skill <name>]                  Sync bundled skills and their helper dependency across registered repos
  btrain status [--repo <path>] [--lane <id>] [--all] [--json]                   Show work across repos (--all includes archived lanes)
  btrain transitions [--format json|mermaid]                                    Print the guarded lane-transition contract
  btrain doctor [--repo <path>] [--repair] [--test-roles]                        Check registry and repo health
  btrain hooks [--repo <path>]                                                   Install the managed pre-commit and pre-push hooks
  btrain override grant --action <push|needs-review|force-release|repair-resolve|local-review> [--lane <id>] --requested-by <agent> --confirmed-by <human> --reason <text>
                                                                              Create a human-confirmed audited override
  btrain repair dispose --lane <id> --confirmed-by <human> --reason <text> [--actor <name>]
                                                                              Record the human disposition that lets an escalated repair-needed lane resolve (spec 006 FR-29)
  btrain repos [--json]                                                          List registered repos, including disabled repos
  btrain repos enable|disable|remove <name-or-path>                              Control whether a repo appears in global operations and the dashboard
  btrain repos prune                                                             Remove registry entries whose paths no longer exist
  btrain startup [--repo <path>]                                                Print a compact repo/bootstrap snapshot for a newly launched agent
  btrain go [--repo <path>]                                                      Bootstrap context: files an agent must read to work correctly
  btrain hcleanup [--repo <path>] [--keep <n>]                                   Trim handoff history, archive old entries

Handoff/Lane Options:
  --task-key <key>  Identify work across claims, even if its title changes.
  --lane <id>       Target a specific lane (e.g. a, b, c, d). Omit on claim to reuse a free lane or open an overflow lane.
  --files <list>    Comma-separated list of files/dirs to lock for this lane.
                    Required when a lane is active or claimed.
                    \`handoff update\` and \`handoff resolve\` require --lane when [lanes] is enabled.
  --reviewer <name|any-other>
                    Optional peer reviewer for \`handoff claim\`. Defaults to \`any-other\` (any configured agent except the owner).
  --agent <name>    Repeatable for \`init\`, \`agents set\`, and \`agents add\`. Updates \`[agents].active\`.
  --lanes-per-agent <n>
                    Sets \`[lanes].per_agent\` when used with \`init\`, \`agents set\`, or \`agents add\`.
  --core-only       Init only the btrain core files/docs. Skips bundled project skills and local dev tools.
  --tracked         Init with the committed layout (.claude/collab/, AGENTS.md/CLAUDE.md managed blocks). Alias: --shared.
  --local           Init with local storage (the default): all btrain state in .btrain/, ignored by git.
  --exclude-local   Local storage, but write .btrain/ to .git/info/exclude instead of .gitignore (no tracked change).
  --features <list> Exactly these optional features on (see \`btrain features list\`). --feature/--no-feature adjust one.
  --agents <list>   Comma-separated agents for \`init\` (same as repeated --agent). --reviewer sets reviewer_default.
  --yes, -y         Accept defaults; never prompt. \`init\` prompts only on a TTY for a new repo.
  --base <ref>      Branch or commit for the work under review.
  --preflight [text]
                    Mark or describe the pre-flight review that was completed.
  --changed <text>  Repeatable. One changed-file bullet for Context for Peer Review.
  --verification <text>
                    Repeatable. One verification bullet for Context for Peer Review.
  --gap <text>      Repeatable. One remaining gap / unverified path bullet.
  --why <text>      Why the change was made.
  --review-ask <text>
                    Repeatable. One specific review ask for the reviewer.
  --ack-late-review Acknowledge all pending late reviews as the lane owner. Use alone with handoff update --lane.
  --objective <text>
                    Delegation packet objective for the lane.
  --deliverable <text>
                    Expected reviewable output or artifact for the lane.
  --constraint <text>
                    Repeatable. Constraint or boundary for the lane.
  --acceptance <text>
                    Repeatable. Acceptance check for the lane.
  --budget <text>   Effort or scope budget for the lane.
  --done-when <text>
                    Concrete completion condition for the lane.
  --reason-code <code>
                    Required when entering \`changes-requested\` or \`repair-needed\`.
  --reason-tag <tag>
                    Repeatable. Optional secondary tags for reason-code metadata.
  --no-diff           Skip the reviewable-diff gate for this handoff (e.g. docs-only or config changes).
  --unblocked-context Run a soft Unblocked research pass during \`handoff claim\` and record the result in the lane context.
  --override-id <id>
                    Consume a previously granted audited override when re-running a blocked action.
  --requested-by <agent>
                    Agent or guardian requesting an audited override.
  --confirmed-by <human>
                    Human confirming the audited override.
  --reason <text>   Required audit reason for \`override grant\`.
  --skip-feedback   Skip feedback log checks in \`doctor\` output.
  --test-roles      For \`doctor\`, start each reviewer once to test its permissions.
  --bots <list>     PR review bots to request. Defaults to all configured required bots.
  --apply           For \`btrain pr poll\`, update the lane status from the PR classification.
  --allow-pr        Permit an authorized delegate to create, link, or request review on a PR.
  --allow-merge     Permit an authorized delegate to record a merged PR with pr poll --apply.
  --final           For \`handoff resolve\`, fully resolve instead of advancing local approval into PR flow.
  --head <ref>      Pin a local lane commit for needs-review.
                    Pass this when the base checkout cannot identify the lane worktree.
  --no-dispatch     For \`handoff update --status needs-review\`, write the lane but do not spawn the reviewer runner.

Environment:
  BRAIN_TRAIN_HOME overrides the default global directory (~/.btrain). When it is unset, \`init\` and \`register\` leave a repository under a temporary directory (/tmp, /var/folders, $TMPDIR) out of the registry.
  BTRAIN_NO_REGISTER=1 makes \`init\` and \`register\` skip the registry entirely.
  BTRAIN_INIT_STORAGE=local|tracked sets the storage default for new repos (default: local).
  BTRAIN_AGENT or BRAIN_TRAIN_AGENT can pin the current agent identity for handoff verification.

Notes:
  - \`init\`, \`agents set\`, and \`agents add\` are safe to re-run. They refresh the managed docs and scaffold any missing lane sections/files.
  - \`init\` also scaffolds the bundled skills and the dev tools for enabled features unless you pass \`--core-only\`. Local repos get them under \`.btrain/\`; tracked repos under \`.claude/skills/\`, \`.agents/skills/\`, \`scripts/\`, and \`agentchattr/\`.
  - \`init\` copies only missing skill files. \`--refresh-skills\` also updates a bundled skill file that is an unedited copy of an earlier btrain version and lists each updated or copied file. It leaves every other file that differs from the bundle in place and lists it as customized.
  - An existing repo keeps its storage mode on re-init. btrain never migrates between local and tracked.
  - \`handoff claim\` resets the peer-review context and review response sections for a new task.
  - \`loop\` reads the active harness profile from \`[harness].active_profile\` in \`.btrain/project.toml\`; new repos default to the bundled \`default\` profile.
  - Use \`handoff claim|update|request-changes|resolve\` to keep handoff headers consistent.
  - \`loop\` uses \`[agents.runners]\` in \`.btrain/project.toml\` and dispatches \`bth\`; the lane delegation packet is surfaced via \`btrain handoff\`, not embedded in the prompt.
  - Entering \`needs-review\` dispatches a local peer review when the reviewer has a CLI runner. \`notify\` runners are not spawned. Pass \`--no-dispatch\` or set \`BTRAIN_NO_REVIEW_DISPATCH=1\` to keep waiting without spawning.
  - \`review run\` automates \`parallel\` and \`hybrid\` modes. \`manual\` mode reports a no-op and does not control reviewer dispatch.
  - \`sync-templates\` only updates the managed blocks in \`AGENTS.md\` and \`CLAUDE.md\`.
  - When \`[lanes]\` is configured in project.toml, agents can work concurrently on separate lanes.
  - \`override grant\` writes a pending audited override under \`.btrain/overrides/\`; push overrides are consumed automatically by the managed pre-push hook.
  - \`doctor --repair\` applies only safe mechanical fixes such as stale-lock release and backstop handoff-history compaction.
`)
}

const INIT_BOOLEAN_FLAGS = ["tracked", "shared", "local", "exclude-local", "yes", "hooks", "no-hooks", "core-only", "refresh-skills"]

function printSkillRefresh(repoRoot, refresh) {
  const plural = (count, noun) => `${count} ${noun}${count === 1 ? "" : "s"}`
  const show = (file) => path.relative(repoRoot, file) || file
  console.log(
    `skill refresh: updated ${plural(refresh.updated.length, "file")}, kept ${plural(refresh.customized.length, "customized file")}`
      + (refresh.copied.length > 0 ? `, copied ${plural(refresh.copied.length, "missing file")}` : ""),
  )
  for (const file of refresh.updated) console.log(`  updated: ${show(file)}`)
  for (const file of refresh.copied) console.log(`  copied: ${show(file)}`)
  for (const file of refresh.customized) console.log(`  customized: ${show(file)}`)
  for (const surface of refresh.surfaces) {
    if (surface.skippedReason === "same-directory") {
      console.log(`  ${surface.label}: skipped (same directory as another surface)`)
    }
  }
}

// parseOptions() binds the next token to any flag. For boolean init flags a
// following positional (e.g. `btrain init --tracked /repo`) belongs to `_`.
function normalizeBooleanFlags(options, flags) {
  for (const flag of flags) {
    const value = options[flag]
    if (typeof value === "string") {
      options._.push(value)
      options[flag] = true
    }
  }
  return options
}

async function readProjectConfigSafe(repoRoot) {
  try {
    return await readProjectConfig(repoRoot)
  } catch {
    return null
  }
}

async function assertFeatureEnabled(repoRoot, featureId, commandLabel) {
  const config = await readProjectConfigSafe(repoRoot)
  if (config && !isFeatureEnabled(config, featureId)) {
    throw new BtrainError({
      message: featureDisabledMessage(featureId, commandLabel),
      reason: `[features].${featureId} is false in .btrain/project.toml.`,
      fix: `btrain features enable ${featureId}`,
    })
  }
}

function parseOptions(args) {
  const options = { _: [] }

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]
    if (!token.startsWith("--")) {
      options._.push(token)
      continue
    }

    const key = token.slice(2)
    const nextToken = args[index + 1]
    if (!nextToken || nextToken.startsWith("--")) {
      if (options[key] === undefined) {
        options[key] = true
      } else if (Array.isArray(options[key])) {
        options[key].push(true)
      } else {
        options[key] = [options[key], true]
      }
      continue
    }

    if (options[key] === undefined) {
      options[key] = nextToken
    } else if (Array.isArray(options[key])) {
      options[key].push(nextToken)
    } else {
      options[key] = [options[key], nextToken]
    }
    index += 1
  }

  // `btrain handoff` passes these options straight to core, so the
  // transition-gate inputs that only btrain may set are refused for every
  // command (see internal_options.mjs).
  const internalOnly = findInternalOnlyOptions(options)
  if (internalOnly.length > 0) throw new BtrainError(internalOnlyOptionError(internalOnly))

  const scopedLane = typeof process.env.BTRAIN_LANE === "string"
    ? process.env.BTRAIN_LANE.trim().toLowerCase()
    : ""
  const explicitLane = typeof options.lane === "string" ? options.lane.trim().toLowerCase() : ""

  if (scopedLane && process.env.BTRAIN_LANE_LOCKED === "1" && explicitLane && explicitLane !== scopedLane) {
    throw new Error(
      `This btrain runner is scoped to lane ${scopedLane}; refusing explicit --lane ${explicitLane}.`,
    )
  }
  if (scopedLane && !explicitLane) {
    options.lane = scopedLane
  }

  // The lane lock also pins the originating repository: the same lane id in
  // another repo is a different lane, so --repo must not escape the pin.
  const pinnedRepo = (process.env.BTRAIN_LANE_LOCKED === "1" || process.env.BTRAIN_PEER_REVIEW === "1")
    && typeof process.env.BTRAIN_REPO === "string"
    ? process.env.BTRAIN_REPO.trim()
    : ""
  if (pinnedRepo) {
    const explicitRepo = typeof options.repo === "string" ? options.repo.trim() : ""
    if (explicitRepo && canonicalRepoPath(explicitRepo) !== canonicalRepoPath(pinnedRepo)) {
      throw new Error(
        `This btrain runner is pinned to ${pinnedRepo}; refusing --repo ${explicitRepo}.`,
      )
    }
    if (!explicitRepo) {
      options.repo = pinnedRepo
    }
  }

  return options
}

function canonicalRepoPath(value) {
  const resolved = path.resolve(String(value || ""))
  try {
    return realpathSync(resolved)
  } catch {
    return resolved
  }
}

function parsePositiveSeconds(value, defaultValue, optionName) {
  if (value === undefined || value === null || value === "") {
    return defaultValue
  }

  const parsed = Number.parseFloat(String(value))
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new BtrainError({
      message: `${optionName} must be a positive number of seconds.`,
      reason: `Received ${JSON.stringify(value)}.`,
      fix: `Use a positive value such as \`${optionName} 60\`.`,
    })
  }
  return parsed
}

function formatPacketValue(value) {
  const lines = String(value || "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
  return lines.join(" ") || ""
}

function formatPacketList(values) {
  const source = Array.isArray(values) ? values : values === undefined || values === null ? [] : [values]
  return source
    .flatMap((item) => String(item).split("\n"))
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.replace(/^-+\s*/, "").trim())
}

function buildDelegationPacketSummaryLines(packet) {
  const lines = []
  if (packet?.objective) {
    lines.push(`objective: ${formatPacketValue(packet.objective)}`)
  }

  if (packet?.deliverable) {
    lines.push(`deliverable: ${formatPacketValue(packet.deliverable)}`)
  }

  const constraints = formatPacketList(packet?.constraints)
  if (constraints.length > 0) {
    lines.push("constraints:")
    lines.push(...constraints.map((constraint) => `  - ${constraint}`))
  }

  const acceptance = formatPacketList(packet?.acceptance)
  if (acceptance.length > 0) {
    lines.push("acceptance:")
    lines.push(...acceptance.map((item) => `  - ${item}`))
  }

  if (packet?.budget) {
    lines.push(`budget: ${formatPacketValue(packet.budget)}`)
  }

  if (packet?.doneWhen) {
    lines.push(`done when: ${formatPacketValue(packet.doneWhen)}`)
  }

  return lines
}

function buildCgraphSummaryLines(cgraph, indent = "") {
  if (!cgraph || typeof cgraph !== "object") {
    return []
  }

  const hasSubstantiveContent =
    cgraph.blast_radius
    || cgraph.review_packet
    || cgraph.audit
    || cgraph.degraded_reason
    || cgraph.drift
    // A recorded advisory is the most substantive thing this block can carry:
    // it is a collision or a drift someone has to act on. It was missing here,
    // so a lane with an active advisory and no other content printed nothing
    // at all. The preserved-advisory fix in core worked around this by forcing
    // a degraded_reason; that made the preserved case visible and left the
    // conclusive case -- a real advisory from a healthy run -- still silent.
    || (Array.isArray(cgraph.advisories) && cgraph.advisories.length > 0)
    || (Array.isArray(cgraph.fresh_advisories) && cgraph.fresh_advisories.length > 0)
    || (Array.isArray(cgraph.resolved_advisories) && cgraph.resolved_advisories.length > 0)

  if (!hasSubstantiveContent) {
    return []
  }

  const lines = [`${indent}cgraph: ${cgraph.status || "ok"}`]

  if (cgraph.blast_radius) {
    lines.push(
      `${indent}blast radius: ${cgraph.blast_radius.nodes_in_scope || 0} in scope, `
        + `${cgraph.blast_radius.transitive_callers || 0} callers, `
        + `${cgraph.blast_radius.transitive_callees || 0} callees, `
        + `${cgraph.blast_radius.lock_overlaps || 0} overlaps`,
    )
  }

  if (cgraph.review_packet) {
    lines.push(
      `${indent}review packet: ${cgraph.review_packet.source || "unknown"}, `
        + `${cgraph.review_packet.touched_nodes || 0} touched nodes, `
        + `${cgraph.review_packet.advisory_count || 0} advisories`,
    )
    if (cgraph.review_packet.path) {
      lines.push(`${indent}review packet path: ${cgraph.review_packet.path}`)
    }
  }

  if (cgraph.audit) {
    lines.push(
      `${indent}audit: ${cgraph.audit.warn || 0} warn, `
        + `${cgraph.audit.hard || 0} hard, `
        + `${cgraph.audit.standards_evaluated || 0} rules`,
    )
    if (cgraph.audit.path) {
      lines.push(`${indent}audit path: ${cgraph.audit.path}`)
    }
  }

  if (cgraph.drift) {
    lines.push(
      `${indent}drift: ${cgraph.drift.drifted_nodes || 0} changed node${cgraph.drift.drifted_nodes === 1 ? "" : "s"}, `
        + `${cgraph.drift.neighbor_files || 0} neighbor file${cgraph.drift.neighbor_files === 1 ? "" : "s"}`,
    )
  }

  const advisories = Array.isArray(cgraph.advisories) ? cgraph.advisories : []
  for (const advisory of advisories.slice(0, 2)) {
    const detail = advisory.detail ? ` — ${advisory.detail}` : ""
    lines.push(`${indent}advisory: ${advisory.kind || "unknown"}${detail}`)
    if (advisory.suggestion) {
      lines.push(`${indent}advice: ${advisory.suggestion}`)
    }
  }
  if (advisories.length > 2) {
    lines.push(`${indent}advisories: +${advisories.length - 2} more`)
  }

  if (cgraph.graph_mode) {
    lines.push(`${indent}graph mode: ${cgraph.graph_mode}`)
  }

  if (cgraph.degraded_reason) {
    lines.push(`${indent}degraded: ${cgraph.degraded_reason}`)
  }

  for (const advisory of cgraph.fresh_advisories || []) {
    const message = advisory.suggestion || advisory.detail || advisory.kind || "advisory"
    lines.push(`${indent}tip: ${message}`)
  }

  for (const advisory of cgraph.resolved_advisories || []) {
    const message = advisory.detail || advisory.kind || "advisory"
    lines.push(`${indent}resolved: ${message}`)
  }

  return lines
}

function laneAgeWarning(lane) {
  return lane.staleness?.stale && !["idle", "resolved"].includes(lane.status)
    ? `No handoff update for ${lane.staleness.ageDays}d. Check with the owner before reassigning.`
    : ""
}

function formatRepoStatus(status) {
  const updatedLine = status.staleness
    ? `${status.current.lastUpdated || "(unknown)"} ${status.staleness.label}`
    : `${status.current.lastUpdated || "(unknown)"}`

  const lines = [
    `- ${status.name}`,
    `  path: ${status.path}`,
  ]

  if (status.lanes) {
    if (status.laneSummary) lines.push(`  ${status.laneSummary}`)
    for (const lane of status.lanes) {
      const lockSuffix =
        lane.lockState === "active"
          ? ` [${lane.lockCount} lock${lane.lockCount === 1 ? "" : "s"}]`
          : lane.lockState && lane.lockState !== "clear"
            ? ` [${lane.lockState}]`
            : ""
      const repurposeSuffix = lane.archived ? " [archived]" : lane.repurposeReady ? ` [repurpose-ready: ${lane.repurposeReason}]` : ""
      const reasonSuffix = lane.reasonCode ? ` [reason: ${lane.reasonCode}]` : ""
      // Spec 023 T011: the display state (in-review after pickup) is shown
      // here; the stored status stays in the handoff file and the JSON.
      lines.push(
        `  lane ${lane._laneId}: ${lane.review?.display || lane.status} — ${lane.task || "(no task)"}${lane.owner ? ` (${lane.owner})` : ""}${lockSuffix}${repurposeSuffix}${reasonSuffix}`,
      )
      const ageWarning = laneAgeWarning(lane)
      if (ageWarning) lines.push(`    ${ageWarning}`)
      const reviewLine = formatReviewLine(lane.review)
      if (reviewLine) {
        lines.push(`    ${reviewLine}`)
      }
      if (lane.delegationPacket?.objective) {
        lines.push(`    objective: ${formatPacketValue(lane.delegationPacket.objective)}`)
      }
      if (lane.repairOwner) {
        lines.push(`    repair owner: ${lane.repairOwner}`)
      }
      if (lane.repairAttempts) {
        lines.push(`    repair attempts: ${lane.repairAttempts}`)
      }
      if (lane.repairEscalation) {
        lines.push(`    repair escalation: ${lane.repairEscalation}`)
      }
      lines.push(...buildCgraphSummaryLines(lane.cgraph, "    "))
    }
    if (status.locks && status.locks.length > 0) {
      lines.push(`  locks: ${status.locks.map((l) => `${l.lane}:${l.path}`).join(", ")}`)
    }
  } else {
    lines.push(`  task: ${status.current.task || "(none)"}`)
    lines.push(`  active agent: ${status.current.owner || "(unassigned)"}`)
    lines.push(`  peer reviewer: ${status.current.reviewer || "(unassigned)"}`)
    lines.push(`  review mode: ${status.current.reviewMode || "manual"}`)
    lines.push(`  status: ${status.current.status || "(unknown)"}`)
    if (status.current.delegationPacket?.objective) {
      lines.push(`  objective: ${formatPacketValue(status.current.delegationPacket.objective)}`)
    }
    lines.push(`  next: ${status.current.nextAction || "(none)"}`)
    if (status.current.reasonCode) {
      lines.push(`  reason code: ${status.current.reasonCode}`)
    }
    if (status.current.reasonTags?.length) {
      lines.push(`  reason tags: ${status.current.reasonTags.join(", ")}`)
    }
    if (status.current.repairOwner) {
      lines.push(`  repair owner: ${status.current.repairOwner}`)
    }
    if (status.current.repairAttempts) {
      lines.push(`  repair attempts: ${status.current.repairAttempts}`)
    }
    if (status.current.repairEscalation) {
      lines.push(`  repair escalation: ${status.current.repairEscalation}`)
    }
    lines.push(...buildCgraphSummaryLines(status.current.cgraph, "  "))
  }

  lines.push(`  updated: ${updatedLine}`)
  lines.push(`  handoffs: ${status.previousHandoffs ?? 0}`)
  lines.push(`  drift: ${status.templateDrift ? (status.templateDrift.any ? "yes" : "no") : "unknown"}`)
  if (status.laneSummary && status.repurposeReady?.length) {
    lines.push(`  repurpose-ready: ${status.repurposeReady.length}`)
  } else if (status.repurposeReady && status.repurposeReady.length > 0) {
    lines.push(
      `  repurpose-ready: ${status.repurposeReady
        .map((entry) => (entry.laneId ? `${entry.laneId} (${entry.reason})` : `current handoff (${entry.reason})`))
        .join(", ")}`,
    )
  }
  if (status.overrides && status.overrides.length > 0) {
    lines.push(`  overrides: ${status.overrides.map((record) => record.id).join(", ")}`)
  }
  // A PR that local review never cleared, found on the lane's head branch.
  for (const finding of status.prAudit || []) {
    lines.push(`  pr-opened-before-review: ${finding.warning}`)
  }

  return lines.join("\n")
}

// An expired worker may leave evidence only on its own claim. The active
// verdict path still verifies the attempt and branch inside the writer lock.
async function recordMovedReview(options, verdict, round) {
  const attemptId = round.id
  const root = await resolveRepoRoot(options.repo)
  const config = await readProjectConfig(root)
  const laneId = options.lane
  const entry = getLaneConfigs(config)?.find(l => l.id === laneId)
  if (!entry) return false
  const file = path.resolve(resolveStateRoot(root), entry.handoffPath)
  return withFileLock(file + ".lock", async () => {
    const policy = await readProjectConfig(root)
    if (getLaneConfigs(policy)?.find(l => l.id === laneId)?.handoffPath !== entry.handoffPath) {
      throw new Error("Review lane changed before late verdict.")
    }
    const identity = detectCurrentAgent(policy)
    if (identity.status !== "verified") return false
    const actor = identity.agentName
    const events = await readWorkflowEvents(root, policy, laneId)
    // Only the transition writer can apply same-head recovery.
    const source = { events, actor, laneId, round, verdict }
    const decision = lateDecision(source)
    if (decision === "duplicate") return "duplicate"
    if (decision !== "record") return false
    const lane = parseCurrentSection(await fs.readFile(file, "utf8"), { includeDelegation: true })
    const head = await branchTip(root, { branch: lane.headBranch })
    if (lateDecision({ ...source, lane, head }) === "recover") {
      const problem = verdictIntentProblem({ subcommand: verdict, options, laneId, reviewHead: head })
      if (problem) throw new BtrainError(problem)
      const active = activeAttempt(foldReviewRecord(events))
      const replacementAttemptId = active?.tier === "same-lab" && active.opened === "dispatch" ? active.id : undefined
      return { actor, round, file, replacementAttemptId }
    }
    const summary = typeof options.summary === "string" ? options.summary : ""
    const start = events.findLast(e => e.type === "review-attempt" && e.details?.attemptId === attemptId)
    await appendWorkflowEvent(root, policy, { type: "late-review", laneId, actor,
      details: { attemptId, verdict, head: start.details.head, summary } })
    return true
  })
}

async function acknowledgeLateReviews(repoRoot, options) {
  const laneId = options.lane
  if (options["ack-late-review"] !== true || options._.length ||
    Object.keys(options).some(k => !["_", "lane", "repo", "ack-late-review"].includes(k))) {
    throw new Error("Use --ack-late-review alone with handoff update --lane <id>.")
  }
  const config = await readProjectConfig(repoRoot)
  const entry = getLaneConfigs(config)?.find(l => l.id === laneId)
  if (!entry) throw new Error("Specify a valid lane for --ack-late-review.")
  const identity = detectCurrentAgent(config)
  const actor = identity.status === "verified" ? identity.agentName : ""
  const file = path.resolve(resolveStateRoot(repoRoot), entry.handoffPath)
  await withFileLock(file + ".lock", async () => {
    const { current } = await checkHandoff(repoRoot, { laneId })
    const event = acknowledge(await readWorkflowEvents(repoRoot, config, laneId), actor, current?.owner)
    if (event) await appendWorkflowEvent(repoRoot, config, { ...event, laneId })
    console.log(event ? "Late reviews acknowledged." : "No pending late reviews.")
  })
}

async function pendingReviewWarnings(root, laneId) {
  const config = await readProjectConfig(root)
  const warnings = []
  laneId = laneId?.trim().toLowerCase()
  for (const { id } of getLaneConfigs(config) || []) {
    if (laneId && id !== laneId) continue
    try {
      warnings.push(...lateWarnings(await readWorkflowEvents(root, config, id), id))
    } catch (error) {
      warnings.push(`Lane ${id}: could not check late reviews (${error.code || "read failed"})`)
    }
  }
  return warnings
}

// Spec 023 T010: the review pickup and progress signals. Called once after
// `resolveRepoRoot` in each lane-scoped handler (`handoff`, `review`, `pr`).
// Only a lane under review can get a signal, so other lanes take no lock.
// A failure here never fails the command: the signal is advisory.
const ACTIVITY_STATUSES = new Set(["needs-review", "fix-confirmation"])

async function recordLaneActivity(repoRoot, options, command, subcommand) {
  const laneId = typeof options.lane === "string" ? options.lane.trim() : ""
  const kind = activityKindFor(command, subcommand || "")
  if (!kind) return
  try {
    const config = await readProjectConfig(repoRoot)
    const selectedPath = policy => {
      const lanes = getLaneConfigs(policy)
      if (!lanes) return options.lane === undefined ? singleHandoffPath(policy) : undefined
      return laneId ? lanes.find(lane => lane.id === laneId)?.handoffPath : undefined
    }
    const selected = selectedPath(config)
    if (!selected) return
    const handoffPath = path.resolve(resolveStateRoot(repoRoot), selected)
    const readLane = async () => {
      try {
        return parseCurrentSection(await fs.readFile(handoffPath, "utf8"), { includeDelegation: true })
      } catch (error) {
        if (error?.code === "ENOENT") return null
        throw error
      }
    }
    if (!ACTIVITY_STATUSES.has((await readLane())?.status)) return
    const dispatched = process.env.BTRAIN_PEER_REVIEW === "1"
    const attemptId = reviewRound().id
    if (dispatched ? !attemptId : process.env.BTRAIN_PEER_REVIEW_ROUND) return
    const identity = detectCurrentAgent(config)
    await recordReviewActivity({
      laneId, singleHandoff: !laneId,
      kind,
      identity,
      attemptId,
      manualPickup: dispatched ? undefined : {
        repoRoot,
        readConfig: async () => {
          const fresh = await readProjectConfig(repoRoot)
          const current = detectCurrentAgent(fresh)
          if (current.status !== "verified" || current.agentName !== identity.agentName ||
              selectedPath(fresh) !== selected) return null
          return fresh
        },
      },
      // The lane's handoff lock, the one updateHandoff takes.
      withLaneLock: (fn) => withFileLock(`${handoffPath}.lock`, fn),
      readLane,
      readEvents: () => readWorkflowEvents(repoRoot, config, laneId),
      appendEvent: (event) => appendWorkflowEvent(repoRoot, config, event),
    })
  } catch (error) {
    console.error(`btrain: the review activity signal for lane ${laneId} was not recorded: ${error?.message || error}`)
  }
}

function formatDoctorResult(result) {
  const lines = [
    `- ${result.repoRoot}`,
    `  healthy: ${result.healthy ? "yes" : "no"}`,
  ]
  if (result.storageMode) {
    lines.push(
      result.storageMode === "local"
        ? "  storage: local (btrain state in .btrain/, ignored by git)"
        : "  storage: tracked (handoffs in .claude/collab/, managed blocks in AGENTS.md/CLAUDE.md)",
    )
  }
  if (result.features) {
    const off = FEATURE_IDS.filter((id) => result.features[id] === false)
    lines.push(`  features off: ${off.length > 0 ? off.join(", ") : "(none)"}`)
  }

  if (result.labs?.length > 0) {
    lines.push(`  labs: ${result.labs.join(" | ")}`)
  }

  if (result.issues.length > 0) {
    lines.push(`  issues: ${result.issues.join(" | ")}`)
  }

  if (result.warnings.length > 0) {
    lines.push(`  warnings: ${result.warnings.join(" | ")}`)
  }

  if (result.repurposeReady?.length > 0) {
    lines.push(
      `  repurpose-ready: ${result.repurposeReady
        .map((entry) => (entry.laneId ? `${entry.laneId} (${entry.reason})` : `current handoff (${entry.reason})`))
        .join(", ")}`,
    )
  }
  if (result.overrides?.length > 0) {
    lines.push(`  overrides: ${result.overrides.map((record) => record.id).join(", ")}`)
  }
  if (result.repairs?.length > 0) {
    lines.push(`  repairs: ${result.repairs.map((repair) => repair.summary || repair.type).join(" | ")}`)
  }
  if (result.cgraph) {
    lines.push(`  cgraph: ${result.cgraph.status}`)
    for (const info of result.cgraph.info || []) {
      lines.push(`    ${info}`)
    }
    for (const issue of result.cgraph.issues || []) {
      lines.push(`    issue: ${issue}`)
    }
  }

  if (result.issues.length === 0 && result.warnings.length === 0) {
    lines.push("  notes: no issues detected")
  }

  return lines.join("\n")
}

function formatSyncResult(result) {
  const lines = [
    `- ${result.name}`,
    `  path: ${result.path}`,
    `  status: ${result.status}`,
  ]

  if (result.reason) {
    lines.push(`  reason: ${result.reason}`)
  }

  for (const fileResult of result.files) {
    lines.push(`  ${path.basename(fileResult.path)}: ${fileResult.status}`)
    if (fileResult.reason) {
      lines.push(`  ${path.basename(fileResult.path)} reason: ${fileResult.reason}`)
    }
  }

  return lines.join("\n")
}

function summarizeError(errorText) {
  if (!errorText) {
    return ""
  }

  return errorText
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean) || ""
}

function formatReviewRunResult(result) {
  const lines = [
    `repo: ${result.repoName}`,
    `path: ${result.repoRoot}`,
    `mode: ${result.mode} (${result.modeSource})`,
    `status: ${result.status}`,
    `base: ${result.base}`,
    `head: ${result.head}`,
  ]

  if (result.status === "skipped") {
    lines.push("reason: manual review mode does not launch automation")
    return lines.join("\n")
  }

  if (result.artifact) {
    lines.push(`report: ${result.artifact.reportPath}`)
    lines.push(`metadata: ${result.artifact.metadataPath}`)
    lines.push(`started: ${result.artifact.startedAt}`)
    lines.push(`completed: ${result.artifact.completedAt}`)
    if (result.artifact.error) {
      lines.push(`error: ${summarizeError(result.artifact.error)}`)
    }
  }

  return lines.join("\n")
}

function formatReviewStatus(result) {
  const lines = [
    `repo: ${result.repoName}`,
    `path: ${result.repoRoot}`,
    `handoff mode: ${result.handoffMode}`,
    `effective mode: ${result.mode} (${result.modeSource})`,
    `parallel enabled: ${result.reviewConfig.parallelEnabled ? "yes" : "no"}`,
    `sequential enabled: ${result.reviewConfig.sequentialEnabled ? "yes" : "no"}`,
    `sequential triggers: ${
      result.reviewConfig.sequentialTriggers.length > 0
        ? result.reviewConfig.sequentialTriggers.join(", ")
        : "(none)"
    }`,
    `review runs: ${result.runCount}`,
  ]

  if (!result.latest) {
    lines.push("latest run: none")
    return lines.join("\n")
  }

  lines.push(`latest run: ${result.latest.status}`)
  lines.push(`latest report: ${result.latest.reportPath}`)
  lines.push(`latest metadata: ${result.latest.metadataPath}`)
  lines.push(`latest started: ${result.latest.startedAt}`)
  lines.push(`latest completed: ${result.latest.completedAt}`)
  lines.push(`latest base: ${result.latest.base}`)
  lines.push(`latest head: ${result.latest.head}`)
  if (result.latest.error) {
    lines.push(`latest error: ${summarizeError(result.latest.error)}`)
  }

  return lines.join("\n")
}

function formatLoopResult(result) {
  return [
    `repo: ${result.repoName}`,
    `path: ${result.repoRoot}`,
    `status: ${result.status}`,
    `initial handoff: ${result.initialCurrent.status}`,
    `final handoff: ${result.finalCurrent.status}`,
    `rounds: ${result.roundsCompleted}/${result.maxRounds}`,
    `dispatches: ${result.history.length}`,
    `reason: ${result.stopReason}`,
  ].join("\n")
}

function formatPathForDisplay(repoRoot, targetPath) {
  if (!targetPath) {
    return "(none)"
  }

  if (!path.isAbsolute(targetPath)) {
    return targetPath
  }

  if (!repoRoot) {
    return targetPath
  }

  const relativePath = path.relative(repoRoot, targetPath)
  if (!relativePath) {
    return "."
  }

  return relativePath.startsWith("..") ? targetPath : relativePath
}

function formatCompactPathList(values, repoRoot, limit = 5) {
  const normalized = (values || []).filter(Boolean).map((value) => formatPathForDisplay(repoRoot, value))
  if (normalized.length === 0) {
    return "(none)"
  }

  if (normalized.length <= limit) {
    return normalized.join(", ")
  }

  return `${normalized.slice(0, limit).join(", ")} (+${normalized.length - limit} more)`
}

function appendHarnessRegistryMetadata(lines, result, { expandedCommands = false, expandedDocs = false } = {}) {
  lines.push("registry sources:")
  lines.push(`  bundled: ${formatPathForDisplay(result.repoRoot, result.registryPaths?.bundled)}`)
  lines.push(`  repo-local: ${formatPathForDisplay(result.repoRoot, result.registryPaths?.repoLocal)}`)

  if (result.commands?.length > 0) {
    if (expandedCommands) {
      lines.push("supported commands:")
      for (const command of result.commands) {
        lines.push(`  - ${command}`)
      }
    } else {
      lines.push(`commands: ${result.commands.join(" | ")}`)
    }
  }

  if (Object.keys(result.schemas || {}).length > 0) {
    lines.push("schemas:")
    for (const [name, schema] of Object.entries(result.schemas)) {
      lines.push(`  ${name}: ${schema}`)
    }
  }

  if (result.authoringDocs?.length > 0) {
    if (expandedDocs) {
      lines.push("authoring docs:")
      for (const doc of result.authoringDocs) {
        lines.push(`  - ${doc}`)
      }
    } else {
      lines.push(`authoring docs: ${result.authoringDocs.join(" | ")}`)
    }
  }
}

function formatHarnessProfileTagText(profile) {
  const tags = []
  if (profile.active) {
    tags.push("active")
  }
  if (profile.source) {
    tags.push(profile.source)
  }
  if (!profile.exists) {
    tags.push("missing")
  }
  if (profile.error) {
    tags.push("invalid")
  }

  return tags.length > 0 ? ` [${tags.join(", ")}]` : ""
}

function formatHarnessListResult(result) {
  const lines = [
    `repo: ${result.repoName}`,
    `path: ${result.repoRoot}`,
    `active profile: ${result.activeProfileId}`,
    `registry version: ${result.version}`,
  ]

  appendHarnessRegistryMetadata(lines, result)

  lines.push("profiles:")
  if (result.profiles.length === 0) {
    lines.push("  (none)")
    return lines.join("\n")
  }

  for (const profile of result.profiles) {
    const labelText = profile.label ? ` — ${profile.label}` : ""
    lines.push(`  - ${profile.id}${formatHarnessProfileTagText(profile)}${labelText}`)
    if (profile.description) {
      lines.push(`    ${profile.description}`)
    }
    if (profile.purpose) {
      lines.push(`    purpose: ${profile.purpose}`)
    }
    lines.push(`    path: ${formatPathForDisplay(result.repoRoot, profile.profilePath)}`)
    lines.push(`    dispatch: ${profile.loop?.dispatchPrompt || "(none)"}`)
    if (profile.error) {
      lines.push(`    error: ${profile.error}`)
    }
  }

  return lines.join("\n")
}

function formatHarnessInspectResult(result) {
  const lines = [
    `repo: ${result.repoName}`,
    `path: ${result.repoRoot}`,
    `active profile: ${result.activeProfileId}`,
    `profile: ${result.profile.id}`,
    `state: ${result.profile.active ? "active" : "inactive"}`,
    `source: ${result.profile.source || "unknown"}`,
    `path: ${formatPathForDisplay(result.repoRoot, result.profile.sourcePath || result.profile.profilePath)}`,
    `label: ${result.profile.label || "(none)"}`,
  ]

  if (result.profile.description) {
    lines.push(`description: ${result.profile.description}`)
  }
  if (result.profile.purpose) {
    lines.push(`purpose: ${result.profile.purpose}`)
  }
  if (result.profile.surfaces?.length > 0) {
    lines.push(`surfaces: ${result.profile.surfaces.join(", ")}`)
  }

  lines.push(`dispatch prompt: ${result.profile.loop?.dispatchPrompt || "(none)"}`)
  lines.push(`registered: ${result.profile.registered ? "yes" : "discovered-by-convention"}`)

  appendHarnessRegistryMetadata(lines, result, { expandedCommands: true, expandedDocs: true })

  return lines.join("\n")
}

function formatHarnessTraceListResult(result) {
  const lines = [
    `repo: ${result.repoName}`,
    `path: ${result.repoRoot}`,
    `harness dir: ${formatPathForDisplay(result.repoRoot, result.harnessDir)}`,
    `index: ${formatPathForDisplay(result.repoRoot, result.indexPath)}`,
    `total runs: ${result.total}`,
    `outcomes: ${HARNESS_TRACE_OUTCOMES.join(" | ")}`,
    `failure categories: ${HARNESS_TRACE_FAILURE_CATEGORIES.join(" | ")}`,
  ]

  lines.push("runs:")
  if (!result.runs || result.runs.length === 0) {
    lines.push("  (none)")
    return lines.join("\n")
  }

  for (const run of result.runs) {
    const tagParts = [run.outcome || "(pending)"]
    if (run.failureCategory) tagParts.push(run.failureCategory)
    const tag = tagParts.filter(Boolean).join(", ")
    const scenarioText = run.scenarioId ? ` scenario=${run.scenarioId}` : ""
    const profileText = run.profileId ? ` profile=${run.profileId}` : ""
    lines.push(`  - ${run.runId} [${tag}]${profileText}${scenarioText}`)
    if (run.startedAt || run.endedAt) {
      lines.push(`    started: ${run.startedAt || "(unknown)"}  ended: ${run.endedAt || "(open)"}`)
    }
    if (run.summary) {
      lines.push(`    ${run.summary}`)
    }
  }

  return lines.join("\n")
}

function formatHarnessTraceShowResult(result) {
  const summary = result.summary || {}
  const lines = [
    `repo: ${result.repoName}`,
    `path: ${result.repoRoot}`,
    `run id: ${result.runId}`,
    `bundle dir: ${formatPathForDisplay(result.repoRoot, result.bundleDir)}`,
    `kind: ${summary.kind || "harness-run"}`,
    `profile: ${summary.profileId || "(none)"}`,
    `scenario: ${summary.scenarioId || "(none)"}`,
    `outcome: ${summary.outcome || "(pending)"}`,
  ]

  if (summary.failureCategory) {
    lines.push(`failure category: ${summary.failureCategory}`)
  }
  lines.push(`started: ${summary.startedAt || "(unknown)"}`)
  lines.push(`ended: ${summary.endedAt || "(open)"}`)
  lines.push(`events: ${result.eventCount}`)
  lines.push(`artifacts: ${result.artifactCount} file(s), ${result.artifactDirCount} subdir(s)`)

  if (summary.summary) {
    lines.push("summary:")
    lines.push(`  ${summary.summary}`)
  }

  const metricEntries = Object.entries(summary.metrics || {})
  if (metricEntries.length > 0) {
    lines.push("metrics:")
    for (const [name, value] of metricEntries) {
      lines.push(`  ${name}: ${value}`)
    }
  }

  if (Array.isArray(summary.artifactRefs) && summary.artifactRefs.length > 0) {
    lines.push("artifact refs:")
    for (const ref of summary.artifactRefs) {
      lines.push(`  - ${ref}`)
    }
  }

  const contextEntries = Object.entries(summary.context || {})
  if (contextEntries.length > 0) {
    lines.push("context:")
    for (const [name, value] of contextEntries) {
      lines.push(`  ${name}: ${typeof value === "string" ? value : JSON.stringify(value)}`)
    }
  }

  return lines.join("\n")
}

function formatTracesListResult(result) {
  const { total, returned, records, sources } = result
  const lines = [
    `traces: ${total} total, showing ${returned}`,
    `  handoff events: ${sources.eventsDir}`,
    `  harness bundles: ${sources.harnessRunsDir}`,
    `  agentchattr index: ${sources.tracesIndexPath}`,
    ...(result.warnings ?? []).map(({ sourcePath, reason }) => `warning: ${sourcePath}: ${reason}`),
  ]

  if (records.length === 0) {
    lines.push("(no records match)")
    return lines.join("\n")
  }

  lines.push("")
  for (const r of records) {
    const when = r.ts ? r.ts.slice(0, 19).replace("T", " ") : "(no ts)"
    const lane = r.lane ? ` [${r.lane}]` : ""
    const actor = r.actor ? ` ${r.actor}` : ""
    const outcome = r.outcome ? ` (${r.outcome})` : ""
    lines.push(`${when}  ${r.kind}${lane}${actor}${outcome}`)
    lines.push(`  id: ${r.id}`)
    lines.push(`  ${r.summary}`)
  }
  return lines.join("\n")
}

function formatTracesShowResult(result) {
  const { kind, detail } = result
  if (kind === "harness") {
    return formatHarnessTraceShowResult({
      repoName: "(resolved)",
      repoRoot: "",
      runId: detail.runId,
      bundleDir: detail.bundleDir,
      summary: detail.summary,
      eventCount: detail.eventCount,
      artifactCount: detail.artifactCount,
      artifactDirCount: detail.artifactDirCount,
    })
  }

  const rec = detail.record
  const lines = [
    `kind: ${kind}`,
    `id: ${rec.id}`,
    `ts: ${rec.ts || "(no ts)"}`,
  ]
  if (rec.lane) lines.push(`lane: ${rec.lane}`)
  if (rec.actor) lines.push(`actor: ${rec.actor}`)
  if (rec.outcome) lines.push(`outcome: ${rec.outcome}`)
  lines.push(`summary: ${rec.summary}`)
  lines.push(`source: ${rec.sourcePath}`)
  if (detail.raw) {
    lines.push("")
    lines.push("raw:")
    lines.push(JSON.stringify(detail.raw, null, 2))
  }
  return lines.join("\n")
}

function formatHarnessEvalListResult(result) {
  const lines = [
    `repo: ${result.repoName}`,
    `path: ${result.repoRoot}`,
    `benchmark version: ${result.version}`,
  ]
  lines.push(`bundled dir: ${formatPathForDisplay(result.repoRoot, result.scenariosDirs.bundled)}`)
  lines.push(
    `repo-local dir: ${
      result.scenariosDirs.repoLocal
        ? formatPathForDisplay(result.repoRoot, result.scenariosDirs.repoLocal)
        : "(none)"
    }`,
  )
  lines.push(`categories: ${result.categories.join(" | ")}`)
  if (result.filterCategory) {
    lines.push(`filter: category=${result.filterCategory}`)
  }
  lines.push(`total scenarios: ${result.scenarios.length}`)

  lines.push("scenarios:")
  if (result.scenarios.length === 0) {
    lines.push("  (none)")
    return lines.join("\n")
  }

  for (const scenario of result.scenarios) {
    const tagParts = [scenario.source || "unknown"]
    if (scenario.category) tagParts.push(scenario.category)
    if (!scenario.requiresDiff) tagParts.push("diffless")
    const tag = tagParts.filter(Boolean).join(", ")
    const labelText = scenario.label ? ` — ${scenario.label}` : ""
    lines.push(`  - ${scenario.id} [${tag}]${labelText}`)
    if (scenario.description) lines.push(`    ${scenario.description}`)
    if (scenario.profileRefs.length > 0) {
      lines.push(`    profiles: ${scenario.profileRefs.join(", ")}`)
    }
    if (scenario.hardFailureCategories.length > 0) {
      lines.push(`    hard failures: ${scenario.hardFailureCategories.join(", ")}`)
    }
    lines.push(`    path: ${formatPathForDisplay(result.repoRoot, scenario.sourcePath)}`)
  }

  return lines.join("\n")
}

function formatHarnessEvalInspectResult(result) {
  const scenario = result.scenario
  const lines = [
    `repo: ${result.repoName}`,
    `path: ${result.repoRoot}`,
    `scenario: ${scenario.id}`,
    `source: ${scenario.source || "unknown"}`,
    `path: ${formatPathForDisplay(result.repoRoot, scenario.sourcePath)}`,
    `category: ${scenario.category}`,
    `label: ${scenario.label || "(none)"}`,
  ]
  if (scenario.description) lines.push(`description: ${scenario.description}`)
  if (scenario.purpose) lines.push(`purpose: ${scenario.purpose}`)
  lines.push(`expected primary outcome: ${scenario.expectedPrimaryOutcome}`)
  lines.push(`requires diff: ${scenario.requiresDiff ? "yes" : "no"}`)
  lines.push(
    `requires delegation acknowledgement: ${scenario.requiresDelegationAcknowledgement ? "yes" : "no"}`,
  )
  lines.push(
    `profiles: ${scenario.profileRefs.length > 0 ? scenario.profileRefs.join(", ") : "(none)"}`,
  )
  lines.push(
    `hard failures: ${
      scenario.hardFailureCategories.length > 0 ? scenario.hardFailureCategories.join(", ") : "(none)"
    }`,
  )
  if (scenario.tags.length > 0) lines.push(`tags: ${scenario.tags.join(", ")}`)

  if (scenario.artifactRefs.length > 0) {
    lines.push("artifact refs:")
    for (const ref of scenario.artifactRefs) {
      const headParts = [ref.kind || "artifact"]
      if (ref.label) headParts.push(ref.label)
      lines.push(`  - ${headParts.join(": ")}`)
      if (ref.path) lines.push(`    path: ${ref.path}`)
      if (ref.note) lines.push(`    note: ${ref.note}`)
    }
  }

  lines.push(`categories: ${result.categories.join(" | ")}`)
  lines.push(`outcomes: ${result.outcomes.join(" | ")}`)
  lines.push(`hard failure vocabulary: ${result.hardFailureCategories.join(" | ")}`)
  return lines.join("\n")
}

function formatStartupResult(result) {
  const lines = [
    `repo: ${result.repoName}`,
    `path: ${result.repoRoot}`,
  ]

  const agentCheckLine = formatAgentCheck(result.agentCheck)
  if (agentCheckLine) {
    lines.push(agentCheckLine)
  }

  lines.push(`branch: ${result.branch || "(unknown)"}`)
  lines.push(`dirty files: ${formatCompactPathList(result.dirtyPaths, result.repoRoot)}`)
  lines.push(`agents: ${result.activeAgents?.length ? result.activeAgents.join(", ") : "(none)"}`)
  if (result.laneIds?.length > 0) {
    lines.push(`lanes: ${result.laneIds.join(", ")}`)
  }

  lines.push(`active profile: ${result.harness?.activeProfile || "(none)"}`)
  if (result.harness?.dispatchPrompt) {
    lines.push(`dispatch prompt: ${result.harness.dispatchPrompt}`)
  }
  if (result.harness?.error) {
    lines.push(`harness warning: ${summarizeError(result.harness.error)}`)
  }
  if (result.cgraph) {
    lines.push(`cgraph: ${result.cgraph.status}`)
    for (const line of result.cgraph.lines || []) {
      lines.push(`  - ${line}`)
    }
  }

  lines.push("read first:")
  if (result.readFirstPaths?.length > 0) {
    for (const relativePath of result.readFirstPaths) {
      lines.push(`  - ${relativePath}`)
    }
  } else {
    lines.push("  - (no repo guidance files found)")
  }

  lines.push("focus:")
  if (result.focusLanes?.length > 0) {
    for (const lane of result.focusLanes) {
      const roleText = lane.role ? ` [${lane.role}]` : ""
      lines.push(`  - lane ${lane.laneId || "?"}${roleText}: ${lane.status} — ${lane.task || "(none)"}`)
      lines.push(`    owner=${lane.owner || "(unassigned)"} reviewer=${lane.reviewer || "(unassigned)"}`)
      lines.push(`    locks: ${formatCompactPathList(lane.lockPaths, result.repoRoot, 3)}`)
      if (lane.nextAction) {
        lines.push(`    next: ${lane.nextAction}`)
      }
    }
  } else {
    lines.push("  - board is clear; no active in-progress or review lanes")
  }

  lines.push("commands:")
  for (const command of result.commands || []) {
    lines.push(`  - ${command}`)
  }

  if (result.note) {
    lines.push(`note: ${result.note}`)
  }

  return lines.join("\n")
}

function formatAgentCheck(agentCheck) {
  if (!agentCheck) {
    return ""
  }

  switch (agentCheck.status) {
    case "verified":
      return `agent check: ${agentCheck.agentName} (${agentCheck.sourceLabel})`
    case "ambiguous":
      return `agent check: ambiguous (${agentCheck.candidates.join(", ")}; ${agentCheck.sourceLabel}; set BTRAIN_AGENT to pin it)`
    case "unknown":
      return `agent check: unknown (${agentCheck.sourceLabel}; set BTRAIN_AGENT to pin it if needed)`
    case "unconfigured":
      return "agent check: unconfigured (add agent names to .btrain/project.toml to enable verification)"
    default:
      return ""
  }
}

function normalizeActorName(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : ""
}

function computeActorRoleOnLane(lane, normalizedActor) {
  const ownerMatch = normalizeActorName(lane?.owner) === normalizedActor
  const reviewerMatch = normalizeActorName(lane?.reviewer) === normalizedActor
  if (ownerMatch && reviewerMatch) return "owner+reviewer"
  if (ownerMatch) return "owner"
  if (reviewerMatch) return "reviewer"
  return ""
}

function truncateTaskText(task, limit = 120) {
  const text = typeof task === "string" ? task.trim() : ""
  if (!text) return ""
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}

export function resolveReminderActor(options, result) {
  const explicit = typeof options?.actor === "string" ? options.actor.trim() : ""
  if (explicit) return explicit
  const detected = result?.agentCheck?.agentName
  return typeof detected === "string" ? detected.trim() : ""
}

export function buildAssignedWorkReminderLines(result, actor) {
  const normalizedActor = normalizeActorName(actor)
  if (!normalizedActor) return []
  if (!Array.isArray(result?.lanes)) return []

  const matches = []
  for (const lane of result.lanes) {
    if (!lane || lane.status === "resolved") continue
    const role = computeActorRoleOnLane(lane, normalizedActor)
    if (!role) continue
    matches.push({ lane, role })
  }

  if (matches.length === 0) return []

  matches.sort((left, right) => {
    const leftId = String(left.lane._laneId || "")
    const rightId = String(right.lane._laneId || "")
    return leftId.localeCompare(rightId)
  })

  const actorDisplay = typeof actor === "string" ? actor.trim() : ""
  const countLabel = matches.length === 1 ? "1 other lane" : `${matches.length} other lanes`
  const header = `reminder (${actorDisplay || normalizedActor}): ${countLabel} still assigned to you`
  const lines = [header]
  for (const { lane, role } of matches) {
    const laneId = lane._laneId || "(unknown)"
    const task = truncateTaskText(lane.task) || "(no task)"
    lines.push(`  - lane ${laneId}: ${lane.status} — ${task} (${role})`)
  }
  return lines
}

// Spec 029 FR-041: which model providers are out or back. It is information
// only, so a missing or damaged record never stops a handoff.
async function readProviderNotice(repoRoot) {
  try {
    const { availabilityNotice, defaultFactoryRoot, readProviders } = await import("./factory/providers.mjs")
    return availabilityNotice(await readProviders(defaultFactoryRoot()), { now: Date.now(), config: await readProjectConfig(repoRoot) })
  } catch {
    return ""
  }
}

// `threadLines` (spec 024 FR-12) maps a lane id to its Slack thread line;
// only `btrain handoff` passes it.
function printHandoffState(result, { threadLines = new Map(), providerNotice = "" } = {}) {
  console.log(`repo: ${result.repoName}`)
  const agentCheckLine = formatAgentCheck(result.agentCheck)
  if (agentCheckLine) {
    console.log(agentCheckLine)
  }

  if (result.lanes) {
    if (result.laneSummary) console.log(result.laneSummary)
    for (const lane of result.lanes) {
      console.log("")
      console.log(`--- lane ${lane._laneId} ---`)
      console.log(`task: ${lane.task || "(none)"}`)
      console.log(`status: ${lane.status}`)
      if (lane.archived) console.log("archived: yes")
      console.log(`active agent: ${lane.owner || "(unassigned)"}`)
      console.log(`peer reviewer: ${lane.reviewer || "(unassigned)"}`)
      console.log(`mode: ${lane.reviewMode || "manual"}`)
      const ageWarning = laneAgeWarning(lane)
      if (ageWarning) console.log(`attention: ${ageWarning}`)
      for (const line of buildDelegationPacketSummaryLines(lane.delegationPacket)) {
        console.log(line)
      }
      console.log(`locked files: ${lane.lockPaths?.length ? lane.lockPaths.join(", ") : "(none)"}`)
      console.log(`lock state: ${lane.lockState || "clear"}`)
      console.log(`next: ${lane.nextAction || "(none)"}`)
      if (threadLines.has(lane._laneId)) {
        console.log(threadLines.get(lane._laneId))
      }
      if (lane.reasonCode) {
        console.log(`reason code: ${lane.reasonCode}`)
      }
      if (lane.reasonTags?.length) {
        console.log(`reason tags: ${lane.reasonTags.join(", ")}`)
      }
      if (lane.repairOwner) {
        console.log(`repair owner: ${lane.repairOwner}`)
      }
      if (lane.repairAttempts) {
        console.log(`repair attempts: ${lane.repairAttempts}`)
      }
      if (lane.repairEscalation) {
        console.log(`repair escalation: ${lane.repairEscalation}`)
      }
      for (const line of buildCgraphSummaryLines(lane.cgraph)) {
        console.log(line)
      }
    }
    if (result.locks && result.locks.length > 0) {
      console.log("")
      console.log("active locks:")
      for (const lock of result.locks) {
        console.log(`  lane ${lock.lane}: ${lock.path} (${lock.owner})`)
      }
    }
  } else {
    // Single-lane output
    console.log(`task: ${result.current.task || "(none)"}`)
    console.log(`status: ${result.current.status}`)
    console.log(`active agent: ${result.current.owner || "(unassigned)"}`)
    console.log(`peer reviewer: ${result.current.reviewer || "(unassigned)"}`)
    console.log(`mode: ${result.current.reviewMode || "manual"}`)
    for (const line of buildDelegationPacketSummaryLines(result.current.delegationPacket)) {
      console.log(line)
    }
    console.log(`next: ${result.current.nextAction || "(none)"}`)
    if (threadLines.has("")) {
      console.log(threadLines.get(""))
    }
    if (result.current.reasonCode) {
      console.log(`reason code: ${result.current.reasonCode}`)
    }
    if (result.current.reasonTags?.length) {
      console.log(`reason tags: ${result.current.reasonTags.join(", ")}`)
    }
    if (result.current.repairOwner) {
      console.log(`repair owner: ${result.current.repairOwner}`)
    }
    if (result.current.repairAttempts) {
      console.log(`repair attempts: ${result.current.repairAttempts}`)
    }
    if (result.current.repairEscalation) {
      console.log(`repair escalation: ${result.current.repairEscalation}`)
    }
    for (const line of buildCgraphSummaryLines(result.current.cgraph)) {
      console.log(line)
    }
  }

  console.log("")
  console.log(result.guidance)
  console.log("")
  console.log("ACT NOW — do not ask permission, do not summarize the next step and stop.")
  console.log("  needs-review (you are reviewer): do the review now, then `btrain handoff resolve --lane <id> --summary \"...\"`.")
  console.log("  PR flow: the lane owner creates or links the PR, requests bot review, and records the merge.")
  console.log("  in-progress (you are owner): keep working the task; only flip to needs-review after real completed work + filled reviewer context + `pre-handoff` skill.")
  console.log('  new work: `btrain handoff claim --task "..." --owner "..." --files "..."` picks a free lane or opens one.')
  if (result.overrides?.length > 0) {
    console.log("")
    console.log("active overrides:")
    for (const record of result.overrides) {
      const scope = record.scope === "lane" && record.laneId ? `lane ${record.laneId}` : "repo"
      console.log(`  ${record.id}: ${record.action} (${scope}; requested by ${record.requestedBy}; confirmed by ${record.confirmedBy})`)
    }
  }
  if (providerNotice) {
    console.log("")
    console.log("model providers:")
    for (const line of providerNotice.split("\n")) console.log(`  ${line}`)
  }
  console.log("")
  console.log(`handoff file: ${result.handoffPath}`)
  if (result.stateHash) {
    console.log(`state hash: ${result.stateHash}`)
  }
}

function printHookInstallResult(label, result) {
  if (!result) {
    return
  }
  if (result.installed) {
    console.log(`${label}: ${result.reason}`)
    return
  }
  if (result.reason === "existing-hook") {
    console.log(`${label}: skipped (existing hook found — install or merge it manually)`)
    return
  }
  if (result.reason === "not-a-git-repo") {
    console.log(`${label}: skipped (not a git repo)`)
    return
  }
  if (result.reason === "hooks-disabled") {
    console.log(
      `${label}: not installed — core.hooksPath disables git hooks here (empty or not a directory), so this gate would never run. Unset it or point it at a directory, then re-run.`,
    )
  }
}

async function runHandoffShowNext(repoRoot, options) {
  const result = await checkHandoff(repoRoot, { includeArchived: true })
  let nextAction = ""
  let laneLabel = ""
  if (result.lanes) {
    const requestedLane = typeof options.lane === "string" ? options.lane.trim() : ""
    if (!requestedLane) {
      throw new BtrainError({
        message: "`btrain handoff show-next` requires --lane when [lanes] is enabled.",
        reason: "Multi-lane repos need an explicit lane so btrain knows which Next Action to expand.",
        fix: `btrain handoff show-next --lane <id>`,
        context: `Available lanes: ${result.lanes.map((lane) => lane._laneId).join(", ")}`,
      })
    }
    const lane = result.lanes.find((entry) => entry._laneId === requestedLane)
    if (!lane) {
      throw new BtrainError({
        message: `Unknown lane "${requestedLane}".`,
        reason: "No lane with that id is configured.",
        fix: `Pick one of: ${result.lanes.map((entry) => entry._laneId).join(", ")}`,
      })
    }
    nextAction = lane.nextAction || ""
    laneLabel = `lane ${requestedLane}`
  } else {
    nextAction = result.current?.nextAction || ""
    laneLabel = "current"
  }

  if (!nextAction) {
    console.log(`${laneLabel}: no next action set.`)
    return
  }

  const spillPath = extractSpillPathFromNextAction(nextAction)
  if (!spillPath) {
    console.log(`${laneLabel} (inline):`)
    console.log(nextAction)
    return
  }

  const spill = await readSpilledNextActionBody(repoRoot, nextAction)
  if (!spill || spill.missing) {
    console.log(`${laneLabel} (pointer, spill file missing):`)
    console.log(nextAction)
    if (spill?.path) {
      console.log(`expected: ${spill.path}`)
    }
    return
  }

  console.log(`${laneLabel} (spilled from ${spillPath}):`)
  console.log(spill.body)
}

async function runHcleanup(repoRoot, keep) {
  const config = await readProjectConfig(repoRoot)
  const results = await compactHandoffHistory(repoRoot, { config, keep, actorLabel: "btrain hcleanup" })
  const laneConfigs = getLaneConfigs(config) || []
  let totalArchived = 0
  let totalKept = 0

  for (const result of results) {
    const label = result.laneId || (laneConfigs.length > 0 ? "repo" : "default")
    if (result.archivedCount > 0) {
      console.log(`lane ${label}: archived ${result.archivedCount} entries, kept ${result.keptCount}`)
      console.log(`  archive: ${path.relative(repoRoot, result.archivePath) || result.archivePath}`)
    } else {
      console.log(`lane ${label}: ${result.keptCount} entries, nothing to trim (keep=${result.keep})`)
    }
    totalArchived += result.archivedCount
    totalKept += result.keptCount
  }

  console.log("")
  console.log(`archived: ${totalArchived} entries`)
  console.log(`kept: ${totalKept} warm entries`)
}

async function maybeAutoStartDashboard(repoRoot) {
  if (!shouldAutoStartDashboard()) {
    return
  }
  const dashboardConfig = await readProjectConfigSafe(repoRoot)
  if (dashboardConfig && !isFeatureEnabled(dashboardConfig, "dashboard")) {
    return
  }
  try {
    const result = await ensureDashboard(repoRoot)
    if (result.started) {
      console.log(`dashboard: ${result.browserOpened ? "opened" : "started"} ${result.url}`)
      if (result.browserError) {
        console.error(`dashboard browser warning: ${result.browserError}`)
      }
    }
  } catch (error) {
    if (error.code !== "ENOENT") {
      console.error(`dashboard warning: ${error.message}`)
    }
  }
}

async function runDashboardCommand(repoRoot, subcommand, options) {
  if (subcommand === "status") {
    const status = await getDashboardStatus(repoRoot)
    if (!status.running) {
      console.log("dashboard: stopped")
      return
    }
    console.log(`dashboard: running (pid ${status.pid})`)
    console.log(`url: ${status.url}`)
    return
  }

  if (subcommand === "stop") {
    const result = await stopDashboard(repoRoot)
    console.log(result.stopped ? `dashboard: stopped (pid ${result.pid})` : "dashboard: not running")
    return
  }

  await assertFeatureEnabled(repoRoot, "dashboard", `btrain dashboard ${subcommand}`)

  if (subcommand === "open") {
    const status = await getDashboardStatus(repoRoot)
    if (status.running) {
      await openDashboardUrl(status.url)
      console.log(`dashboard: opened ${status.url}`)
      return
    }
  }

  const result = await ensureDashboard(repoRoot, {
    openBrowser: subcommand === "open" || !options["no-open"],
    port: options.port,
  })
  if (result.disabled) {
    console.log("dashboard: disabled by BTRAIN_DASHBOARD_DISABLED")
    return
  }
  console.log(`dashboard: ${result.started ? "started" : "running"} (pid ${result.pid})`)
  console.log(`url: ${result.url}`)
  if (result.browserError) {
    console.error(`dashboard browser warning: ${result.browserError}`)
  }
}

// Lane-locked runners get an allowlist, not a blocklist: new repo-wide
// commands are locked out by default instead of silently escaping the lane.
const LANE_LOCKED_ALLOWED_COMMANDS = new Set([
  "formal",
  "handoff",
  "pr",
  "status",
  "locks",
  "doctor",
  "review",
  "traces",
  "transitions",
])

// Commands that deliver nothing afterwards: `btrain slack` delivers itself,
// and the others are not about one repository's lanes.
const NO_DELIVERY_COMMANDS = new Set(["slack", "factory", "context", "init", "help", "--help", "-h", "--version", "-v"])

// The repository the command ran in, for Slack delivery after it (spec 024
// WS4), or null. deliverAfterCommand catches a failure to resolve it.
async function slackDeliveryRepo() {
  const [command, ...rest] = process.argv.slice(2)
  if (!command || NO_DELIVERY_COMMANDS.has(command)) return null
  const options = parseOptions(rest)
  if (command === "review" && rest[0] === "context" && options.local) return null
  return resolveRepoRoot(options.repo)
}

// Scoped reviewer sessions can inspect the lane and record one local verdict.
async function enforcePeerReviewScope(command, rest) {
  const subcommand = rest[0]?.startsWith("--") ? "" : rest[0] || ""
  const options = parseOptions(rest)
  const readOnly = (command === "handoff" && ["", "show-next"].includes(subcommand))
    || (command === "formal" && subcommand === "show")
    || (command === "locks" && !subcommand)
    || (command === "status" && !options.repair)
    || (command === "review" && ["code", "context"].includes(subcommand))
    || (command === "pr" && subcommand === "status")
  if (readOnly) return
  const { current } = await checkHandoff(await resolveRepoRoot(options.repo), { laneId: options.lane })
  if (command === "handoff" && subcommand === "fix" && current?.status === "needs-review"
      && current.lastUpdated === reviewRound().updated && reviewRound().id) return
  const verdict = command === "handoff" && ["resolve", "request-changes"].includes(subcommand)
  // A verdict must not link a PR or inject next-action instructions.
  if (verdict && !["final", "override-id", "pr", "next", "owner", "allow-pr", "allow-merge"].some(flag => options[flag] !== undefined)) {
    const round = reviewRound()
    const late = round.id && await recordMovedReview(options, subcommand, round)
    if (late?.round) return late
    if (late) {
      console.log(late === "duplicate" ? "Late verdict already recorded." : "Late verdict recorded without changing the lane.")
      return true
    }
    if (current?.status === "needs-review" && current.lastUpdated === round.updated) {
      const problem = verdictIntentProblem({ subcommand, options, laneId: options.lane, reviewHead: current.reviewHead })
      if (problem) throw new BtrainError(problem)
      return
    }
  }
  if (command === "review" && ["run", "check"].includes(subcommand) && current?.status === "needs-review"
    && current.lastUpdated === reviewRound().updated) return
  throw new BtrainError({
    message: "This command is outside the scope of dispatched peer review.",
    reason: "A dispatched reviewer can record one local verdict.",
    fix: `Ask the lane owner (${current?.owner || "unassigned"}) to take the next action.`,
  })
}

async function run() {
  const [, , command, ...rest] = process.argv

  if (!command || command === "help" || command === "--help" || command === "-h") {
    printHelp()
    return
  }

  const latePeer = process.env.BTRAIN_PEER_REVIEW === "1" && await enforcePeerReviewScope(command, rest)
  if (latePeer === true) return

  // A lane-locked runner is pinned to one lane's work: only lane-scoped
  // workflow commands are permitted. Everything else — registry, roster,
  // scaffolding, hooks, overrides, cleanup — is out of scope by default.
  // (`doctor --repair` has its own lane-scoped guard in its handler.)
  if (process.env.BTRAIN_LANE_LOCKED === "1" && !LANE_LOCKED_ALLOWED_COMMANDS.has(command)) {
    throw new BtrainError({
      message: `\`btrain ${command}\` is not available in a lane-locked session.`,
      reason: "BTRAIN_LANE_LOCKED=1 pins this runner to a single lane; only lane-scoped workflow commands are permitted.",
      fix: "Run this command from an unscoped session, or unset BTRAIN_LANE_LOCKED if this runner should manage the repository.",
    })
  }

  if (command === "init") {
    const options = parseOptions(rest.filter((token) => token !== "-y"))
    if (rest.includes("-y")) options.yes = true
    normalizeBooleanFlags(options, INIT_BOOLEAN_FLAGS)
    const targetPath = options._[0]
    if (!targetPath) {
      throw new BtrainError({
        message: "`btrain init` requires a repo path.",
        reason: "No positional argument was provided.",
        fix: "btrain init /path/to/repo",
      })
    }

    const wantsTracked = options.tracked === true || options.shared === true
    const wantsLocal = options.local === true || options["exclude-local"] === true
    if (wantsTracked && wantsLocal) {
      throw new BtrainError({
        message: "`btrain init` cannot combine --tracked/--shared with --local/--exclude-local.",
        reason: "Tracked storage commits btrain files; local storage keeps them out of git.",
        fix: "Pick one: `btrain init <path>` (local, default) or `btrain init <path> --tracked`.",
      })
    }
    if (options["refresh-skills"] && options["core-only"]) {
      throw new BtrainError({
        message: "`btrain init` cannot combine --refresh-skills with --core-only.",
        reason: "--core-only skips the bundled skills, and --refresh-skills updates them.",
        fix: "Drop one flag: `btrain init <path> --refresh-skills`.",
      })
    }
    const storage = wantsTracked ? "tracked" : wantsLocal ? "local" : ""
    const resolvedTarget = path.resolve(targetPath)
    let existingConfig = null
    try {
      existingConfig = await readProjectConfig(resolvedTarget)
    } catch {
      existingConfig = null
    }
    const projectExists = existingConfig !== null
    const defaultStorage = normalizeStorageMode(process.env.BTRAIN_INIT_STORAGE) || "local"
    const newRepoStorage = storage || defaultStorage
    const baseFeatureMap = projectExists
      ? getEffectiveFeatureMap(existingConfig)
      : getNewRepoFeatureBase(newRepoStorage)

    let featureMap
    try {
      const hasFeatureFlags = options.features !== undefined || options.feature !== undefined || options["no-feature"] !== undefined
      if (hasFeatureFlags) {
        featureMap = resolveFeatureMap({
          base: baseFeatureMap,
          features: options.features,
          enable: options.feature,
          disable: options["no-feature"],
        })
      }
    } catch (error) {
      throw new BtrainError({
        message: error.message,
        reason: "A feature name passed to --features, --feature, or --no-feature is not recognized.",
        fix: "Run `btrain features list` to see the feature names.",
      })
    }

    let agents = parseAgentList(options.agent, options.agents)
    let reviewer = typeof options.reviewer === "string" ? options.reviewer.trim() : ""
    if (!projectExists && shouldPromptForInit({ yes: options.yes === true })) {
      const answers = await promptInitChoices({
        featureMap: featureMap || baseFeatureMap,
        agents: agents.length > 0 ? agents : DEFAULT_INIT_AGENTS,
        reviewer,
      })
      featureMap = answers.featureMap
      agents = answers.agents
      reviewer = answers.reviewer
    }

    const result = await initRepo(targetPath, {
      hooks: options.hooks === true ? true : options["no-hooks"] === true ? false : undefined,
      agent: agents,
      reviewer,
      storage,
      defaultStorage,
      ignoreTarget: options["exclude-local"] === true ? "exclude" : undefined,
      featureMap,
      lanesPerAgent: options["lanes-per-agent"],
      scaffoldBundledSkills: !options["core-only"],
      scaffoldDevTools: !options["core-only"],
    })
    console.log(`Initialized ${result.repoName}`)
    console.log(`repo: ${result.repoRoot}`)
    if (result.registration?.registered === false) {
      console.log(`registry: skipped (${result.registration.reason}). ${result.registration.hint}`)
    } else {
      console.log(`home: ${result.homeDir}`)
    }
    console.log(`handoff: ${result.repoPaths.handoffPath}`)
    if (result.storageMode === "local") {
      const ignoreLabel = result.ignoreResult
        ? `${path.relative(result.repoRoot, result.ignoreResult.path) || result.ignoreResult.path}${result.ignoreResult.changed ? " (added .btrain/)" : " (already ignores .btrain/)"}`
        : "unchanged"
      console.log("storage: local (all btrain state lives in .btrain/, ignored by git)")
      console.log(`ignore: ${ignoreLabel}`)
      console.log(renderLocalInstructionsHint(result.repoRoot))
    } else if (result.storageDetected === "legacy-artifacts") {
      console.log("storage: tracked (existing committed btrain files detected; not migrated)")
    } else if (result.storageDetected !== "project-toml" || storage) {
      console.log("storage: tracked")
    }
    if (result.featureMap) {
      const enabled = FEATURE_IDS.filter((id) => result.featureMap[id])
      const disabled = FEATURE_IDS.filter((id) => !result.featureMap[id])
      console.log(`features: ${enabled.join(", ") || "(none)"}`)
      if (disabled.length > 0) {
        console.log(`features off: ${disabled.join(", ")} (enable later with: btrain features enable <name>)`)
      }
    }
    if (options["core-only"]) {
      console.log("bundled skills: skipped (--core-only)")
    } else if (result.bundledSkillsResult?.skippedReason === "self") {
      console.log("bundled skills: source bundle already present in this repo")
    } else if (result.bundledSkillsResult) {
      const copiedCount = result.bundledSkillsResult.copiedSkills.length
      console.log(
        copiedCount > 0
          ? `bundled skills: copied ${copiedCount} skill${copiedCount === 1 ? "" : "s"}`
          : result.bundledSkillsResult.blockedPaths?.length > 0
            ? "bundled skills: nothing copied (skipped paths below)"
            : "bundled skills: no missing bundled skills",
      )
    }
    if (options["refresh-skills"] && result.bundledSkillsResult && result.bundledSkillsResult.skippedReason !== "self") {
      printSkillRefresh(result.repoRoot, await refreshBundledSkills({
        skillsPath: result.repoPaths.skillsPath,
        agentSkillsPath: result.repoPaths.agentSkillsPath,
        transformText: result.storageMode === "local" ? localizeStateText : undefined,
        // Leave alone what the ordinary sync left alone: excluded skills and
        // skills of disabled features.
        skipSkills: result.bundledSkillsResult.skippedSkills,
      }))
    }
    if (options["core-only"]) {
      console.log("dev tools: skipped (--core-only)")
    } else if (result.devToolsResult?.skippedReason === "self") {
      console.log("dev tools: source bundle already present in this repo")
    } else if (result.devToolsResult?.missingTools?.length) {
      console.log(`dev tools: source bundle missing (${result.devToolsResult.missingTools.join(", ")})`)
    } else if (result.devToolsResult) {
      const copiedCount = result.devToolsResult.copiedFileCount
      console.log(
        copiedCount > 0
          ? `dev tools: copied ${copiedCount} file${copiedCount === 1 ? "" : "s"} (${result.devToolsResult.copiedTools.join(", ")})`
          : result.devToolsResult.blockedPaths?.length > 0
            ? "dev tools: nothing copied (skipped paths below)"
            : "dev tools: no missing dashboard / agentchattr files",
      )
    }
    // A symlink, or a file where the bundle has a directory, is the repo's
    // own arrangement: init skips it rather than writing through it.
    for (const blockedPath of [
      ...(result.bundledSkillsResult?.blockedPaths || []),
      ...(result.devToolsResult?.blockedPaths || []),
    ]) {
      console.log(`bundled copy skipped (symlink or wrong file type): ${blockedPath}`)
    }

    if (result.hookResult) {
      printHookInstallResult("pre-commit hook", result.hookResult.preCommit)
      printHookInstallResult("pre-push hook", result.hookResult.prePush)
      printHookInstallResult("commit-msg hook", result.hookResult.commitMsg)
    }
    return
  }

  if (command === "features") {
    const subcommand = ["list", "enable", "disable"].includes(rest[0]) ? rest[0] : "list"
    const options = parseOptions(subcommand === rest[0] ? rest.slice(1) : rest)
    const repoRoot = await resolveRepoRoot(options.repo)
    const config = await readProjectConfigSafe(repoRoot)
    if (!config) {
      throw new BtrainError({
        message: "`btrain features` requires an initialized repo.",
        reason: `No .btrain/project.toml was found at ${repoRoot}.`,
        fix: "Run `btrain init <repo-path>` first.",
      })
    }
    const currentMap = getEffectiveFeatureMap(config)

    if (subcommand === "list") {
      if (options.format === "json") {
        console.log(JSON.stringify({ storage: getStorageMode(config), explicit: hasFeaturesTable(config), features: currentMap }, null, 2))
        return
      }
      console.log(`repo: ${repoRoot}`)
      console.log(`storage: ${getStorageMode(config)}`)
      if (!hasFeaturesTable(config)) {
        const explicitOnly = FEATURES.filter((feature) => feature.explicitOnly).map((feature) => feature.id)
        console.log(`features: no [features] table, so every feature except ${explicitOnly.join(", ")} is on (pre-022 behavior); those are on only when set to true`)
      }
      for (const feature of FEATURES) {
        console.log(`  [${currentMap[feature.id] ? "x" : " "}] ${feature.id.padEnd(16)} ${feature.label} — ${feature.description}`)
      }
      console.log("change with: btrain features enable|disable <name>[,<name>...]")
      return
    }

    let ids
    try {
      ids = parseFeatureList(options._, `features ${subcommand}`)
    } catch (error) {
      throw new BtrainError({
        message: error.message,
        reason: "The feature name is not recognized.",
        fix: "Run `btrain features list` to see the feature names.",
      })
    }
    if (ids.length === 0) {
      throw new BtrainError({
        message: `\`btrain features ${subcommand}\` requires at least one feature name.`,
        reason: "No feature names were provided.",
        fix: `btrain features ${subcommand} formal,cgraph`,
      })
    }

    const enabling = subcommand === "enable"
    const nextMap = { ...currentMap }
    for (const id of ids) nextMap[id] = enabling
    const scaffoldSkills = enabling && ids.some((id) => SKILL_FEATURE_IDS.has(id))
    const scaffoldTools = enabling && ids.some((id) => DEV_TOOL_FEATURE_IDS.has(id))
    const result = await initRepo(repoRoot, {
      featureMap: nextMap,
      scaffoldBundledSkills: scaffoldSkills,
      scaffoldDevTools: scaffoldTools,
      // These two change what the managed instructions say.
      skipInstructionRefresh: !scaffoldSkills && !ids.some((id) => ["context_scout", "unblocked"].includes(id)),
    })
    if (result.hookResult) {
      console.log(`installed managed hooks: ${Object.keys(result.hookResult).join(", ")}`)
    }
    if (result.removedHooks?.length) {
      console.log(`removed managed hooks: ${result.removedHooks.join(", ")}`)
    }
    console.log(`${enabling ? "enabled" : "disabled"}: ${ids.join(", ")}`)
    if (!enabling) {
      const leftovers = ids.filter((id) => SKILL_FEATURE_IDS.has(id) || DEV_TOOL_FEATURE_IDS.has(id))
      if (leftovers.length > 0) {
        console.log("note: files already scaffolded for these features were left in place; delete them by hand if unwanted.")
      }
    }
    return
  }

  if (command === "agents") {
    const subcommand = ["set", "add"].includes(rest[0]) ? rest[0] : null
    if (!subcommand) {
      throw new BtrainError({
        message: "`btrain agents` requires a subcommand.",
        reason: "No subcommand was provided.",
        fix: "btrain agents set --repo . --agent claude --agent codex",
        context: "Available subcommands: set, add.",
      })
    }

    const options = parseOptions(rest.slice(1))
    const repoRoot = await resolveRepoRoot(options.repo)
    const result = await syncActiveAgents(repoRoot, {
      mode: subcommand,
      agent: options.agent,
      lanesPerAgent: options["lanes-per-agent"],
    })

    console.log(`Updated active agents for ${result.repoName}`)
    console.log(`repo: ${result.repoRoot}`)
    console.log(`handoff: ${result.repoPaths.handoffPath}`)
    return
  }

  if (command === "dashboard") {
    const subcommand = ["start", "status", "open", "stop"].includes(rest[0]) ? rest[0] : null
    if (!subcommand) {
      throw new BtrainError({
        message: "`btrain dashboard` requires a subcommand.",
        reason: "No dashboard action was provided.",
        fix: "btrain dashboard start",
        context: "Available subcommands: start, status, open, stop.",
      })
    }
    const options = parseOptions(rest.slice(1))
    const repoRoot = await resolveRepoRoot(options.repo)
    await runDashboardCommand(repoRoot, subcommand, options)
    return
  }

  if (command === "transitions") {
    const options = parseOptions(rest)
    const format = String(options.format || "json").trim().toLowerCase()
    if (format === "json") {
      console.log(JSON.stringify(TRANSITION_ROWS, null, 2))
      return
    }
    if (format === "mermaid") {
      process.stdout.write(formatTransitionsMermaid())
      return
    }
    throw new BtrainError({
      message: `Unknown transitions format: ${format}.`,
      reason: "The transition contract supports machine-readable JSON or a Mermaid state diagram.",
      fix: "btrain transitions --format json|mermaid",
    })
  }

  if (command === "formal") {
    const options = parseOptions(rest.slice(1))
    const root = await resolveRepoRoot(options.repo)
    const config = await readProjectConfig(root)
    const scoped = process.env.BTRAIN_LANE_LOCKED === "1" || process.env.BTRAIN_PEER_REVIEW === "1"
    if (scoped && realpathSync(resolveStateRoot(root)) !== realpathSync(resolveStateRoot(process.env.BTRAIN_REPO || process.cwd()))) {
      throw Error("Formal command outside repository scope.")
    }
    // runFormal checks the current owner and status again before authoring.
    const author = process.env.BTRAIN_PEER_REVIEW !== "1" && ["decide", "draft", "author"].includes(rest[0])
    if (scoped && ((!author && rest[0] !== "show") || !options.lane || options.lane !== process.env.BTRAIN_LANE)) {
      throw Error("Scoped sessions can inspect their own lane. Only active writers can author drafts.")
    }
    const lane = options.lane ? (await checkHandoff(root, { laneId: options.lane })).current : undefined
    if (rest[0] === "author") options.input = await writerInput(process.stdin)
    const controller = new AbortController()
    const cancel = () => controller.abort()
    if (rest[0] === "check") process.on("SIGINT", cancel)
    let result
    try {
      result = await runFormal({ root, config, options: {...options, signal:controller.signal}, lane, command: rest[0], actor: detectCurrentAgent(config).agentName })
    } finally {
      process.off("SIGINT", cancel)
    }
    console.log(JSON.stringify({ schemaVersion: 1, ...result }, null, options.json ? 0 : 2))
    if (controller.signal.aborted) process.exitCode = 130
    else if (result.checks?.some(c => ["budget_exhausted","cancelled","unverified","invalid_input","tool_unavailable","timeout","policy_blocked","pending"].includes(c.status))) process.exitCode = 2
    else if (["check", "assess", "scan"].includes(rest[0]) && (result.status === "review" || result.findings?.length)) process.exitCode = 1
    return
  }

  if (command === "handoff") {
    const subcommand = ["claim", "update", "request-changes", "resolve", "fix", "confirm-fix", "show-next", "pull-pr", "wait"].includes(rest[0]) ? rest[0] : null
    const options = parseOptions(subcommand ? rest.slice(1) : rest)

    if (options.help || options.h) {
      printHelp()
      return
    }

    const repoRoot = await resolveRepoRoot(options.repo)
    if (options["ack-late-review"] !== undefined) {
      if (subcommand !== "update") throw new Error("Use handoff update --ack-late-review.")
      return acknowledgeLateReviews(repoRoot, options)
    }
    if (process.env.BTRAIN_PEER_REVIEW !== "1" || (!subcommand && reviewRound().id)) {
      await recordLaneActivity(repoRoot, options, "handoff", subcommand)
    }

    if (subcommand === "wait") {
      const config = await readProjectConfig(repoRoot)
      const laneConfigs = getLaneConfigs(config)
      const laneId = typeof options.lane === "string" ? options.lane.trim() : ""
      if (laneConfigs && !laneId) {
        throw new BtrainError({
          message: "`btrain handoff wait` requires --lane in a multi-lane repo.",
          reason: "A repo-wide hash would wake the agent for unrelated lane activity.",
          fix: `Use --lane with one of: ${laneConfigs.map((lane) => lane.id).join(", ")}.`,
        })
      }

      const timeoutSeconds = parsePositiveSeconds(options.timeout, 3600, "--timeout")
      const pollIntervalSeconds = parsePositiveSeconds(options["poll-interval"], 2, "--poll-interval")
      const waitResult = await waitForHandoffStateChange(repoRoot, {
        laneId,
        sinceHash: typeof options.since === "string" ? options.since : "",
        timeoutMs: Math.round(timeoutSeconds * 1000),
        pollIntervalMs: Math.round(pollIntervalSeconds * 1000),
        // stderr keeps stdout's "handoff changed" / "timed out" contract.
        onBaseline: (hash) => {
          console.error(`waiting for ${laneId ? `lane ${laneId}` : "handoff"} to change from state hash ${hash}`)
        },
      })

      const lateWarnings = await pendingReviewWarnings(repoRoot, laneId)
      if (waitResult.timedOut) {
        console.log(`timed out waiting for ${laneId ? `lane ${laneId}` : "handoff"} after ${timeoutSeconds}s`)
        console.log(`state hash: ${waitResult.result.stateHash}`)
        for (const warning of lateWarnings) console.log(warning)
        process.exitCode = 2
        return
      }

      console.log("handoff changed")
      printHandoffState(waitResult.result, { providerNotice: await readProviderNotice(repoRoot) })
      for (const warning of lateWarnings) console.log(warning)
      return
    }

    if (subcommand === "show-next") {
      await runHandoffShowNext(repoRoot, options)
      return
    }

    // Every subcommand below prints the lane it just wrote, and that display
    // is the one an agent reads. So each one runs the local-review probe on
    // the state it is about to show: an unaudited PR on the lane's branch,
    // and a live fallback, are facts about the lane that its record does not
    // carry. `pull-pr`'s lane-lock read and `show-next` stay local reads, and
    // the `wait` poll loop is left alone: it re-reads on every interval, and
    // the agent it wakes runs `btrain handoff` next.
    // Carry only the classified round into the normal verdict handlers. The
    // writer must acquire a new lease and verify the source again under lock.
    if (latePeer?.round) options[idleVerdict] = latePeer
    const displayedLane = { laneId: options.lane, localReviewGuidance: true }
    const showAdvisory = async (result, id = options.lane) => {
      if (!result.current) return
      const note = await formalGuidance(repoRoot, await readProjectConfig(repoRoot), id, result.current)
      if (note) console.log(note)
    }

    if (subcommand === "claim") {
      const claimed = await claimHandoff(repoRoot, {
        ...options,
        onEvent: (line) => console.log(line),
      })
      await maybeAutoStartDashboard(repoRoot)
      const result = await checkHandoff(repoRoot, { ...displayedLane, laneId: claimed._laneId || options.lane })
      printHandoffState(result)
      await showAdvisory(result, claimed._laneId || options.lane)
      return
    }

    if (subcommand === "update") {
      await patchHandoff(repoRoot, {
        ...options,
        onEvent: (line) => console.log(line),
      })
      const result = await checkHandoff(repoRoot, displayedLane)
      printHandoffState(result)
      return
    }

    if (subcommand === "fix" || subcommand === "confirm-fix") {
      const { fixHandoff, confirmFixHandoff } = await import("./review/fixes.mjs")
      if (Object.keys(options).some(key => !["_", "actor", "summary", "lane", "repo"].includes(key)) || options._.length) {
        throw new Error("Use only --actor, --summary, --lane and --repo for a fix decision.")
      }
      const fix = subcommand === "fix"
      await (fix ? fixHandoff : confirmFixHandoff)(repoRoot, { ...options, onEvent: line => console.log(line) })
      if (fix) markVerdictReturnedAtExit()
      console.log(fix ? "Reviewer fix recorded for owner confirmation." : "Owner confirmation recorded.")
      return
    }

    if (subcommand === "resolve") {
      await resolveHandoff(repoRoot, {
        ...options,
        onEvent: (line) => console.log(line),
      })
      markVerdictReturnedAtExit()
      if (process.env.BTRAIN_PEER_REVIEW === "1") {
        console.log("Peer approval recorded. Review complete.")
        return
      }
      const result = await checkHandoff(repoRoot, displayedLane)
      printHandoffState(result)
      const reminderActor = resolveReminderActor(options, result)
      const reminderLines = buildAssignedWorkReminderLines(result, reminderActor)
      if (reminderLines.length > 0) {
        console.log("")
        for (const line of reminderLines) {
          console.log(line)
        }
      }
      return
    }

    if (subcommand === "request-changes") {
      await requestChangesHandoff(repoRoot, {
        ...options,
        onEvent: (line) => console.log(line),
      })
      markVerdictReturnedAtExit()
      if (process.env.BTRAIN_PEER_REVIEW === "1") {
        console.log("Changes requested. Review complete.")
        return
      }
      const result = await checkHandoff(repoRoot, displayedLane)
      printHandoffState(result)
      return
    }

    if (subcommand === "pull-pr") {
      // Same binding as the `btrain pr` handlers: a lane-locked runner may
      // only pull its own lane's PR, not inspect another lane's comments.
      if (process.env.BTRAIN_LANE_LOCKED === "1") {
        const laneState = await checkHandoff(repoRoot, { laneId: options.lane })
        const linkedPr = String(laneState?.current?.prNumber || "").trim()
        const explicitPr = String(options.pr || "").trim()
        if (explicitPr && explicitPr !== linkedPr) {
          throw new BtrainError({
            message: linkedPr
              ? `This btrain runner is scoped to lane ${options.lane} (PR #${linkedPr}); refusing --pr ${explicitPr}.`
              : `This btrain runner is scoped to lane ${options.lane}, which has no linked PR; refusing --pr ${explicitPr}.`,
            reason: "Pulling another lane's PR would contaminate this lane's comment log.",
            fix: `Link the PR first with \`btrain handoff update --lane ${options.lane} --pr <number>\`, or run from an unscoped session.`,
          })
        }
      }
      await pullPrComments(repoRoot, options)
      return
    }

    // The read command, so it also runs the local-review probe: the lane's
    // head branch against the repository's open PRs. The mutating
    // subcommands above leave it to this one.
    const result = await checkHandoff(repoRoot, {
      laneId: options.lane, compact: !options.all, includeArchived: Boolean(options.all && !options.lane),
      localReviewGuidance: process.env.BTRAIN_PEER_REVIEW !== "1",
    })
    const sinceHash = typeof options.since === "string" ? options.since.trim() : ""
    if (sinceHash && result.stateHash && sinceHash === result.stateHash) {
      console.log("unchanged")
      console.log(`state hash: ${result.stateHash}`)
      // The hash covers the lane record, and a PR someone opened by hand
      // moves none of it, so "unchanged" is the right answer about the record
      // and the wrong one about the lane. A finding or a live fallback is
      // printed here; a lane with neither keeps the compact two-line answer,
      // which is what a polling agent reads.
      if (result.localReview?.reportable) {
        console.log(result.localReview.text.trim())
      }
      for (const warning of await pendingReviewWarnings(repoRoot, options.lane)) console.log(warning)
      return
    }
    // Spec 024 FR-12 (T020): each lane's Slack thread, empty with the publisher off.
    const readThreads = root => readLaneStates(root, {
      includeArchived: Boolean(options.all && !options.lane), archivedLane: options.lane,
    })
    printHandoffState(result, {
      threadLines: await threadLines(repoRoot, await readProjectConfig(repoRoot), readThreads), providerNotice: await readProviderNotice(repoRoot),
    })
    for (const warning of await pendingReviewWarnings(repoRoot, options.lane)) console.log(warning)
    await showAdvisory(result)
    if (process.env.BTRAIN_PEER_REVIEW === "1" && reviewRound().id && result.current.status === "needs-review") {
      const { pendingChecks } = await import("./review/checkpoint.mjs")
      const config = await readProjectConfig(repoRoot)
      const laneId = options.lane || ""
      const events = await readWorkflowEvents(repoRoot, config, laneId)
      const actor = result.agentCheck.agentName
      const attempt = await verifyAttempt({ repoRoot, config, laneId, lane: result.current, actor, events })
      for (const { state, argv } of pendingChecks(events, attempt, actor)) {
        console.log(`Previous check (${state}): btrain review check${laneId ? " --lane " + laneId : ""} -- ${argv.join(" ")}`)
      }
    }
    return
  }

  if (command === "harness") {
    const subcommand = ["list", "inspect", "trace", "eval"].includes(rest[0]) ? rest[0] : null
    if (!subcommand) {
      throw new BtrainError({
        message: "`btrain harness` requires a subcommand.",
        reason: "No subcommand was provided.",
        fix: "btrain harness list --repo .",
        context: "Available subcommands: list, inspect, trace, eval.",
      })
    }

    if (subcommand === "trace") {
      const traceSubcommand = ["list", "show"].includes(rest[1]) ? rest[1] : null
      if (!traceSubcommand) {
        throw new BtrainError({
          message: "`btrain harness trace` requires a subcommand.",
          reason: "No trace subcommand was provided.",
          fix: "btrain harness trace list --repo .",
          context: "Available subcommands: list, show.",
        })
      }

      const options = parseOptions(rest.slice(2))
      const repoRoot = await resolveRepoRoot(options.repo)
      const config = await readProjectConfig(repoRoot)
      const repoName = config?.project?.name || path.basename(repoRoot)

      if (traceSubcommand === "list") {
        const limit = Number.parseInt(options.limit, 10)
        const result = await listTraceBundles({
          repoRoot,
          limit: Number.isFinite(limit) && limit > 0 ? limit : undefined,
        })
        console.log(
          formatHarnessTraceListResult({
            ...result,
            repoName,
            repoRoot,
          }),
        )
        return
      }

      const runId = options["run-id"] || options.runId || options._[0]
      if (!runId || runId === true) {
        throw new BtrainError({
          message: "`btrain harness trace show` requires --run-id <id>.",
          reason: "No run id was provided.",
          fix: "btrain harness trace show --run-id <id> --repo .",
        })
      }

      const bundle = await readTraceBundleSummary({ repoRoot, runId })
      console.log(
        formatHarnessTraceShowResult({
          ...bundle,
          repoName,
          repoRoot,
        }),
      )
      return
    }

    if (subcommand === "eval") {
      const evalSubcommand = ["list", "inspect"].includes(rest[1]) ? rest[1] : null
      if (!evalSubcommand) {
        throw new BtrainError({
          message: "`btrain harness eval` requires a subcommand.",
          reason: "No eval subcommand was provided.",
          fix: "btrain harness eval list --repo .",
          context: "Available subcommands: list, inspect.",
        })
      }

      const options = parseOptions(rest.slice(2))
      const repoRoot = await resolveRepoRoot(options.repo)
      const config = await readProjectConfig(repoRoot)
      const repoName = config?.project?.name || path.basename(repoRoot)

      if (evalSubcommand === "list") {
        const result = await listBenchmarkScenarios({
          repoRoot,
          category: options.category,
        })
        console.log(
          formatHarnessEvalListResult({
            ...result,
            repoName,
            repoRoot,
          }),
        )
        return
      }

      const scenarioId = options.scenario || options._[0]
      if (!scenarioId || scenarioId === true) {
        throw new BtrainError({
          message: "`btrain harness eval inspect` requires --scenario <id>.",
          reason: "No scenario id was provided.",
          fix: "btrain harness eval inspect --scenario <id> --repo .",
        })
      }

      const result = await inspectBenchmarkScenario({ repoRoot, scenarioId })
      console.log(
        formatHarnessEvalInspectResult({
          ...result,
          repoName,
          repoRoot,
        }),
      )
      return
    }

    const options = parseOptions(rest.slice(1))
    const repoRoot = await resolveRepoRoot(options.repo)
    const config = await readProjectConfig(repoRoot)
    const activeProfileId = getConfiguredHarnessProfileId(config)
    const repoName = config?.project?.name || path.basename(repoRoot)

    if (subcommand === "list") {
      const result = await listHarnessProfiles({
        repoRoot,
        activeProfileId,
      })
      console.log(
        formatHarnessListResult({
          ...result,
          repoName,
          repoRoot,
        }),
      )
      return
    }

    const result = await inspectHarnessProfile({
      repoRoot,
      profileId: options.profile,
      activeProfileId,
    })

    if (!result?.profile) {
      const requestedProfile = options.profile || activeProfileId
      throw new BtrainError({
        message: `Unknown harness profile "${requestedProfile}".`,
        reason: "No repo-local or bundled harness profile matched the requested id.",
        fix: "Run `btrain harness list --repo .` to see available profiles.",
      })
    }

    console.log(
      formatHarnessInspectResult({
        ...result,
        repoName,
        repoRoot,
      }),
    )
    return
  }

  if (command === "traces") {
    const subcommand = ["list", "show"].includes(rest[0]) ? rest[0] : null
    if (!subcommand) {
      throw new BtrainError({
        message: "`btrain traces` requires a subcommand.",
        reason: "No subcommand was provided.",
        fix: "btrain traces list --repo .",
        context: "Available subcommands: list, show.",
      })
    }

    const options = parseOptions(rest.slice(1))
    const repoRoot = await resolveRepoRoot(options.repo)

    if (subcommand === "list") {
      const limit = Number.parseInt(options.limit, 10)
      const result = await listTraces({
        repoRoot,
        kind: options.kind,
        lane: options.lane,
        since: options.since,
        limit: Number.isFinite(limit) && limit > 0 ? limit : 50,
      })
      console.log(formatTracesListResult(result))
      return
    }

    // show
    const id = options.id || options._[0]
    if (!id || id === true) {
      throw new BtrainError({
        message: "`btrain traces show` requires an id.",
        reason: "No trace id was provided.",
        fix: "btrain traces show <id> --repo . (ids come from `btrain traces list`)",
      })
    }
    const result = await showTrace({ repoRoot, id, lane: options.lane })
    console.log(formatTracesShowResult(result))
    return
  }

  if (command === "register") {
    const options = parseOptions(rest)
    const targetPath = options._[0]
    if (!targetPath) {
      throw new BtrainError({
        message: "`btrain register` requires a repo path.",
        reason: "No positional argument was provided.",
        fix: "btrain register /path/to/repo",
      })
    }

    const result = await registerRepo(targetPath)
    if (result.registration?.registered === false) {
      console.log(`Not registered ${result.repoName}`)
      console.log(`repo: ${result.repoRoot}`)
      console.log(`registry: skipped (${result.registration.reason}). ${result.registration.hint}`)
    } else {
      console.log(`Registered ${result.repoName}`)
      console.log(`repo: ${result.repoRoot}`)
      console.log(`home: ${result.homeDir}`)
    }
    if (result.warnings.length > 0) {
      console.log("warnings:")
      for (const warning of result.warnings) {
        console.log(`- ${warning}`)
      }
    }
    return
  }

  if (command === "review") {
    const subcommand = ["run", "status", "code", "context", "check", "reconcile"].includes(rest[0]) ? rest[0] : null
    if (!subcommand) {
      throw new BtrainError({
        message: "`btrain review` requires a subcommand.",
        reason: "No subcommand was provided.",
        fix: "btrain review run --repo . --mode parallel",
        context: "Available subcommands: run, status, code, context, check, reconcile.",
      })
    }

    const delimiter = subcommand === "check" ? rest.indexOf("--") : -1
    const options = parseOptions(rest.slice(1, delimiter < 0 ? undefined : delimiter))
    const repoRoot = await resolveRepoRoot(options.repo)
    if (subcommand === "reconcile") {
      if (process.env.BTRAIN_LANE_LOCKED === "1" || process.env.BTRAIN_LOOP_ACTIVE === "1"
        || options["confirmed-stopped"] !== true || typeof options.reason !== "string" || !options.reason.trim()) {
        throw new Error("The lane owner must verify both processes stopped and supply --confirmed-stopped and --reason.")
      }
      const laneId = options.lane || ""
      const config = await readProjectConfig(repoRoot)
      if (getLaneConfigs(config) && !laneId) throw new Error("Specify the review lane.")
      const { handoffPath } = await checkHandoff(repoRoot, { laneId })
      const file = requestLockPath(path.join(resolveStateRoot(repoRoot), ".btrain", "reviews"), laneId)
      await withFileLock(file + ".reconcile", () => withFileLock(handoffPath + ".lock", async () => {
        const { current, agentCheck } = await checkHandoff(repoRoot, { laneId })
        if (agentCheck.status !== "verified" || agentCheck.agentName !== current.owner || current.status !== "needs-review") {
          throw new Error("Only the verified owner of a lane in needs-review may reconcile a stopped attempt.")
        }
        const events = await readWorkflowEvents(repoRoot, config, laneId)
        const attempt = activeAttempt(foldReviewRecord(events))
        const nonce = events.findLast(e => e.type === "review-attempt")?.details?.nonce
        if (!nonce || !attempt || attempt.id !== options.attempt) throw new Error("No matching open review attempt.")
        await reconcileStopped(file, nonce, () => appendWorkflowEvent(repoRoot, config, {
          type: "review-attempt-ended", laneId, actor: current.owner,
          details: { attemptId: attempt.id, outcome: "failed", detail: "operator-confirmed-stop", reason: options.reason },
        }))
      }))
      console.log("Stopped attempt recorded. Review remains pending.")
      return
    }
    if (subcommand === "context" && options.local) {
      const { localReviewContext, formatLocalReviewContext } = await import("./review/context.mjs")
      const result = await localReviewContext(repoRoot, { lane: options.lane })
      console.log(options.format === "json" ? JSON.stringify(result, null, 2) : formatLocalReviewContext(result))
      return
    }
    await recordLaneActivity(repoRoot, options, "review", subcommand)

    if (subcommand === "check") {
      if (process.env.BTRAIN_PEER_REVIEW !== "1" || !reviewRound().id || delimiter < 0) {
        throw new Error("Use review check inside a dispatched review with -- followed by the check.")
      }
      const { runCheck } = await import("./review/checkpoint.mjs")
      const laneId = options.lane || ""
      const { handoffPath, agentCheck } = await checkHandoff(repoRoot, { laneId })
      if (agentCheck.status !== "verified") throw new Error("Cannot verify reviewer identity.")
      const actor = agentCheck.agentName
      process.exitCode = await runCheck({
        repoRoot, actor, home: getBrainTrainHome(), argv: rest.slice(delimiter + 1), fresh: options.fresh === true,
        transaction: fn => withFileLock(handoffPath + ".lock", async () => {
          const { current: lane } = await checkHandoff(repoRoot, { laneId })
          const config = await readProjectConfig(repoRoot)
          const events = await readWorkflowEvents(repoRoot, config, laneId)
          const attempt = await verifyAttempt({ repoRoot, config, laneId, lane, actor, events })
          const append = (type, details) => appendWorkflowEvent(repoRoot, config, {
            type, laneId, actor, details: { schema: 1, ...attempt, ...details },
          })
          return fn({ attempt, events, lane, append })
        }),
      })
      return
    }

    if (subcommand === "run") {
      const result = await runReview({
        repoRoot,
        mode: options.mode,
        base: options.base,
        head: options.head,
        lane: options.lane,
      })
      console.log(formatReviewRunResult(result))
      if (result.status === "failed") {
        process.exitCode = 1
      }
      return
    }

    if (subcommand === "code") {
      const result = await reviewCode(repoRoot, { base: options.base, head: options.head, lane: options.lane })
      if (options.lane && options.base && process.env.BTRAIN_PEER_REVIEW !== "1") {
        try {
          const config = await readProjectConfig(repoRoot)
          const { current } = await checkHandoff(repoRoot, { laneId: options.lane })
          const plan = await preflightPlan(repoRoot, config, options.lane, current,
            detectCurrentAgent(config).agentName, options.base, options.head)
          if (plan) result.formal = plan
        } catch (error) {
          // Advisory planning must never change the code-review exit status.
          console.error(`Formal planning unavailable (${error.message}). Check the written rules before review.`)
        }
      }
      if (options.format === "json") {
        console.log(JSON.stringify(result, null, 2))
      } else {
        console.log(formatReviewCodeSummary(result))
        if (result.formal) console.log(planSummary(result.formal))
      }
      if (result.summary.hard > 0) {
        process.exitCode = 2
      }
      return
    }

    if (subcommand === "context") {
      const result = await reviewContext(repoRoot, {
        lane: options.lane,
        query: options.query,
        effort: options.effort,
        limit: options.limit,
        helperPath: options["unblocked-helper"],
      })
      if (options.format === "json") {
        console.log(JSON.stringify(result, null, 2))
      } else {
        console.log(formatReviewContextSummary(result))
      }
      if (result.status === "error") {
        process.exitCode = 2
      }
      return
    }

    // review status reads repo-wide review artifacts and the most recent
    // handoff regardless of lane, so it stays outside a lane-locked scope.
    if (process.env.BTRAIN_LANE_LOCKED === "1") {
      throw new BtrainError({
        message: "`btrain review status` is not available in a lane-locked session.",
        reason: "It reads repo-wide review artifacts and handoff state across lanes.",
        fix: "Use `btrain review code --lane <id>` or run review status from an unscoped session.",
      })
    }
    const result = await getReviewStatus(repoRoot)
    console.log(formatReviewStatus(result))
    return
  }

  if (command === "pr") {
    const subcommand = ["create", "status", "poll", "request-review"].includes(rest[0]) ? rest[0] : null
    if (!subcommand) {
      throw new BtrainError({
        message: "`btrain pr` requires a subcommand.",
        reason: "No subcommand was provided.",
        fix: "btrain pr status --lane <id>",
        context: "Available subcommands: create, status, poll, request-review.",
      })
    }

    const options = parseOptions(rest.slice(1))
    const repoRoot = await resolveRepoRoot(options.repo)
    await recordLaneActivity(repoRoot, options, "pr", subcommand)

    if (subcommand === "create") {
      await runPrCreate(repoRoot, options)
      return
    }

    if (subcommand === "status") {
      await runPrStatus(repoRoot, options)
      return
    }

    if (subcommand === "poll") {
      await runPrPoll(repoRoot, options)
      return
    }

    if (subcommand === "request-review") {
      await runPrRequestReview(repoRoot, options)
      return
    }
  }

  // Spec 029. The folder loads only when it is used.
  if (command === "factory") {
    const { runFactoryCommand } = await import("./factory/command.mjs")
    process.exitCode = await runFactoryCommand(rest[0]?.startsWith("--") ? "" : rest[0] ?? "", parseOptions(rest.slice(1)))
    return
  }

  if (command === "slack") {
    const subcommand = SLACK_SUBCOMMANDS.includes(rest[0]) ? rest[0] : null
    if (!subcommand) {
      throw new BtrainError({
        message: "`btrain slack` requires a subcommand.",
        reason: rest[0] ? `Unknown subcommand: ${rest[0]}.` : "No subcommand was provided.",
        fix: "btrain slack status",
        context: `Available subcommands: ${SLACK_SUBCOMMANDS.join(", ")}.`,
      })
    }
    const options = parseOptions(rest.slice(1))
    const repoRoot = await resolveRepoRoot(options.repo)
    const config = await readProjectConfig(repoRoot)
    // One object of readers (plan WS2), so a later subcommand can need
    // another without a change to this call.
    process.exitCode = await runSlackCommand(subcommand, options, {
      // The channel map is keyed by the registered path, the state root a
      // linked worktree shares, not the worktree's own path (FR-16).
      repoRoot: resolveStateRoot(repoRoot),
      config,
      slackDir: path.join(resolveStateRoot(repoRoot), ".btrain", "slack"),
      stdin: process.stdin,
      // Spec 025 T015: what the listener needs from core.mjs, which slack/
      // never imports (slack-readers.mjs).
      ...buildSlackReaders({ cliPath: fileURLToPath(import.meta.url) }),
    })
    return
  }

  if (command === "context") {
    const options = parseOptions(rest.slice(1))
    const repoRoot = await resolveRepoRoot(options.repo)
    await assertFeatureEnabled(repoRoot, "context_scout", "btrain context")
    const laneId = typeof options.lane === "string" ? options.lane.trim().toLowerCase() : ""
    const { attach, reportFailure } = await import("./context/attach.mjs")
    if (rest[0] === "attach" && options._.length === 1) {
      const { status, receipt } = await attach(repoRoot, {
        laneId, id: options._[0], question: typeof options.task === "string" ? options.task : "",
      })
      console.log(status === "unchanged" ? `Already attached to lane ${laneId} at revision ${receipt.revision}.`
        : `Attached ${receipt.sources.length} references to lane ${laneId} at revision ${receipt.revision}.`)
      return
    }
    if (rest[0] === "recheck" && options.failed && options.failed !== true) {
      await reportFailure(repoRoot, { laneId, paths: [options.failed].flat().flatMap(parseCsvList) })
      console.log(`Failure recorded. Affected criteria need another look: btrain review context --lane ${laneId} --local`)
      return
    }
    throw new BtrainError({
      message: "Use `btrain context attach <id> --lane <id>` or `btrain context recheck --lane <id> --failed <path>`.",
      reason: "The subcommand, saved investigation or failing path is missing.",
    })
  }

  if (command === "loop") {
    const options = parseOptions(rest)
    const repoRoot = await resolveRepoRoot(options.repo)
    await assertFeatureEnabled(repoRoot, "loop", "btrain loop")
    if (!options["dry-run"]) {
      const { checkFixDeadline } = await import("./review/fixes.mjs")
      const warning = await checkFixDeadline(repoRoot, options.lane || "")
      if (warning) console.log(warning)
    }
    const result = await runLoop({
      repoRoot,
      lane: options.lane,
      dryRun: !!options["dry-run"],
      maxRounds: options["max-rounds"],
      timeout: options.timeout,
      pollInterval: options["poll-interval"],
      onEvent: (line) => console.log(line),
    })
    console.log("")
    console.log(formatLoopResult(result))
    if (result.status === "failed" || result.status === "timed-out" || result.status === "max-rounds-exceeded") {
      process.exitCode = 1
    }
    return
  }

  if (command === "sync-skills") {
    const options = parseOptions(rest)
    const repoRoot = options.repo ? path.resolve(options.repo) : null
    const result = await syncSkills({
      repoRoot,
      skillName: options.skill,
      overwrite: !!options.force,
    })

    if (result.results.length === 0) {
      console.log("No repos registered yet.")
      return
    }

    for (const repoResult of result.results) {
      console.log(`- ${repoResult.name}`)
      console.log(`  path: ${repoResult.path}`)
      console.log(`  status: ${repoResult.status}`)
      if (repoResult.reason) {
        console.log(`  reason: ${repoResult.reason}`)
      }
      if (repoResult.copiedSkills?.length > 0) {
        console.log(`  skills: ${repoResult.copiedSkills.join(", ")}`)
      }
      if (repoResult.copiedTools?.length > 0) {
        console.log(`  tools: ${repoResult.copiedTools.join(", ")}`)
      }
      for (const blockedPath of repoResult.blockedPaths || []) {
        console.log(`  skipped (symlink or wrong file type): ${blockedPath}`)
      }
      console.log("")
    }
    return
  }

  if (command === "sync-templates") {
    const options = parseOptions(rest)
    const repoRoot = options.repo ? path.resolve(options.repo) : null
    const result = await syncTemplates({
      repoRoot,
      dryRun: !!options["dry-run"],
    })

    if (result.results.length === 0) {
      console.log("No repos registered yet.")
      return
    }

    console.log(result.results.map(formatSyncResult).join("\n\n"))
    return
  }

  if (command === "status") {
    const options = parseOptions(rest)
    const lane = typeof options.lane === "string" ? options.lane.trim().toLowerCase() : ""
    const repoRoot = options.repo
      ? path.resolve(options.repo)
      : lane
        ? await resolveRepoRoot()
        : null
    const statuses = await getStatus({
      repoRoot, lane, probePrs: true, compact: !options.json && !options.all, includeArchived: Boolean(options.all && !lane),
    })
    if (options.json) {
      console.log(JSON.stringify(statuses, null, 2))
      return
    }
    console.log(`btrain home: ${getBrainTrainHome()}`)
    console.log("")
    if (statuses.length === 0) {
      console.log("No repos registered yet.")
      return
    }
    console.log(statuses.map(formatRepoStatus).join("\n\n"))
    return
  }

  if (command === "doctor") {
    const options = parseOptions(rest)
    const scopedLane = process.env.BTRAIN_LANE_LOCKED === "1" && typeof options.lane === "string"
      ? options.lane.trim().toLowerCase()
      : ""
    if (options.repair && scopedLane) {
      throw new BtrainError({
        message: `This btrain runner is scoped to lane ${scopedLane}; refusing repo-wide doctor --repair.`,
        reason: "Doctor repairs can mutate handoffs, workflow events, and locks in every lane.",
        fix: "Run `btrain doctor` without --repair, or run the repair from an unscoped operator session.",
      })
    }
    const repoRoot = options.repo
      ? path.resolve(options.repo)
      : scopedLane
        ? await resolveRepoRoot()
        : null
    const results = await doctor({
      repoRoot,
      repair: !!options.repair,
      skipFeedback: !!options["skip-feedback"],
      lane: scopedLane,
      probePrs: true,
    })
    console.log(`btrain home: ${getBrainTrainHome()}`)
    console.log("")
    if (results.length === 0) {
      console.log("No repos registered yet.")
      return
    }
    for (const result of results) {
      if (!result.repoRoot) continue
      try {
        result.warnings.push(...await pendingReviewWarnings(result.repoRoot, scopedLane))
      } catch (error) {
        result.warnings.push("Could not check late reviews: " + error.message)
      }
    }
    if (options["test-roles"]) {
      const { testReviewers } = await import("./factory/doctor-roles.mjs")
      const tested = await resolveRepoRoot(options.repo)
      const target = results.find((result) => result.repoRoot === tested) ?? { repoRoot: tested, healthy: true, issues: [], warnings: [] }
      if (!results.includes(target)) results.push(target)
      const { issues, warnings } = await testReviewers(tested)
      target.issues.push(...issues)
      target.warnings.push(...warnings)
      if (issues.length) target.healthy = false
    }
    console.log(results.map(formatDoctorResult).join("\n\n"))
    if (results.some((result) => !result.healthy)) {
      process.exitCode = 1
    }
    return
  }

  if (command === "hooks") {
    const options = parseOptions(rest)
    const repoRoot = await resolveRepoRoot(options.repo)
    const result = await installGitHooks(repoRoot)

    if (result.preCommit.reason === "not-a-git-repo" && result.prePush.reason === "not-a-git-repo") {
      console.log("Not a git repo — nothing to install.")
      return
    }
    printHookInstallResult(`pre-commit hook (${repoRoot})`, result.preCommit)
    printHookInstallResult(`pre-push hook (${repoRoot})`, result.prePush)
    printHookInstallResult(`commit-msg hook (${repoRoot})`, result.commitMsg)
    if (Object.values(result).every((hook) => hook.reason === "hooks-disabled")) {
      // Nothing was installed and the gates cannot run; a zero exit would
      // read as a successful remediation.
      process.exitCode = 1
    }
    return
  }

  if (command === "repair") {
    const subcommand = rest[0] === "dispose" ? rest[0] : null
    if (!subcommand) {
      throw new BtrainError({
        message: "`btrain repair` requires a subcommand.",
        reason: "No subcommand was provided.",
        fix: 'btrain repair dispose --lane <id> --confirmed-by <human> --reason "..."',
        context: "Available subcommands: dispose.",
      })
    }
    const options = parseOptions(rest.slice(1))
    const repoRoot = await resolveRepoRoot(options.repo)
    const record = await disposeRepair(repoRoot, options)
    console.log(`repair disposition recorded${record.laneId ? ` for lane ${record.laneId}` : ""}: terminate`)
    console.log(`confirmed by: ${record.confirmedBy}`)
    console.log(`reason: ${record.reason}`)
    console.log(`next: ${record.next}`)
    return
  }

  if (command === "override") {
    const subcommand = ["grant", "consume", "list"].includes(rest[0]) ? rest[0] : null
    if (!subcommand) {
      throw new BtrainError({
        message: "`btrain override` requires a subcommand.",
        reason: "No subcommand was provided.",
        fix: "btrain override grant --action push --requested-by <agent> --confirmed-by <human> --reason \"...\" ",
        context: "Available subcommands: grant, consume, list.",
      })
    }

    const options = parseOptions(rest.slice(1))
    const repoRoot = await resolveRepoRoot(options.repo)

    if (subcommand === "grant") {
      const record = await grantOverride(repoRoot, options)
      const scope = record.scope === "lane" && record.laneId ? `lane ${record.laneId}` : "repo"
      console.log(`override granted: ${record.id}`)
      console.log(`action: ${record.action}`)
      console.log(`scope: ${scope}`)
      console.log(`requested by: ${record.requestedBy}`)
      console.log(`confirmed by: ${record.confirmedBy}`)
      console.log(`reason: ${record.reason}`)
      return
    }

    if (subcommand === "consume") {
      const record = await consumeOverride(repoRoot, {
        ...options,
        actorLabel: options.actor || "btrain override consume",
      })
      console.log(`override consumed: ${record.id}`)
      return
    }

    const overrides = await listActiveOverrides(repoRoot)
    if (overrides.length === 0) {
      console.log("No active overrides.")
      return
    }
    for (const record of overrides) {
      const scope = record.scope === "lane" && record.laneId ? `lane ${record.laneId}` : "repo"
      console.log(`${record.id}: ${record.action} (${scope}; requested by ${record.requestedBy}; confirmed by ${record.confirmedBy})`)
    }
    return
  }

  if (command === "repos") {
    const subcommand = ["enable", "disable", "remove", "prune"].includes(rest[0]) ? rest[0] : null
    const options = parseOptions(subcommand ? rest.slice(1) : rest)

    if (subcommand === "prune") {
      const removed = await pruneRepos()
      console.log(`Pruned ${removed.length} missing ${removed.length === 1 ? "repo" : "repos"}.`)
      return
    }

    if (subcommand) {
      const identifier = options._[0]
      if (!identifier) {
        throw new BtrainError({
          message: `\`btrain repos ${subcommand}\` requires a repo name or path.`,
          reason: "No repository identifier was provided.",
          fix: `btrain repos ${subcommand} /path/to/repo`,
        })
      }
      const repo = subcommand === "remove"
        ? await removeRepo(identifier)
        : await setRepoEnabled(identifier, subcommand === "enable")
      const verb = subcommand === "remove" ? "Removed" : subcommand === "enable" ? "Enabled" : "Disabled"
      console.log(`${verb} ${repo.name}`)
      console.log(`repo: ${repo.path}`)
      return
    }

    const repos = await listRepos()
    if (options.json) {
      console.log(JSON.stringify(repos, null, 2))
      return
    }
    if (repos.length === 0) {
      console.log("No repos registered yet.")
      return
    }

    for (const repo of repos) {
      console.log(`- ${repo.name} [${repo.enabled === false ? "disabled" : "enabled"}]: ${repo.path}`)
    }
    return
  }

  if (command === "startup") {
    const options = parseOptions(rest)
    const repoRoot = await resolveRepoRoot(options.repo)
    const result = await getStartupSnapshot(repoRoot)
    console.log(formatStartupResult(result))
    return
  }

  if (command === "locks") {
    const subcommand = ["release", "release-lane"].includes(rest[0]) ? rest[0] : null
    const options = parseOptions(subcommand ? rest.slice(1) : rest)
    const repoRoot = await resolveRepoRoot(options.repo)
    const scopedLane = process.env.BTRAIN_LANE_LOCKED === "1" && typeof options.lane === "string"
      ? options.lane.trim().toLowerCase()
      : ""

    if (subcommand === "release") {
      if (!options.path) {
        throw new BtrainError({
          message: "`btrain locks release` requires --path.",
          reason: "You must specify which lock path to release.",
          fix: "btrain locks release --path src/",
          context: "Run `btrain locks` to see all active lock paths.",
        })
      }
      if (scopedLane) {
        const matchingLocks = (await listLocks(repoRoot)).filter((lock) => lock.path === options.path)
        if (matchingLocks.some((lock) => lock.lane !== scopedLane)) {
          throw new BtrainError({
            message: `This btrain runner is scoped to lane ${scopedLane}; refusing to release a lock outside that lane.`,
            reason: "A lane-locked runner cannot mutate another lane's lock state.",
            fix: `Release only locks shown by \`btrain locks\` for lane ${scopedLane}.`,
          })
        }
      }
      const removed = await forceReleaseLockAudited(repoRoot, options.path, {
        lane: scopedLane,
        actorLabel: options.actor,
      })
      console.log(removed > 0 ? `Released lock: ${options.path}` : `No lock found: ${options.path}`)
      return
    }

    if (subcommand === "release-lane") {
      if (!options.lane) {
        throw new BtrainError({
          message: "`btrain locks release-lane` requires --lane.",
          reason: "You must specify which lane's locks to release.",
          fix: "btrain locks release-lane --lane a",
          context: "Run `btrain locks` to see which lanes have active locks.",
        })
      }
      const released = await releaseLaneLocksAudited(repoRoot, options.lane, {
        actorLabel: options.actor,
      })
      console.log(`Released ${released.length} lock(s) for lane ${options.lane}`)
      for (const lock of released) {
        console.log(`  ${lock.path} (${lock.owner})`)
      }
      return
    }

    // Default: list locks
    const allLocks = await listLocks(repoRoot)
    const locks = scopedLane ? allLocks.filter((lock) => lock.lane === scopedLane) : allLocks
    if (locks.length === 0) {
      console.log("No active locks.")
      return
    }

    console.log(`Active locks (${locks.length}):`)
    for (const lock of locks) {
      console.log(`  lane ${lock.lane}: ${lock.path} (${lock.owner}, ${lock.acquired_at})`)
    }
    return
  }

  if (command === "go") {
    const options = parseOptions(rest)
    const repoRoot = await resolveRepoRoot(options.repo)
    const config = await readProjectConfig(repoRoot)
    const laneConfigs = getLaneConfigs(config)

    console.log("# btrain go — agent bootstrap context")
    console.log("")
    console.log("Read these files to understand the project and your role:")
    console.log("")

    // 1. Agent instructions
    console.log("## Agent instructions")
    const isLocalStorage = getStorageMode(config) === "local"
    const claudeMd = path.join(repoRoot, "CLAUDE.md")
    const agentsMd = path.join(repoRoot, "AGENTS.md")
    const localAgentsMd = path.join(resolveStateRoot(repoRoot), ".btrain", "AGENTS.md")
    for (const filePath of isLocalStorage ? [localAgentsMd, claudeMd, agentsMd] : [claudeMd, agentsMd]) {
      try {
        await fs.access(filePath)
        console.log(`  ${path.relative(repoRoot, filePath)}`)
      } catch {
        // skip missing
      }
    }

    // 2. RTK
    console.log("")
    console.log("## Token Optimization")
    console.log("  Use `rtk` (Rust Token Killer) to execute shell commands when available.")
    console.log("  Example: `rtk git status` or `rtk npm test`.")

    // 3. Project config
    console.log("")
    console.log("## Project config")
    console.log(`  .btrain/project.toml`)
    if (config) {
      const agents = config.agents?.active || []
      console.log(`    agents: ${agents.length > 0 ? agents.join(", ") : "(none)"}`)
      if (laneConfigs) {
        console.log(`    lanes: ${laneConfigs.map((l) => l.id).join(", ")}`)
      }
    }

    // 3. Handoff state (do not read HANDOFF_*.md directly — use CLI)
    console.log("")
    console.log("## Current handoff state")
    console.log("  btrain handoff                # whose turn, what to do, lane guidance")
    console.log("  btrain status --repo .        # lane overview across repos")
    if (laneConfigs) {
      console.log(`  ${laneConfigs.length} lanes configured (${laneConfigs.map((l) => l.id).join(", ")})`)
    }
    console.log(`  Do NOT read ${isLocalStorage ? ".btrain/collab" : ".claude/collab"}/HANDOFF_*.md directly — always use the CLI.`)

    // 4. Lock registry
    console.log("")
    console.log("## File locks")
    const locks = await listLocks(repoRoot)
    if (locks.length > 0) {
      for (const lock of locks) {
        console.log(`  lane ${lock.lane}: ${lock.path} (${lock.owner})`)
      }
    } else {
      console.log("  (no active locks)")
    }

    // 5. Skills
    console.log("")
    console.log("## Skills")
    const skillsRel = isLocalStorage ? ".btrain/skills" : ".claude/skills"
    const skillsDir = path.join(repoRoot, skillsRel)
    try {
      const entries = await fs.readdir(skillsDir)
      const skillNames = entries.filter((e) => !e.startsWith(".")).sort()
      if (skillNames.length > 0) {
        console.log(`  ${skillsRel}/ (${skillNames.length} skills)`)
        for (const name of skillNames) {
          console.log(`    ${name}`)
        }
      } else {
        console.log("  (no skills)")
      }
    } catch {
      console.log(`  (no ${skillsRel}/ directory)`)
    }

    // 6. Settings
    console.log("")
    console.log("## Settings")
    for (const name of ["settings.json", "settings.local.json"]) {
      const settingsPath = path.join(repoRoot, ".claude", name)
      try {
        await fs.access(settingsPath)
        console.log(`  .claude/${name}`)
      } catch {
        // skip missing
      }
    }

    // 7. Spec-kit (if present)
    const specifyDir = path.join(repoRoot, ".specify")
    try {
      await fs.access(specifyDir)
      console.log("")
      console.log("## Spec-kit")
      console.log("  .specify/")
      const constitutionPath = path.join(specifyDir, "memory", "constitution.md")
      try {
        await fs.access(constitutionPath)
        console.log("  .specify/memory/constitution.md")
      } catch {
        // skip
      }
    } catch {
      // no .specify
    }

    // 8. Memory
    console.log("")
    console.log("## Memory")
    const memoryDir = path.join(repoRoot, ".claude", "projects")
    try {
      const memoryProjects = await fs.readdir(memoryDir)
      let found = false
      for (const proj of memoryProjects) {
        const memFile = path.join(memoryDir, proj, "memory", "MEMORY.md")
        try {
          await fs.access(memFile)
          console.log(`  .claude/projects/${proj}/memory/MEMORY.md`)
          found = true
        } catch {
          // skip
        }
      }
      if (!found) {
        console.log("  (no MEMORY.md files)")
      }
    } catch {
      console.log("  (no .claude/projects/ directory)")
    }

    // 9. Quick-start commands
    console.log("")
    console.log("## Quick-start commands")
    console.log("  btrain handoff              # see whose turn it is and what to do")
    console.log("  btrain locks                # see active file locks")
    console.log("  btrain doctor               # check repo health")
    if (laneConfigs) {
      console.log("  btrain handoff claim --task \"...\" --owner \"...\" --reviewer \"...\" --files \"...\"")
    } else {
      console.log("  btrain handoff claim --task \"...\" --owner \"...\" --reviewer \"...\"")
    }

    // 10. PR Status & Mission Prompt
    console.log("")
    console.log("## PR Status & Mission Prompt")
    const handoffState = await checkHandoff(repoRoot)
    const activeLanes = handoffState.lanes || (handoffState.current ? [handoffState.current] : [])
    let hasPr = false

    for (const lane of activeLanes) {
      if (lane.prNumber) {
        hasPr = true
        console.log(`\n### Lane ${lane._laneId || "(single)"} - PR #${lane.prNumber}`)
        let prUrl = ""
        try {
          const prData = await fetchPrMergeState(repoRoot, lane.prNumber)
          prUrl = prData.url
          let conflicts = "NO"
          if (prData.mergeable === "CONFLICTING" || prData.mergeStateStatus === "DIRTY") {
            conflicts = "YES"
          } else if (prData.mergeable === "UNKNOWN" || prData.mergeStateStatus === "UNKNOWN") {
            conflicts = "UNKNOWN"
          }
          console.log(`Conflicts: ${conflicts}`)
        } catch (e) {
          console.log("Conflicts: Could not check via gh")
        }

        if (prUrl) {
          console.log(`Fetching comments via Unblocked CLI for ${prUrl}...`)
          const unblockedResult = await runUnblockedHelper(repoRoot, ["get-urls", prUrl])
          if (unblockedResult && unblockedResult.status !== "skipped" && unblockedResult.status !== "error") {
            const summary = unblockedResult.summary || unblockedResult.sources?.[0]?.summary || "No summary available."
            console.log(`Unblocked Summary: ${summary}`)
          } else {
            console.log(`Unblocked fetch failed or skipped: ${unblockedResult?.skippedReason || unblockedResult?.error || "unknown"}`)
          }
        }

        console.log("\n*** MISSION PROMPT ***")
        console.log("Agent: Review the PR status above.")
        console.log("1. If there are comments, address them.")
        console.log("2. If there are merge conflicts, resolve them.")
        console.log("3. Once all comments and conflicts are resolved, merge the PR.")
      }
    }

    if (!hasPr) {
      console.log("  (no active PRs found in handoff lanes)")
    }

    return
  }

  if (command === "hcleanup") {
    const options = parseOptions(rest)
    const repoRoot = await resolveRepoRoot(options.repo)
    const keep = options.keep ? Number(options.keep) : 3
    await runHcleanup(repoRoot, keep)
    return
  }

  if (command === "push") {
    throw new BtrainError({
      message: "`btrain push` has been removed.",
      reason: "The push workflow was replaced by the handoff claim/update/resolve flow.",
      fix: "Use `btrain handoff claim`, `btrain handoff update`, and `btrain handoff resolve` instead.",
    })
  }

  throw new BtrainError({
    message: `Unknown command: "${command}".`,
    reason: "This is not a recognized btrain command.",
    fix: "Run `btrain --help` to see all available commands.",
  })
}

// Spec 024 WS4 (T017): Slack delivery runs once, after the command's output
// and its error, whether the command returned, set process.exitCode, or
// threw. It has its own time budget and cannot throw.
try {
  await run()
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
} finally {
  await deliverAfterCommand({ resolveRepo: slackDeliveryRepo, readConfig: readProjectConfig, readLanes: readLaneStates })
}
