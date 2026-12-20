// spec 014 FR-6 code-to-model validation harness.
//
// Drives the real btrain entry points (claimHandoff, patchHandoff,
// requestChangesHandoff, resolveHandoff, releaseLaneLocksAudited, and
// pr-flow's applyPrStatusToHandoff) with fast-check-generated command sequences
// against throwaway repos, and checks every step against the executable
// contract transcription in lane-lock-model.mjs.
//
// Opt-in: BTRAIN_FORMAL=1 npm run test:formal
//   BTRAIN_FORMAL_RUNS=<n>      property runs per mode (default 15)
//   BTRAIN_FORMAL_SEED=<n>      reproduce a recorded run
//   BTRAIN_FORMAL_TRACE_DIR=<p> where failing traces are written
//
// Expected baseline while designated drift exists (spec 014, Current
// Bootstrap Gaps; modeling brief, Known Incidents): CONTRACT mode ledgers
// designated drift, tallies candidate findings, and fails only on a
// divergence outside the documented ledger (a fresh `validation_mismatch`).
// Candidate findings surface through a dedicated todo test so they never
// pass silently. IMPLEMENTATION mode mirrors known drift and hunts for
// undesignated divergences. Deterministic todo witnesses keep designated
// contract gaps visible until the implementation is repaired.

import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import fc from "fast-check"

import {
  claimHandoff,
  patchHandoff,
  requestChangesHandoff,
  resolveHandoff,
  disposeRepair,
  doctor,
  releaseLaneLocksAudited,
  readAllLaneStates,
  readLockRegistry,
  readProjectConfig,
  BtrainError,
} from "../../src/brain_train/core.mjs"
import { applyPrStatusToHandoff } from "../../src/brain_train/pr-flow.mjs"
import {
  activateLocalReviewFallback,
  buildReviewerUnavailableEvidence,
  EVIDENCE_SOURCE_RUNNER_EXIT,
  readLaneEvents,
} from "../../src/brain_train/local_review.mjs"

// The captured provider errors the fallback reads (test/fixtures/runner-signals).
const SIGNAL_FIXTURES = path.resolve(
  path.dirname(new URL(import.meta.url).pathname), "..", "fixtures", "runner-signals",
)
import { applyTransition, TransitionRejection } from "../../src/brain_train/transitions.mjs"
import { LaneLockModel } from "./lane-lock-model.mjs"

const ENABLED = process.env.BTRAIN_FORMAL === "1"
const NUM_RUNS = Number(process.env.BTRAIN_FORMAL_RUNS || 15)
const SEED = process.env.BTRAIN_FORMAL_SEED ? Number(process.env.BTRAIN_FORMAL_SEED) : undefined
const TRACE_DIR =
  process.env.BTRAIN_FORMAL_TRACE_DIR || path.join(os.tmpdir(), "btrain-formal-traces")

const LANES = ["x", "y"]
const AGENTS = ["alpha", "beta", "gamma"]
// "src/" is an ancestor of "src/a/" and "src/b/", so generated claims and
// rescopes exercise prefix-overlap exclusivity, not only identical paths.
const FILE_POOL = ["src/", "src/a/", "src/b/", "docs/"]
const PR_NUMBER = "101"
const NEEDS_REVIEW_CONTEXT = {
  base: "main",
  "no-diff": true,
  preflight: "formal harness pre-flight: model and locks reviewed",
  changed: "probe files inside the locked scope",
  verification: "conformance property run against the contract model",
  gap: "none",
  why: "generated command sequence reached needs-review",
  "review-ask": "check state agreement with the contract model",
}

for (const name of [
  "BTRAIN_LANE",
  "BTRAIN_LANE_LOCKED",
  "BTRAIN_REPO",
  "BRAIN_TRAIN_AGENT",
  "BTRAIN_AGENT",
  "HANDOFF_HISTORY_PATH",
]) {
  delete process.env[name]
}

const PROJECT_TOML = `[project]
name = "formal-harness"

[agents]
active = ["alpha", "beta", "gamma"]

[lanes]
enabled = true
ids = ["x", "y"]

[lanes.x]
handoff_path = ".claude/collab/HANDOFF_X.md"

[lanes.y]
handoff_path = ".claude/collab/HANDOFF_Y.md"

[pr_flow]
enabled = true
base = "main"
required_bots = ["codex"]

[pr_flow.bots.codex]
aliases = ["codex[bot]"]
request_body = "@codex review"
`

async function makeRepo() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "btrain-formal-"))
  const repo = path.join(root, "repo")
  await fs.mkdir(path.join(repo, ".btrain"), { recursive: true })
  await fs.mkdir(path.join(repo, ".claude", "collab"), { recursive: true })
  await fs.writeFile(path.join(repo, ".btrain", "project.toml"), PROJECT_TOML)
  for (const lane of LANES) {
    await fs.writeFile(
      path.join(repo, ".claude", "collab", `HANDOFF_${lane.toUpperCase()}.md`),
      [
        "## Current",
        "",
        `Lane: ${lane}`,
        "Task: ",
        "Active Agent: ",
        "Peer Reviewer: ",
        "Status: idle",
        "Review Mode: manual",
        "Locked Files: ",
        "Next Action: Claim the next task.",
        "Base: ",
        "Last Updated: formal harness",
        "",
        "## Previous Handoffs",
        "",
      ].join("\n"),
    )
  }
  process.env.BRAIN_TRAIN_HOME = path.join(root, "home")
  return { root, repo }
}

// A refusal from the real entry points is a BtrainError, or, since the spec
// 015 FR-5 retirements of 2026-10-13, the transition gate's own
// TransitionRejection (an enforced legacy row). Anything else is a crash.
function isRejection(error) {
  return error instanceof BtrainError || error instanceof TransitionRejection
}

async function asAgent(agent, fn) {
  const previous = process.env.BTRAIN_AGENT
  process.env.BTRAIN_AGENT = agent
  try {
    return await fn()
  } finally {
    if (previous === undefined) delete process.env.BTRAIN_AGENT
    else process.env.BTRAIN_AGENT = previous
  }
}

function sortedPaths(list) {
  return (Array.isArray(list) ? list : [])
    .map((p) => String(p).trim())
    .filter(Boolean)
    .sort()
}

async function realSnapshot(repo, config) {
  const states = await readAllLaneStates(repo, config)
  const registry = await readLockRegistry(repo)
  const lanes = {}
  const repair = {}
  for (const id of LANES) {
    const s = states.find((x) => x._laneId === id) || {}
    lanes[id] = {
      status: s.status || "idle",
      owner: s.owner || "",
      reviewer: s.reviewer || "",
      reasonCode: String(s.reasonCode || ""),
      prLinked: Boolean(s.prNumber),
      lockedFiles: sortedPaths(s.lockedFiles),
      registry: registry.locks
        .filter((l) => l.lane === id)
        .map((l) => l.path)
        .sort(),
    }
    // Compared through explicit contract expectations, not raw equality:
    // the implementation's attempt-counting internals are not designated.
    repair[id] = {
      attempts: Number(s.repairAttempts) || 0,
      escalation: String(s.repairEscalation || ""),
      owner: String(s.repairOwner || ""),
    }
  }
  return { lanes, repair }
}

// Actor selectors resolve against the model's lane state at execution time so
// generated commands can deliberately probe wrong-actor authorization.
function resolveActor(model, lane, selector) {
  const s = model.lane(lane)
  if (selector === "owner") return s.owner || AGENTS[0]
  if (selector === "reviewer") return s.reviewer || AGENTS[1]
  return AGENTS.find((a) => a !== s.owner && a !== s.reviewer) || AGENTS[2]
}

// No *generated* FallbackResolve command (contract row 21, spec 002 "The
// evidenced reviewer-outage fallback"), although core.mjs now passes
// `localReviewFallbackCurrent` into the transition gate and row 21 is
// reachable in production.
//
// The reason is the evidence, not the gate: an activation needs each
// configured reviewer's own provider quota error, observed by btrain from a
// runner exit. A generated command cannot produce one — the generator would
// have to write the activation event itself, which is exactly the authorship
// the evidence design refuses, and the model would then accept a transition
// on proof the implementation never saw. The real transition is driven
// instead by the deterministic row 21 production witness at the end of this
// file, which activates the fallback from the captured provider fixtures, and
// the guards are covered in lane-lock-model-fallback.test.mjs.
function commandArb() {
  const lane = fc.constantFrom(...LANES)
  const actorSel = fc.constantFrom("owner", "owner", "reviewer", "reviewer", "third")
  return fc.oneof(
    { arbitrary: fc.record({ t: fc.constant("claim"), lane, owner: fc.constantFrom(...AGENTS), reviewer: fc.constantFrom(...AGENTS), files: fc.uniqueArray(fc.constantFrom(...FILE_POOL), { minLength: 1, maxLength: 2 }) }), weight: 3 },
    { arbitrary: fc.record({ t: fc.constant("update"), lane, actorSel, status: fc.constantFrom("needs-review", "needs-review", "ready-for-pr", "pr-review", "in-progress", "repair-needed", "ready-to-merge"), reason: fc.constantFrom("invalid-handoff", "lock-mismatch") }), weight: 4 },
    { arbitrary: fc.record({ t: fc.constant("requestChanges"), lane, actorSel }), weight: 2 },
    { arbitrary: fc.record({ t: fc.constant("resolve"), lane, actorSel, final: fc.boolean() }), weight: 3 },
    { arbitrary: fc.record({ t: fc.constant("prOutcome"), lane, outcome: fc.constantFrom("merged", "closed", "feedback", "clear", "waiting") }), weight: 3 },
    { arbitrary: fc.record({ t: fc.constant("rescope"), lane, actorSel, files: fc.uniqueArray(fc.constantFrom(...FILE_POOL), { minLength: 1, maxLength: 2 }) }), weight: 2 },
    { arbitrary: fc.record({ t: fc.constant("releaseLane"), lane }), weight: 1 },
    // spec 006 FR-29: the human disposition record that makes a repair-needed
    // exit legal. A human is outside the agent pool, so no actor selector.
    { arbitrary: fc.record({ t: fc.constant("dispose"), lane }), weight: 2 },
    // spec 005 FR-5 reassignment (spec 015 row 20, Q8): owner and/or reviewer
    // changes by owner, reviewer, or a third agent. A draw with neither role
    // is a metadata-only update instead.
    { arbitrary: fc.record({ t: fc.constant("reassign"), lane, actorSel, owner: fc.option(fc.constantFrom(...AGENTS), { nil: undefined }), reviewer: fc.option(fc.constantFrom(...AGENTS), { nil: undefined }) }).map(asMetadataWhenRoleless), weight: 2 },
  )
}

// spec 015 row 19: an update with neither role (and no status or files) is a
// metadata-only update, so it runs and is modeled as `metadata`. Relabeling
// with `map` keeps the random draws, so recorded seeds replay the same
// sequences, and shrinking toward no roles lands here too.
function asMetadataWhenRoleless(cmd) {
  if (cmd.owner !== undefined || cmd.reviewer !== undefined) return cmd
  return { t: "metadata", lane: cmd.lane, actorSel: cmd.actorSel }
}

async function dropLaneRegistry(repo, lane) {
  const locksPath = path.join(repo, ".btrain", "locks.json")
  const registry = JSON.parse(await fs.readFile(locksPath, "utf8"))
  registry.locks = (registry.locks || []).filter((lock) => lock.lane !== lane)
  await fs.writeFile(locksPath, JSON.stringify(registry, null, 2), "utf8")
}

async function runReal(repo, cmd, actor) {
  switch (cmd.t) {
    case "claim":
      return asAgent(cmd.owner, () =>
        claimHandoff(repo, {
          lane: cmd.lane,
          task: `formal probe ${cmd.lane}`,
          owner: cmd.owner,
          reviewer: cmd.reviewer,
          files: cmd.files.join(","),
        }),
      )
    case "update":
      return asAgent(actor, () =>
        patchHandoff(repo, {
          lane: cmd.lane,
          actor,
          status: cmd.status,
          ...(cmd.repeatRoles || {}),
          "no-dispatch": true,
          ...(cmd.status === "pr-review" ? { pr: PR_NUMBER } : {}),
          ...(cmd.status === "repair-needed" ? { "reason-code": cmd.reason || "invalid-handoff" } : {}),
          // The needs-review gate requires the six reviewer-context fields
          // and a diff check; the harness supplies real context and skips the
          // git diff because the throwaway repo has no git history.
          ...(cmd.status === "needs-review" ? NEEDS_REVIEW_CONTEXT : {}),
        }),
      )
    case "requestChanges":
      return asAgent(actor, () =>
        requestChangesHandoff(repo, {
          lane: cmd.lane,
          actor,
          summary: "formal probe findings",
          "reason-code": "spec-mismatch",
        }),
      )
    case "resolve":
      return asAgent(actor, () =>
        resolveHandoff(repo, {
          lane: cmd.lane,
          actor,
          final: cmd.final,
          summary: "formal probe resolution",
        }),
      )
    case "prOutcome":
      return asAgent(actor, () =>
        applyPrStatusToHandoff(
          repo,
          { lane: cmd.lane, pr: PR_NUMBER, actor },
          {
            overall: cmd.outcome === "clear" ? "ready-to-merge" : cmd.outcome,
            pr: { mergedAt: "2026-01-01T00:00:00Z" },
            bots:
              cmd.outcome === "feedback"
                ? [{ id: "codex", state: "feedback" }]
                : [{ id: "codex", state: "approved" }],
          },
        ),
      )
    case "rescope":
      // `btrain handoff update --files` without --status: the designated
      // rescope path.
      return asAgent(actor, () =>
        patchHandoff(repo, {
          lane: cmd.lane,
          actor,
          files: cmd.files.join(","),
          "no-dispatch": true,
        }),
      )
    case "releaseLane":
      // The audited CLI path: rejects unaudited releases of active lanes
      // (no override is ever granted in the throwaway repos).
      return releaseLaneLocksAudited(repo, cmd.lane)
    case "dispose":
      return disposeRepair(repo, {
        lane: cmd.lane,
        "confirmed-by": "human",
        reason: "formal probe disposition",
      })
    case "reassign":
      return asAgent(actor, () =>
        patchHandoff(repo, {
          lane: cmd.lane,
          actor,
          "no-dispatch": true,
          ...(cmd.owner !== undefined ? { owner: cmd.owner } : {}),
          ...(cmd.reviewer !== undefined ? { reviewer: cmd.reviewer } : {}),
        }),
      )
    case "metadata":
      return asAgent(actor, () =>
        patchHandoff(repo, { lane: cmd.lane, actor, next: "formal probe metadata", "no-dispatch": true }),
      )
    case "dropRegistry":
      return dropLaneRegistry(repo, cmd.lane)
    case "seedStatus":
      return seedLaneStatus(repo, cmd.lane, cmd.status)
    case "doctorRepair":
      return doctor({ repoRoot: repo, repair: true, skipFeedback: true })
    default:
      throw new Error(`unknown command ${cmd.t}`)
  }
}

function applyModel(model, cmd, actor) {
  switch (cmd.t) {
    case "claim":
      return model.claim(cmd)
    case "update":
      return model.update({
        lane: cmd.lane,
        actor,
        status: cmd.status,
        repeatRoles: cmd.repeatRoles,
        pr: cmd.status === "pr-review" ? PR_NUMBER : undefined,
        reason: cmd.status === "repair-needed" ? cmd.reason || "invalid-handoff" : undefined,
      })
    case "requestChanges":
      return model.requestChanges({ lane: cmd.lane, actor })
    case "resolve":
      return model.resolve({ lane: cmd.lane, actor, final: cmd.final })
    case "prOutcome":
      return model.prOutcome({ ...cmd, pr: PR_NUMBER })
    case "rescope":
      return model.rescope({ lane: cmd.lane, actor, files: cmd.files })
    case "releaseLane":
      return model.releaseLane(cmd)
    case "dispose":
      return model.dispose(cmd)
    case "reassign":
      return model.reassign({ lane: cmd.lane, actor, owner: cmd.owner, reviewer: cmd.reviewer })
    case "metadata":
      return model.metadata({ lane: cmd.lane, actor })
    case "dropRegistry":
      return model.dropRegistry(cmd)
    case "seedStatus":
      return model.seedStatus(cmd)
    case "doctorRepair":
      return model.doctorRepair()
    default:
      throw new Error(`unknown command ${cmd.t}`)
  }
}

// Per-step divergence classification. Designated drift (KNOWN_DRIFTS) is
// ledgered and never fails; candidate findings (README ledger) are tallied
// and surfaced through a dedicated todo test; anything unclassified is a
// fresh validation_mismatch and fails the run. `kind` is "allow" (the model
// rejected, the implementation accepted) or "state" (both accepted, states
// diverged).
const CANDIDATE_REASON_LABELS = new Map([
  // `resolve-from-idle`, `rescope-from-idle`, and `reassign-from-idle` are
  // not candidates: the idle-lane legacy paths (spec 015 L2, and the idle
  // source of L6 and L10) are enforced since 2026-10-13 (README ledger entry
  // 13). Entry 16 covers all remaining L10 sources. Acceptance is an unknown
  // divergence and fails the run. `approve-uncovered-lane` (L9, retired by
  // spec 023 WS3, ledger entry 14) is not a candidate either, nor are the
  // PR-flow entry reasons — `ready-for-pr-entry-requires-reviewer`,
  // `pr-review-from-invalid-status`, `pr-review-requires-owner`,
  // `pr-review-requires-linked-pr` and `ready-to-merge-requires-clear-bots` —
  // which L4's retired target slices enforce since ledger entry 18.
  ["metadata-update-requires-lane-agent", "metadata-actor-unchecked"],
  ["resolve-from-pr-flow-status", "resolve-from-pr-flow"],
  ["needs-review-from-invalid-status", "update-source-status"],
  ["repair-from-inactive", "update-source-status"],
  ["in-progress-from-invalid-status", "update-source-status"],
  ["no-linked-pr", "pr-outcome-source-status"],
  ["pr-outcome-from-invalid-status", "pr-outcome-source-status"],
])

// No designated drift remains after the drift-repair lane — the three
// former entries (close-without-merge, unaudited release, --final bypass)
// are enforced by the implementation and witnessed by passing regression
// tests below. Only candidate findings classify; they feed a failing gate,
// so classification cannot hide a new mismatch. Anything else — including a
// reappearance of a repaired drift — is an unknown divergence and fails.
function classifyDivergence(cmd, modelReason, kind, realLane, ctx = {}) {
  if (kind === "allow" && CANDIDATE_REASON_LABELS.has(modelReason)) {
    return { designated: false, label: CANDIDATE_REASON_LABELS.get(modelReason) }
  }
  return null
}

class Divergence extends Error {
  constructor(message, trace) {
    super(message)
    this.name = "Divergence"
    this.trace = trace
  }
}

async function executeSequence(mode, cmds) {
  const { root, repo } = await makeRepo()
  const trace = []
  const designatedTally = new Map()
  const candidateTally = new Map()
  const tainted = new Set()
  const record = (map, label) => map.set(label, (map.get(label) || 0) + 1)
  const ledger = (cls, cmd, real) => {
    record(cls.designated ? designatedTally : candidateTally, cls.label)
    tainted.add(cmd.lane)
  }
  try {
    const config = await readProjectConfig(repo)
    const model = new LaneLockModel({ lanes: LANES, agents: AGENTS, prFlowEnabled: true, mode })
    for (const lane of LANES) model.lane(lane).fileExists = true

    for (const [i, cmd] of cmds.entries()) {
      const actor = "actorSel" in cmd ? resolveActor(model, cmd.lane, cmd.actorSel) : cmd.owner || ""

      // A tainted lane carries adopted, ledgered drift: execute real-only
      // and keep the model synced by adoption so the untainted lanes stay
      // fully checked.
      if (mode === "contract" && tainted.has(cmd.lane)) {
        try {
          await runReal(repo, cmd, actor)
        } catch (error) {
          if (!isRejection(error) && error?.code !== "ENOENT") throw error
        }
        const snapNow = await realSnapshot(repo, config)
        model.adoptReal(cmd.lane, snapNow.lanes[cmd.lane])
        trace.push({ i, cmd, actor, taintedLane: true })
        continue
      }

      // Pre-command contract state of the target lane, for verifying that a
      // ledgered designated drift changed ONLY its designated fields.
      const preLane =
        mode === "contract" ? JSON.parse(JSON.stringify(model.lane(cmd.lane))) : null

      const expected = applyModel(model, cmd, actor)

      let realOk = true
      let realError = ""
      try {
        await runReal(repo, cmd, actor)
      } catch (error) {
        if (isRejection(error)) {
          realOk = false
          realError = error.message
        } else if (error?.code === "ENOENT") {
          // patchHandoff crashes with a raw fs error when the lane has never
          // been claimed (no handoff file). Treated as a rejection here and
          // listed in README.md as a robustness finding.
          realOk = false
          realError = `ENOENT crash: ${error.message}`
        } else {
          trace.push({ i, cmd, actor, crash: `${error.constructor?.name}: ${error.message}` })
          throw new Divergence(
            `step ${i} ${cmd.t}: unexpected ${error.constructor?.name}: ${error.message}`,
            trace,
          )
        }
      }

      const snap = await realSnapshot(repo, config)
      const real = snap.lanes
      const expectedState = model.snapshot()
      const step = {
        i,
        cmd,
        actor,
        modelOk: expected.ok,
        modelReason: expected.reason || "",
        realOk,
        realError,
        expectedState,
        realState: real,
        realRepair: snap.repair,
      }
      trace.push(step)

      if (expected.ok !== realOk) {
        const cls =
          mode === "contract" && !expected.ok && realOk
            ? classifyDivergence(cmd, expected.reason, "allow", real[cmd.lane], {
                pre: preLane,
                realRepair: snap.repair[cmd.lane],
              })
            : null
        if (cls) {
          ledger(cls, cmd)
          model.adoptReal(cmd.lane, real[cmd.lane])
          continue
        }
        throw new Divergence(
          `step ${i} ${cmd.t}: model ${expected.ok ? "allows" : `rejects (${expected.reason})`} but implementation ${realOk ? "accepted" : `rejected: ${realError}`}`,
          trace,
        )
      }

      const diffLanes = LANES.filter(
        (id) => !tainted.has(id) && JSON.stringify(expectedState[id]) !== JSON.stringify(real[id]),
      )
      if (diffLanes.length > 0) {
        const cls =
          mode === "contract" && diffLanes.length === 1 && diffLanes[0] === cmd.lane
            ? classifyDivergence(cmd, expected.reason || "", "state", real[cmd.lane], {
                pre: preLane,
                realRepair: snap.repair[cmd.lane],
              })
            : null
        if (cls) {
          ledger(cls, cmd)
          model.adoptReal(cmd.lane, real[cmd.lane])
          continue
        }
        throw new Divergence(
          `step ${i} ${cmd.t}: state diverged from the contract model (lanes: ${diffLanes.join(", ")})`,
          trace,
        )
      }

      // spec 006 FR-18 (spec 014 designation): a same-reason repair re-entry
      // exhausts the one-attempt budget, so the contract expects a recorded
      // human escalation on the real lane. spec 006 FR-7: the assigned
      // repair owner is the most recent canonical actor before the repair.
      if (mode === "contract" && !tainted.has(cmd.lane)) {
        const m = model.lane(cmd.lane)
        if (m.escalationExpected && !snap.repair[cmd.lane].escalation) {
          record(candidateTally, "repair-escalation-missing")
          tainted.add(cmd.lane)
          model.adoptReal(cmd.lane, real[cmd.lane])
          continue
        }
        if (
          m.status === "repair-needed" &&
          !m.escalationExpected &&
          snap.repair[cmd.lane].escalation
        ) {
          throw new Divergence(
            `step ${i} ${cmd.t}: unexpected escalation — the implementation reports "${snap.repair[cmd.lane].escalation}" on a repair entry the contract does not consider budget-exhausted`,
            trace,
          )
        }
        if (
          m.status === "repair-needed" &&
          m.repairOwner &&
          snap.repair[cmd.lane].owner !== m.repairOwner
        ) {
          throw new Divergence(
            `step ${i} ${cmd.t}: repair owner diverged — contract expects "${m.repairOwner}" (FR-7 most recent canonical actor), implementation assigned "${snap.repair[cmd.lane].owner}"`,
            trace,
          )
        }
      }

      // Invariants judge the contract. Implementation mode intentionally
      // mirrors real behavior, including designated violations, so it checks
      // state agreement only.
      if (mode === "contract") {
        const violations = model.invariantViolations(tainted)
        if (violations.length > 0) {
          throw new Divergence(`step ${i} ${cmd.t}: invariant violated: ${violations.join("; ")}`, trace)
        }
      }
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
  return { trace, designatedTally, candidateTally }
}

async function writeFailureTrace(mode, error, details) {
  await fs.mkdir(TRACE_DIR, { recursive: true })
  const file = path.join(TRACE_DIR, `lane-lock-${mode}-${process.pid}-${Date.now()}.json`)
  await fs.writeFile(
    file,
    JSON.stringify(
      {
        mode,
        seed: details.seed,
        counterexamplePath: details.counterexamplePath,
        numRuns: NUM_RUNS,
        message: error.message,
        trace: error.trace || null,
      },
      null,
      2,
    ),
  )
  return file
}

async function runConformance(mode) {
  let lastDivergence = null
  const designated = new Map()
  const candidates = new Map()
  const fold = (into, from) => {
    for (const [label, n] of from) into.set(label, (into.get(label) || 0) + n)
  }
  // FR-6: every run — pass or fail — is reproducible from a recorded seed,
  // so a chosen seed is supplied up front instead of letting fast-check pick
  // an internal one it only reveals on failure.
  const runSeed =
    SEED !== undefined ? SEED : (Date.now() ^ Math.floor(Math.random() * 0x7fffffff)) | 0
  try {
    await fc.assert(
      fc.asyncProperty(fc.array(commandArb(), { minLength: 3, maxLength: 12 }), async (cmds) => {
        try {
          const result = await executeSequence(mode, cmds)
          fold(designated, result.designatedTally)
          fold(candidates, result.candidateTally)
        } catch (error) {
          if (error instanceof Divergence) {
            lastDivergence = error
          }
          throw error
        }
      }),
      { numRuns: NUM_RUNS, seed: runSeed },
    )
    const show = (map) => [...map].map(([label, n]) => `${label}=${n}`).join(", ") || "(none)"
    console.log(
      `[formal:${mode}] seed: ${runSeed} runs: ${NUM_RUNS} (reproduce with BTRAIN_FORMAL_SEED=${runSeed} BTRAIN_FORMAL_RUNS=${NUM_RUNS})`,
    )
    console.log(`[formal:${mode}] designated drift ledgered: ${show(designated)}`)
    console.log(`[formal:${mode}] candidate findings tallied: ${show(candidates)}`)
    return { designated, candidates, seed: runSeed }
  } catch (error) {
    const details = {
      seed: String(runSeed),
      counterexamplePath: /Counterexample:[\s\S]*?(\[[\s\S]*?\])/.exec(error.message)?.[1] ?? "",
    }
    const divergence = lastDivergence || error
    const traceFile = await writeFailureTrace(mode, divergence, details)
    assert.fail(
      `${mode} conformance failed (validation_mismatch — divergence outside the documented ledger).\n` +
        `${divergence.message}\n` +
        `Reproduce with BTRAIN_FORMAL_SEED=${runSeed} BTRAIN_FORMAL_RUNS=${NUM_RUNS}.\n` +
        `Trace written to ${traceFile}\n\n${error.message}`,
    )
  }
}

// Real gate: a divergence outside the documented ledger fails as a fresh
// validation_mismatch. Designated drift is ledgered; candidate findings are
// tallied here and surfaced as expected failures by the todo test below —
// neither can hide a new divergence.
test(
  "lane/lock contract conformance (contract mode, ledger gated)",
  { skip: ENABLED ? false : "set BTRAIN_FORMAL=1 to run the formal harness" },
  async () => {
    await runConformance("contract")
  },
)

// Candidate findings are violations of the approved model that are not yet
// designated drift — validation_mismatch verdicts under spec 014, so this
// test FAILS (and the formal gate exits non-zero) while the implementation
// exhibits any of them. It goes green as candidates are fixed or designated.
// The default `npm test` is unaffected (the formal suite is opt-in).
test(
  "candidate findings absent (contract mode — failing means validation_mismatch)",
  { skip: ENABLED ? false : "set BTRAIN_FORMAL=1 to run the formal harness" },
  async () => {
    const { candidates } = await runConformance("contract")
    const summary = [...candidates].map(([label, n]) => `${label}=${n}`).join(", ")
    assert.equal(
      candidates.size,
      0,
      `validation_mismatch: candidate contract violations observed (${summary}). ` +
        "Fix the implementation or designate the behavior in specs 002/005/006; see test/formal/README.md ledger.",
    )
  },
)

// Deterministic contract check: the full close-without-merge chain now
// conforms end to end — no divergences, no tallies. A reappearance of the
// repaired drift fails this and the property as an unknown divergence.
test(
  "close-without-merge chain conforms end to end (contract mode)",
  { skip: ENABLED ? false : "set BTRAIN_FORMAL=1 to run the formal harness" },
  async () => {
    const { designatedTally, candidateTally } = await executeSequence("contract", [
      { t: "claim", lane: "x", owner: "alpha", reviewer: "beta", files: ["src/a/"] },
      { t: "update", lane: "x", actorSel: "owner", status: "needs-review" },
      { t: "resolve", lane: "x", actorSel: "reviewer", final: false },
      { t: "update", lane: "x", actorSel: "owner", status: "pr-review" },
      { t: "prOutcome", lane: "x", outcome: "closed" },
    ])
    assert.equal(designatedTally.size, 0, "no designated drift remains on the closed chain")
    assert.equal(candidateTally.size, 0, "no candidate finding fires on the legal closed chain")
  },
)

// Must pass: mirrors the designated drift and hunts undesignated divergences.
test(
  "lane/lock conformance with designated drift mirrored (implementation mode)",
  { skip: ENABLED ? false : "set BTRAIN_FORMAL=1 to run the formal harness" },
  async () => {
    await runConformance("implementation")
  },
)

// Regression witness for the repaired close-without-merge drift: the
// contract holds — close is terminal resolved plus lock release. The todo
// marker came off with the repair.
test(
  "repaired drift: close-without-merge resolves and releases",
  { skip: ENABLED ? false : "set BTRAIN_FORMAL=1 to run the formal harness" },
  async () => {
    const { root, repo } = await makeRepo()
    try {
      const config = await readProjectConfig(repo)
      await asAgent("alpha", () =>
        claimHandoff(repo, { lane: "x", task: "drift witness", owner: "alpha", reviewer: "beta", files: "src/a/" }),
      )
      await asAgent("alpha", () =>
        patchHandoff(repo, {
          lane: "x",
          actor: "alpha",
          status: "needs-review",
          "no-dispatch": true,
          ...NEEDS_REVIEW_CONTEXT,
        }),
      )
      await asAgent("beta", () =>
        resolveHandoff(repo, { lane: "x", actor: "beta", summary: "peer approval" }),
      )
      await asAgent("alpha", () =>
        patchHandoff(repo, { lane: "x", actor: "alpha", status: "pr-review", pr: PR_NUMBER }),
      )
      await asAgent("alpha", () =>
        applyPrStatusToHandoff(
          repo,
          { lane: "x", pr: PR_NUMBER, actor: "alpha" },
          { overall: "closed", pr: {}, bots: [] },
        ),
      )
      const { lanes } = await realSnapshot(repo, config)
      assert.equal(lanes.x.status, "resolved", "contract: close without merge is terminal resolved")
      assert.deepEqual(lanes.x.registry, [], "contract: terminal resolved releases the lane's locks")
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  },
)

// Row 21 production witness (contract row 21, LaneLock FallbackResolve).
//
// The owner's `handoff update --status ready-for-pr` at needs-review is
// accepted either way during the spec 015 FR-5 advisory window, so what this
// witness shows is *which row matched*: without evidence the write lands on
// an advisory legacy row and is recorded as one, and with a current evidenced
// fallback on the lane log it matches designated row 21 and carries no
// advisory. That is the production proof that core.mjs folds the lane log and
// passes `localReviewFallbackCurrent` into the gate.
//
// The evidence comes from the captured provider fixture through the same
// helpers the request loop uses, so nothing here authorizes itself.
test(
  "row 21: an evidenced fallback matches the designated row, not an advisory one",
  { skip: ENABLED ? false : "set BTRAIN_FORMAL=1 to run the formal harness" },
  async () => {
    const { root, repo } = await makeRepo()
    try {
      // The fallback needs a chain, not one reviewer: spec 002 refuses it when
      // the roster offers the lane no backup, so the witness names one and the
      // activation below carries proof from both.
      const configPath = path.join(repo, ".btrain", "project.toml")
      await fs.appendFile(configPath, '\n[review]\nreviewer_order = ["beta", "gamma"]\n')
      const config = await readProjectConfig(repo)
      const handOff = async (lane) => {
        await asAgent("alpha", () =>
          claimHandoff(repo, { lane, task: `row 21 witness ${lane}`, owner: "alpha", reviewer: "beta", files: `src/${lane === "x" ? "a" : "b"}/` }),
        )
        await asAgent("alpha", () =>
          patchHandoff(repo, { lane, actor: "alpha", status: "needs-review", "no-dispatch": true, ...NEEDS_REVIEW_CONTEXT }),
        )
      }
      const approveAsOwner = (lane) => asAgent("alpha", () =>
        patchHandoff(repo, { lane, actor: "alpha", status: "ready-for-pr", "no-dispatch": true }),
      )
      const lastAdvisory = async (lane) => {
        const events = await readLaneEvents(repo, lane)
        const update = [...events].reverse().find((event) => event.type === "update")
        return update?.details?.["transition-advisory"] || ""
      }

      // No evidence: nothing carries the write since spec 023 WS3 retired the
      // L4 slice that used to.
      await handOff("x")
      await assert.rejects(approveAsOwner("x"), { rowId: "L4" })
      assert.equal((await readAllLaneStates(repo, config)).find((lane) => lane._laneId === "x").status, "needs-review")

      // A current evidenced fallback: designated row 21 carries it instead.
      await handOff("y")
      const envelope = await fs.readFile(path.join(SIGNAL_FIXTURES, "codex-usage-limit.txt"), "utf8")
      const quotaFor = (agent) => {
        const quota = buildReviewerUnavailableEvidence({
          agent,
          executable: "codex",
          exitCode: 1,
          providerEvents: envelope,
          source: EVIDENCE_SOURCE_RUNNER_EXIT,
        })
        assert.equal(quota.ok, true, JSON.stringify(quota))
        return quota.evidence
      }
      const laneY = (await readAllLaneStates(repo, config)).find((lane) => lane._laneId === "y")
      const activation = await activateLocalReviewFallback(repo, config, {
        lane: laneY, laneId: "y", actor: "alpha", evidence: [quotaFor("beta"), quotaFor("gamma")],
      })
      assert.equal(activation.ok, true, JSON.stringify(activation))

      await approveAsOwner("y")
      assert.equal(await lastAdvisory("y"), "", "row 21 is designated, so the write carries no advisory")
      const { lanes } = await realSnapshot(repo, config)
      assert.equal(lanes.y.status, "ready-for-pr")
      assert.deepEqual(lanes.y.registry, ["src/b/"], "row 21 retains the lane's locks")
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  },
)

// A PR-flow snapshot with no designated transition behind it: the state an
// older btrain could leave in a handoff file.
async function seedLaneStatus(repo, lane, status) {
  const file = path.join(repo, ".claude", "collab", `HANDOFF_${lane.toUpperCase()}.md`)
  const content = await fs.readFile(file, "utf8")
  const start = content.indexOf("## Current")
  assert.ok(start >= 0, "the handoff file has a Current section")
  await fs.writeFile(file, content.slice(0, start)
    + content.slice(start).replace(/^Status: .*$/m, `Status: ${status}`))
}

// Compatibility witness: terminal PR outcomes accept an explicit --pr even
// when a legacy status update reached a PR-flow state without persisting the
// PR number on the lane. resolveHandoff must receive that supplied linkage.
test(
  "explicit PR permits a terminal outcome for legacy unlinked PR-flow state",
  { skip: ENABLED ? false : "set BTRAIN_FORMAL=1 to run the formal harness" },
  async () => {
    const { root, repo } = await makeRepo()
    try {
      const config = await readProjectConfig(repo)
      await asAgent("alpha", () =>
        claimHandoff(repo, { lane: "x", task: "legacy PR witness", owner: "alpha", reviewer: "beta", files: "src/a/" }),
      )
      await assert.rejects(asAgent("alpha", () =>
        patchHandoff(repo, { lane: "x", actor: "alpha", status: "ready-to-merge", "no-dispatch": true }),
      ), { rowId: "L4" })
      await asAgent("alpha", () =>
        patchHandoff(repo, { lane: "x", actor: "alpha", status: "needs-review", "no-dispatch": true, ...NEEDS_REVIEW_CONTEXT }),
      )
      await assert.rejects(asAgent("alpha", () =>
        applyPrStatusToHandoff(repo, { lane: "x", pr: PR_NUMBER, actor: "alpha" }, { overall: "waiting", bots: [] }),
      ), { rowId: "L5" })
      await asAgent("beta", () =>
        resolveHandoff(repo, { lane: "x", actor: "beta", summary: "peer approval" }),
      )
      // Reproduce an old unlinked PR snapshot after local approval. No write
      // produces it now that spec 023 WS3 retired the L4 target slice, so the
      // witness seeds the handoff file the old one would have left.
      await seedLaneStatus(repo, "x", "ready-to-merge")

      await asAgent("alpha", () =>
        applyPrStatusToHandoff(
          repo,
          { lane: "x", pr: PR_NUMBER, actor: "alpha" },
          { overall: "merged", pr: { mergedAt: "2026-01-01T00:00:00Z" }, bots: [] },
        ),
      )

      const { lanes } = await realSnapshot(repo, config)
      assert.equal(lanes.x.status, "resolved")
      assert.deepEqual(lanes.x.registry, [])
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  },
)

// Positive FR-4 witness (spec 005): reviewer findings persist canonically —
// the summary lands in the handoff record and the reason code in lane state.
test(
  "canonical findings: request-changes persists the summary and reason code",
  { skip: ENABLED ? false : "set BTRAIN_FORMAL=1 to run the formal harness" },
  async () => {
    const { root, repo } = await makeRepo()
    try {
      const config = await readProjectConfig(repo)
      await asAgent("alpha", () =>
        claimHandoff(repo, { lane: "x", task: "findings witness", owner: "alpha", reviewer: "beta", files: "src/a/" }),
      )
      await asAgent("alpha", () =>
        patchHandoff(repo, {
          lane: "x",
          actor: "alpha",
          status: "needs-review",
          "no-dispatch": true,
          ...NEEDS_REVIEW_CONTEXT,
        }),
      )
      const summary = "canonical findings witness body 7f3a"
      await asAgent("beta", () =>
        requestChangesHandoff(repo, {
          lane: "x",
          actor: "beta",
          summary,
          "reason-code": "spec-mismatch",
        }),
      )
      const { lanes } = await realSnapshot(repo, config)
      assert.equal(lanes.x.status, "changes-requested")
      assert.equal(lanes.x.reasonCode, "spec-mismatch", "FR-15/spec 005: reason code persists in lane state")
      const record = await fs.readFile(path.join(repo, ".claude/collab/HANDOFF_X.md"), "utf8")
      assert.ok(record.includes(summary), "FR-4: the reviewer's findings persist in the canonical record")
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  },
)

// spec 006 FR-2 resync authority with the spec 014 rescope/resync split
// (spec 015 row 17, Q2 Option B): the real `btrain doctor --repair` restores
// coverage only in the three permitted statuses and enters repair-needed
// (row 13 via watchdog-repair) elsewhere; the owner then resyncs by hand.
// Deterministic witness in both modes: the generator never drops a registry
// entry because status updates on an uncovered lane are undesignated.
for (const mode of ["contract", "implementation"]) {
  test(`doctor resync restores coverage in permitted statuses and repairs review lanes (${mode} mode)`, { skip: !ENABLED }, async () => {
    const { designatedTally, candidateTally, trace } = await executeSequence(mode, [
      { t: "claim", lane: "x", owner: "alpha", reviewer: "beta", files: ["src/a/"] },
      { t: "claim", lane: "y", owner: "beta", reviewer: "gamma", files: ["docs/"] },
      { t: "update", lane: "y", actorSel: "owner", status: "needs-review" },
      { t: "dropRegistry", lane: "x" },
      { t: "dropRegistry", lane: "y" },
      { t: "doctorRepair", lane: "x" },
      // The owner restores coverage on the repaired review lane (row 17).
      { t: "rescope", lane: "y", actorSel: "owner", files: ["docs/"] },
    ])
    assert.equal(designatedTally.size, 0, "no designated drift on the resync chain")
    assert.equal(candidateTally.size, 0, `no candidate finding on the resync chain: ${[...candidateTally.keys()].join(", ")}`)
    const last = trace.at(-1)
    assert.equal(last.realState.x.status, "in-progress")
    assert.deepEqual(last.realState.x.registry, ["src/a/"])
    assert.equal(last.realState.y.status, "repair-needed")
    assert.deepEqual(last.realState.y.registry, ["docs/"])
    assert.equal(last.realRepair.y.owner, "beta")
  })
}

// Row 17's guard requires no cross-lane conflict. When another lane has
// claimed a path that overlaps the recorded set since the registry entry was
// lost, the real doctor's resync fails (acquireLocks throws the conflict, and
// applyWatchdogRepairs catches it). Its integrity check then finds an active
// lane with no locks and writes watchdog-repair (row 13, reason
// lock-mismatch). From in-progress or changes-requested that is an FR-18
// entry. On a lane already repair-needed it is a re-write, which keeps the
// repair owner and any disposition and changes the reason code (spec 006
// FR-29 lists no repair-needed entry source); the runtime also keeps the
// escalation, while the contract escalates (see the witness after the
// table). Until
// 2026-10-06 the model skipped the conflicting lane, so the real lane went to
// repair-needed while the model's lane kept its status. Each case ends with a
// dispose, whose verdict shows the escalation model and runtime agree on.
const pathTakenByY = [
  { t: "dropRegistry", lane: "x" },
  // Lane y claims x's path while x is uncovered.
  { t: "claim", lane: "y", owner: "gamma", reviewer: "alpha", files: ["src/a/"] },
]
const doctorOnTakenPath = [...pathTakenByY, { t: "doctorRepair", lane: "x" }]
// The reviewer's request-changes makes beta the most recent canonical actor.
const changesRequested = [
  { t: "update", lane: "x", actorSel: "owner", status: "needs-review" },
  { t: "requestChanges", lane: "x", actorSel: "reviewer" },
]
function ownerRepair(reason) {
  return { t: "update", lane: "x", actorSel: "owner", status: "repair-needed", reason }
}
const yHoldsPath = { status: "in-progress", reasonCode: "", registry: ["src/a/"] }
const noRepair = { owner: "", escalation: "" }
function repairOf({ owner, escalation }) {
  return { owner, escalation }
}
for (const { name, modes = ["contract", "implementation"], steps, x, y = yHoldsPath, xRepair, yRepair = noRepair, disposeReason } of [
  {
    name: "an in-progress lane enters repair-needed",
    steps: doctorOnTakenPath,
    x: { status: "repair-needed", reasonCode: "lock-mismatch", registry: [] },
    xRepair: { owner: "alpha", escalation: "" },
    disposeReason: "dispose-requires-escalation",
  },
  {
    name: "a changes-requested lane enters repair-needed",
    steps: [...changesRequested, ...doctorOnTakenPath],
    x: { status: "repair-needed", reasonCode: "lock-mismatch", registry: [] },
    xRepair: { owner: "beta", escalation: "" },
    disposeReason: "dispose-requires-escalation",
  },
  {
    name: "the entry counts toward FR-18 like any other",
    steps: [
      ownerRepair("lock-mismatch"),
      { t: "update", lane: "x", actorSel: "owner", status: "in-progress" },
      ...doctorOnTakenPath,
    ],
    x: { status: "repair-needed", reasonCode: "lock-mismatch", registry: [] },
    xRepair: { owner: "alpha", escalation: "human" },
    disposeReason: "",
  },
  {
    // The re-write keeps beta as the repair owner although alpha declared the
    // repair, and keeps the disposition, so the closing dispose is refused.
    name: "a repair-needed lane keeps its repair record",
    steps: [
      ...changesRequested,
      ownerRepair("invalid-handoff"),
      { t: "update", lane: "x", actorSel: "reviewer", status: "in-progress" },
      ownerRepair("invalid-handoff"),
      { t: "dispose", lane: "x" },
      ...doctorOnTakenPath,
    ],
    x: { status: "repair-needed", reasonCode: "lock-mismatch", registry: [] },
    xRepair: { owner: "beta", escalation: "human" },
    disposeReason: "dispose-already-recorded",
  },
  {
    // A same-reason re-write is still no entry, so the runtime does not
    // escalate. Contract mode expects the escalation (the witness after this
    // table), so this case runs in implementation mode only.
    name: "a re-write with the entry's own reason does not escalate",
    modes: ["implementation"],
    steps: [ownerRepair("lock-mismatch"), ...doctorOnTakenPath],
    x: { status: "repair-needed", reasonCode: "lock-mismatch", registry: [] },
    xRepair: { owner: "alpha", escalation: "" },
    disposeReason: "dispose-requires-escalation",
  },
  {
    // Once y's owner abandons y (row 6), the next doctor run resyncs the
    // repair-needed lane (row 17) and leaves its repair in place.
    name: "a later doctor run restores coverage after the conflict clears",
    steps: [
      ...doctorOnTakenPath,
      { t: "resolve", lane: "y", actorSel: "owner", final: false },
      { t: "doctorRepair", lane: "x" },
    ],
    x: { status: "repair-needed", reasonCode: "lock-mismatch", registry: ["src/a/"] },
    y: { status: "resolved", reasonCode: "", registry: [] },
    xRepair: { owner: "alpha", escalation: "" },
    disposeReason: "dispose-requires-escalation",
  },
  {
    // changes-requested is a permitted resync status (row 17, Q2 Option B):
    // with no other lane on the path, the doctor restores coverage.
    name: "a changes-requested lane is resynced",
    steps: [...changesRequested, { t: "dropRegistry", lane: "x" }, { t: "doctorRepair", lane: "x" }],
    x: { status: "changes-requested", reasonCode: "spec-mismatch", registry: ["src/a/"] },
    y: { status: "idle", reasonCode: "", registry: [] },
    xRepair: noRepair,
    disposeReason: "dispose-requires-repair-needed",
  },
  {
    // A covered lane needs nothing from the doctor, even in review.
    name: "a covered review lane is left alone",
    steps: [{ t: "update", lane: "x", actorSel: "owner", status: "needs-review" }, { t: "doctorRepair", lane: "x" }],
    x: { status: "needs-review", reasonCode: "", registry: ["src/a/"] },
    y: { status: "idle", reasonCode: "", registry: [] },
    xRepair: noRepair,
    disposeReason: "dispose-requires-repair-needed",
  },
  {
    // A successful resync clears the coverage loss, so the lane can enter
    // review and a later doctor run leaves it alone.
    name: "a resynced lane that enters review is left alone",
    steps: [
      { t: "dropRegistry", lane: "x" },
      { t: "doctorRepair", lane: "x" },
      { t: "update", lane: "x", actorSel: "owner", status: "needs-review" },
      { t: "doctorRepair", lane: "x" },
    ],
    x: { status: "needs-review", reasonCode: "", registry: ["src/a/"] },
    y: { status: "idle", reasonCode: "", registry: [] },
    xRepair: noRepair,
    disposeReason: "dispose-requires-repair-needed",
  },
  {
    // The owner abandons the uncovered lane (row 6). A resolved lane is not
    // active, so the doctor neither resyncs nor repairs it.
    name: "a resolved uncovered lane is left alone",
    steps: [{ t: "dropRegistry", lane: "x" }, { t: "resolve", lane: "x", actorSel: "owner", final: false }, { t: "doctorRepair", lane: "x" }],
    x: { status: "resolved", reasonCode: "", registry: [] },
    y: { status: "idle", reasonCode: "", registry: [] },
    xRepair: noRepair,
    disposeReason: "dispose-requires-repair-needed",
  },
  {
    // Lanes resync in order against the live registry: x restores its path
    // first, so y's resync conflicts with it and y enters repair-needed.
    name: "the first resync in a doctor run takes the path",
    steps: [...pathTakenByY, { t: "dropRegistry", lane: "y" }, { t: "doctorRepair", lane: "x" }],
    x: { status: "in-progress", reasonCode: "", registry: ["src/a/"] },
    y: { status: "repair-needed", reasonCode: "lock-mismatch", registry: [] },
    xRepair: noRepair,
    // Lane y's FR-7 owner is its claimer, the most recent canonical actor.
    yRepair: { owner: "gamma", escalation: "" },
    disposeReason: "dispose-requires-repair-needed",
  },
]) {
  for (const mode of modes) {
    test(`doctor resync conflict: ${name} (${mode} mode)`, { skip: !ENABLED }, async () => {
      const { designatedTally, candidateTally, trace } = await executeSequence(mode, [
        { t: "claim", lane: "x", owner: "alpha", reviewer: "beta", files: ["src/a/"] },
        ...steps,
        { t: "dispose", lane: "x" },
      ])
      assert.equal(designatedTally.size, 0, "no designated drift on the doctor conflict chain")
      assert.equal(candidateTally.size, 0, `no candidate finding on the doctor conflict chain: ${[...candidateTally.keys()].join(", ")}`)
      const dispose = trace.at(-1)
      const real = dispose.realState
      assert.deepEqual({ status: real.x.status, reasonCode: real.x.reasonCode, registry: real.x.registry }, x)
      assert.deepEqual({ status: real.y.status, reasonCode: real.y.reasonCode, registry: real.y.registry }, y)
      assert.deepEqual(repairOf(dispose.realRepair.x), xRepair, "x: repair owner (FR-7) and FR-18 escalation")
      assert.deepEqual(repairOf(dispose.realRepair.y), yRepair, "y: repair owner (FR-7) and FR-18 escalation")
      assert.equal(dispose.modelReason, disposeReason, "model dispose verdict")
      assert.equal(dispose.realOk, !disposeReason, `runtime dispose: ${dispose.realError || "accepted"}`)
    })
  }
}

// spec 006 FR-18 (designated 2026-10-07): a failed resync of a lane already
// repair-needed is guardian intervention that still cannot restore a healthy
// state, so the contract escalates to a human; spec 015 row 13 has the
// watchdog re-write compute the escalation. The runtime keeps the recorded
// escalation instead (core.mjs repairMetadata), so contract mode tallies the
// candidate repair-escalation-missing. When the runtime escalates, the tally
// empties and this witness must change.
test("doctor resync conflict: a failed resync of a repair-needed lane tallies repair-escalation-missing (contract mode)", { skip: !ENABLED }, async () => {
  const { designatedTally, candidateTally, trace } = await executeSequence("contract", [
    { t: "claim", lane: "x", owner: "alpha", reviewer: "beta", files: ["src/a/"] },
    ownerRepair("lock-mismatch"),
    ...doctorOnTakenPath,
  ])
  assert.equal(designatedTally.size, 0, "no designated drift")
  assert.deepEqual([...candidateTally], [["repair-escalation-missing", 1]])
  const doctor = trace.at(-1)
  assert.equal(doctor.realState.x.status, "repair-needed")
  assert.equal(doctor.realState.x.reasonCode, "lock-mismatch")
  assert.deepEqual(repairOf(doctor.realRepair.x), { owner: "alpha", escalation: "" }, "the runtime keeps the unescalated repair")
})

// The real doctor reads coverage from the registry: step 2b resyncs a lane
// whose registry entries differ from its handoff record, and the integrity
// check repairs an active lane that holds no registry entries
// (analyzeLaneIntegrity's lockCount check). A lane whose coverage came back
// outside a resync is left alone in any status. Until 2026-10-07 the model
// read coverage loss from its own flag, which a re-acquire or a contract-mode
// rescope to a new set left set, so a later doctor run sent the covered
// review or PR-flow lane to repair-needed. The re-acquire
// cases run in implementation mode only: contract mode diverges earlier, at
// the request-changes or peer resolve of the uncovered lane, which the
// runtime re-acquires (L9) and the contract rows name no coverage guard for.
const xInReview = { t: "update", lane: "x", actorSel: "owner", status: "needs-review" }
for (const { name, modes = ["contract", "implementation"], steps, x } of [
  {
    // L9 is retired (spec 023 WS3, ledger entry 14): the peer resolve of the
    // uncovered lane is refused in both modes (witness below), so coverage
    // comes back only through the owner's resync, and then the approval goes through.
    name: "a ready-for-pr lane approved after the owner's resync",
    steps: [
      xInReview,
      { t: "dropRegistry", lane: "x" },
      { t: "rescope", lane: "x", actorSel: "owner", files: ["src/a/"] },
      { t: "resolve", lane: "x", actorSel: "reviewer", final: false },
    ],
    x: { status: "ready-for-pr", reasonCode: "", registry: ["src/a/"] },
  },
  {
    name: "a review lane re-acquired by request-changes",
    modes: ["implementation"],
    steps: [xInReview, { t: "dropRegistry", lane: "x" }, { t: "requestChanges", lane: "x", actorSel: "reviewer" }, xInReview],
    x: { status: "needs-review", reasonCode: "", registry: ["src/a/"] },
  },
  {
    name: "a review lane rescoped to a new set",
    steps: [{ t: "dropRegistry", lane: "x" }, { t: "rescope", lane: "x", actorSel: "owner", files: ["src/b/"] }, xInReview],
    x: { status: "needs-review", reasonCode: "", registry: ["src/b/"] },
  },
  {
    name: "a ready-for-pr lane rescoped to a new set",
    steps: [
      { t: "dropRegistry", lane: "x" },
      { t: "rescope", lane: "x", actorSel: "owner", files: ["src/b/"] },
      xInReview,
      { t: "resolve", lane: "x", actorSel: "reviewer", final: false },
    ],
    x: { status: "ready-for-pr", reasonCode: "", registry: ["src/b/"] },
  },
]) {
  for (const mode of modes) {
    test(`doctor coverage from the registry: ${name} is left alone (${mode} mode)`, { skip: !ENABLED }, async () => {
      const { designatedTally, candidateTally, trace } = await executeSequence(mode, [
        { t: "claim", lane: "x", owner: "alpha", reviewer: "beta", files: ["src/a/"] },
        ...steps,
        { t: "doctorRepair", lane: "x" },
      ])
      assert.equal(designatedTally.size, 0, "no designated drift")
      assert.equal(candidateTally.size, 0, `no candidate finding: ${[...candidateTally.keys()].join(", ")}`)
      const real = trace.at(-1).realState.x
      assert.deepEqual({ status: real.status, reasonCode: real.reasonCode, registry: real.registry }, x)
    })
  }
}

// Seed -692386630. Entry 17 includes the idle source of L12.
for (const mode of ["contract", "implementation"]) {
  for (const op of [{ t: "metadata" }, { t: "update", status: "idle" }]) {
    test(`idle metadata requires a claim (${op.t}, ${mode} mode)`, { skip: !ENABLED }, async () => {
      const { trace, candidateTally } = await executeSequence(mode, [
        { ...op, lane: "x", actorSel: "third" },
      ])
      const [step] = trace
      assert.equal(step.realOk, false)
      assert.equal(step.modelOk, false)
      assert.deepEqual([...candidateTally], [])
      assert.equal(step.realState.x.status, "idle")
    })
  }
}

// Ledger entry 16. PR ownership and local approval are checked before row
// selection, so also exercise both L4 link guards directly.
test("lane authority checks the actor on initial PR linkage and feedback return", { skip: !ENABLED }, () => {
  for (const status of ["ready-for-pr", "changes-requested"]) {
    const link = (actor) => applyTransition({ status, owner: "alpha" }, "handoff update --status", {
      actor, to: "pr-review", prFlowEnabled: true, prLinked: true, prFlowChangesRequested: status === "changes-requested",
    })
    assert.throws(() => link("gamma"), { rowId: "L4" })
    assert.doesNotThrow(() => link("alpha"))
  }
})

for (const mode of ["contract", "implementation"]) {
  test(`lane authority rejects unauthorized writes without changing the lane (${mode} mode)`, { skip: !ENABLED }, async () => {
    const update = (status, actorSel = "third") => ({ t: "update", lane: "x", status, actorSel })
    const cases = [
      [{ t: "claim", lane: "x", owner: "alpha", reviewer: "beta", files: ["src/a/"] }],
      [{ t: "reassign", lane: "x", actorSel: "reviewer", owner: "gamma" }, /L10/],
      [update("needs-review"), /L3/],
      [update("repair-needed", "owner")],
      [update("in-progress"), /L4/],
      [update("in-progress", "owner")],
      [xInReview],
      [{ t: "requestChanges", lane: "x", actorSel: "reviewer" }],
      [update("needs-review"), /L3/],
      [update("in-progress"), /L4/],
      [xInReview],
      [{ t: "resolve", lane: "x", actorSel: "reviewer", final: false }],
      [update("pr-review"), /requires the lane owner/],
      [update("pr-review", "owner")],
      [{ t: "prOutcome", lane: "x", actorSel: "owner", outcome: "feedback" }],
      [update("pr-review"), /Local peer review must finish/],
      [{ ...xInReview, repeatRoles: { reviewer: "gamma" } }, /L10/],
      [{ ...xInReview, actorSel: "reviewer", repeatRoles: { reviewer: "beta" } }, /L10/],
      [{ ...xInReview, repeatRoles: { owner: "alpha", reviewer: "beta" } }],
    ]
    const { designatedTally, candidateTally, trace } = await executeSequence(mode, cases.map(([cmd]) => cmd))
    assert.equal(designatedTally.size, 0)
    assert.equal(candidateTally.size, 0)
    assert.equal(trace.length, cases.length)
    for (const [index, step] of trace.entries()) {
      const [, rejection] = cases[index]
      assert.equal(step.modelOk, !rejection, `step ${index}: ${step.modelReason}`)
      assert.equal(step.realOk, step.modelOk, `step ${index}: ${step.realError}`)
      if (rejection) {
        assert.match(step.realError, rejection)
        assert.deepEqual(step.realState.x, trace[index - 1].realState.x)
      }
    }
  })
}

// Regression witness for ledger entry 14 (spec 023 WS3, L9 retired): the
// reviewer's approval of a review lane whose registry entries are gone is
// refused in both modes, re-acquires nothing, and leaves the lane in review.
for (const mode of ["contract", "implementation"]) {
  test(`uncovered review lane: the reviewer's approval is refused until the owner's resync (${mode} mode)`, { skip: !ENABLED }, async () => {
    const { designatedTally, candidateTally, trace } = await executeSequence(mode, [
      { t: "claim", lane: "x", owner: "alpha", reviewer: "beta", files: ["src/a/"] },
      xInReview,
      { t: "dropRegistry", lane: "x" },
      { t: "resolve", lane: "x", actorSel: "reviewer", final: false },
    ])
    assert.equal(designatedTally.size, 0, "no designated drift")
    assert.equal(candidateTally.size, 0, `no candidate finding: ${[...candidateTally.keys()].join(", ")}`)
    const refused = trace.at(-1)
    assert.equal(refused.realOk, false)
    assert.equal(refused.modelOk, false)
    assert.equal(refused.modelReason, "approve-uncovered-lane")
    assert.match(refused.realError, /L9, enforced/)
    assert.equal(refused.realState.x.status, "needs-review")
    assert.deepEqual(refused.realState.x.registry, [])
  })
}

// Regression witnesses for ledger entry 13 (spec 015 FR-5 enforcement,
// 2026-10-13): a lane nobody has claimed refuses resolve (L2), --files (the
// idle source of L6), and --owner/--reviewer (L10, now enforced in full). Seed
// 1167269621 tallied all three; the transition gate now rejects them before
// any write, so model and implementation agree in both modes, the lane stays
// idle with no records, and it is still claimable afterwards.
for (const mode of ["contract", "implementation"]) {
  test(`idle lane: rejected resolve, rescope, and reassign preserve lane/event state and registry contents (${mode} mode)`, { skip: !ENABLED }, async () => {
    const { designatedTally, candidateTally, trace } = await executeSequence(mode, [
      { t: "resolve", lane: "x", actorSel: "owner", final: false },
      { t: "resolve", lane: "x", actorSel: "third", final: true },
      { t: "rescope", lane: "x", actorSel: "owner", files: ["src/a/"] },
      { t: "rescope", lane: "x", actorSel: "reviewer", files: ["src/", "docs/"] },
      { t: "reassign", lane: "x", actorSel: "owner", owner: "beta" },
      { t: "reassign", lane: "x", actorSel: "third", owner: "alpha", reviewer: "beta" },
      { t: "reassign", lane: "x", actorSel: "reviewer", reviewer: "gamma" },
      { t: "claim", lane: "x", owner: "alpha", reviewer: "beta", files: ["src/a/"] },
      { t: "rescope", lane: "x", actorSel: "owner", files: ["src/b/"] },
    ])
    assert.equal(designatedTally.size, 0, "no designated drift on the idle chain")
    assert.equal(candidateTally.size, 0, `no candidate finding on the idle chain: ${[...candidateTally.keys()].join(", ")}`)
    for (const step of trace.slice(0, 7)) {
      assert.equal(step.realOk, false, `step ${step.i} ${step.cmd.t} is rejected`)
      assert.equal(step.modelOk, false, `step ${step.i} ${step.cmd.t} is modeled as rejected`)
      assert.match(step.realError, /is idle/, `step ${step.i} names the idle lane`)
      assert.equal(step.realState.x.status, "idle")
      assert.deepEqual(step.realState.x.registry, [])
      assert.deepEqual(step.realState.x.lockedFiles, [])
    }
    assert.deepEqual(
      trace.slice(0, 7).map((step) => step.modelReason),
      ["resolve-from-idle", "resolve-from-idle", "rescope-from-idle", "rescope-from-idle", "reassign-from-idle", "reassign-from-idle", "reassign-from-idle"],
    )
    assert.equal(trace.at(-2).realOk, true, "the lane is still claimable")
    assert.equal(trace.at(-1).realOk, true, "and the owner can rescope it once claimed (row 16)")
    assert.equal(trace.at(-1).realState.x.status, "in-progress")
    assert.deepEqual(trace.at(-1).realState.x.registry, ["src/b/"])
  })
}

// Regression witness for ledger finding 12 (spec 015 row 19): a lane agent's
// metadata-only update applies in any status, `resolved` included. The
// implementation used to refuse it on a resolved lane, which broke this legal
// contract chain and, in implementation mode, seed -1468514561.
for (const mode of ["contract", "implementation"]) {
  test(`row 19: metadata-only updates apply on a resolved lane (${mode} mode)`, { skip: !ENABLED }, async () => {
    const { designatedTally, candidateTally, trace } = await executeSequence(mode, [
      { t: "claim", lane: "x", owner: "alpha", reviewer: "beta", files: ["src/a/"] },
      // Row 6 (AbandonResolve): the owner resolves the unlinked lane.
      { t: "resolve", lane: "x", actorSel: "owner", final: false },
      { t: "metadata", lane: "x", actorSel: "owner" },
      { t: "metadata", lane: "x", actorSel: "reviewer" },
    ])
    assert.equal(designatedTally.size, 0, "no designated drift on the row 19 chain")
    assert.equal(candidateTally.size, 0, `no candidate finding on the row 19 chain: ${[...candidateTally.keys()].join(", ")}`)
    const last = trace.at(-1)
    assert.equal(last.realOk, true, "the reviewer's metadata update on the resolved lane is accepted")
    assert.equal(last.realState.x.status, "resolved")
    assert.deepEqual(last.realState.x.registry, [])
  })
}

// spec 006 FR-7 with row 19: the metadata update is a recorded workflow event,
// so its actor is the most recent canonical actor before the repair.
test("row 19: a metadata update's actor becomes the FR-7 repair owner (contract mode)", { skip: !ENABLED }, async () => {
  const { candidateTally, trace } = await executeSequence("contract", [
    { t: "claim", lane: "x", owner: "alpha", reviewer: "beta", files: ["src/a/"] },
    { t: "metadata", lane: "x", actorSel: "reviewer" },
    { t: "update", lane: "x", actorSel: "owner", status: "repair-needed", reason: "invalid-handoff" },
  ])
  assert.equal(candidateTally.size, 0, `no candidate finding: ${[...candidateTally.keys()].join(", ")}`)
  assert.equal(trace.at(-1).realRepair.x.owner, "beta")
})

for (const mode of ["contract", "implementation"]) {
  test(`repair closure requires a human decision (${mode})`, { skip: !ENABLED }, async () => {
    const { trace } = await executeSequence(mode, [
      { t: "claim", lane: "x", owner: "alpha", reviewer: "beta", files: ["src/a/"] },
      { t: "update", lane: "x", actorSel: "owner", status: "repair-needed", reason: "invalid-handoff" },
      { t: "resolve", lane: "x", actorSel: "owner", final: false },
    ])
    assert.equal(trace.at(-1).modelOk, false)
    assert.match(trace.at(-1).realError, /L7/)
    assert.deepEqual(trace.at(-1).realState.x, trace.at(-2).realState.x)
  })

  test(`unauthorized lane writes preserve state and locks (${mode})`, { skip: !ENABLED }, async () => {
    const { trace, candidateTally } = await executeSequence(mode, [
      { t: "claim", lane: "x", owner: "alpha", reviewer: "beta", files: ["src/a/"] },
      { t: "metadata", lane: "x", actorSel: "third" },
      { t: "rescope", lane: "x", actorSel: "third", files: ["src/b/"] },
      { t: "resolve", lane: "x", actorSel: "third", final: false },
      xInReview,
      { t: "rescope", lane: "x", actorSel: "owner", files: ["src/b/"] },
      { t: "resolve", lane: "x", actorSel: "owner", final: false },
    ])
    assert.equal(candidateTally.size, 0)
    assert.equal(trace.length, 7)
    for (const [index, rowId] of [[1, "L12"], [2, "L6"], [3, "L11"], [5, "L6"], [6, "L8"]]) {
      assert.equal(trace[index].modelOk, false)
      assert.equal(trace[index].realOk, false)
      assert.match(trace[index].realError, new RegExp(rowId))
      assert.deepEqual(trace[index].realState.x, trace[index - 1].realState.x)
    }
  })
}

// spec 015 row 19 for a same-status --status (designated 2026-10-06):
// classifyTransitionEvent records `handoff update --status X` on a lane already
// in X as `handoff update --metadata`, in every status. A lane agent's write
// changes no status, lock, or repair record (a repair-needed re-write is no
// FR-18 entry), and a third agent's write is rejected under L12. Until 2026-10-06 contract mode treated the write as
// a transition and tallied update-source-status (needs-review, pr-review,
// ready-to-merge), update-actor-unchecked (the reviewer's in-progress), or the
// unlisted repair-escalation-missing (a same-reason repair-needed re-write).
const toPrReview = [
  { t: "update", lane: "x", actorSel: "owner", status: "needs-review" },
  { t: "resolve", lane: "x", actorSel: "reviewer", final: false },
  { t: "update", lane: "x", actorSel: "owner", status: "pr-review" },
]
const sameStatusPaths = {
  "in-progress": [],
  "needs-review": [{ t: "update", lane: "x", actorSel: "owner", status: "needs-review" }],
  "pr-review": toPrReview,
  "ready-to-merge": [...toPrReview, { t: "prOutcome", lane: "x", outcome: "clear" }],
  "repair-needed": [{ t: "update", lane: "x", actorSel: "owner", status: "repair-needed", reason: "invalid-handoff" }],
}
for (const mode of ["contract", "implementation"]) {
  for (const [status, steps] of Object.entries(sameStatusPaths)) {
    for (const actorSel of ["owner", "reviewer", "third"]) {
      test(`row 19: --status ${status} on a lane already in ${status} is an identity update (${actorSel === "third" ? "third agent" : actorSel}, ${mode} mode)`, { skip: !ENABLED }, async () => {
        const { designatedTally, candidateTally, trace } = await executeSequence(mode, [
          { t: "claim", lane: "x", owner: "alpha", reviewer: "beta", files: ["src/a/"] },
          ...steps,
          { t: "update", lane: "x", actorSel, status, reason: "invalid-handoff" },
        ])
        const l12 = actorSel === "third"
        assert.equal(designatedTally.size, 0, "no designated drift on the same-status write")
        assert.equal(candidateTally.size, 0)
        const write = trace.at(-1)
        assert.equal(write.realOk, !l12, `runtime: ${write.realError || "accepted"}`)
        assert.equal(write.realState.x.status, status)
        assert.deepEqual(write.realState.x.registry, ["src/a/"])
        assert.equal(write.realRepair.x.escalation, "", "no FR-18 escalation")
      })
    }
  }
}

// spec 006 FR-7 with row 19: the reviewer or a third agent declares the repair
// (row 13 allows any configured agent), so the owner, the most recent
// canonical actor before the entry, owns it. The owner's re-write with a new
// reason is no entry: the repair owner stays, the reason code follows the
// re-write, and the reason is not counted, so after the owner clears the
// repair a lock-mismatch entry is that reason's first and the closing dispose
// is refused. Until 2026-10-06 contract mode moved the repair owner to the
// entry's actor at the re-write and failed with a false validation_mismatch
// (repair owner diverged).
for (const mode of ["contract", "implementation"]) {
  for (const entrySel of ["reviewer", "third"]) {
    test(`row 19: a new-reason repair-needed re-write keeps the FR-7 repair owner (${entrySel === "third" ? "third agent" : entrySel}'s entry, ${mode} mode)`, { skip: !ENABLED }, async () => {
      const { designatedTally, candidateTally, trace } = await executeSequence(mode, [
        { t: "claim", lane: "x", owner: "alpha", reviewer: "beta", files: ["src/a/"] },
        { t: "update", lane: "x", actorSel: entrySel, status: "repair-needed", reason: "invalid-handoff" },
        { t: "update", lane: "x", actorSel: "owner", status: "repair-needed", reason: "lock-mismatch" },
        { t: "update", lane: "x", actorSel: "owner", status: "in-progress" },
        { t: "update", lane: "x", actorSel: "owner", status: "repair-needed", reason: "lock-mismatch" },
        { t: "dispose", lane: "x" },
      ])
      assert.equal(designatedTally.size, 0, "no designated drift on the re-write chain")
      assert.equal(candidateTally.size, 0, `no candidate finding on the re-write chain: ${[...candidateTally.keys()].join(", ")}`)
      const rewrite = trace[2]
      assert.equal(rewrite.realRepair.x.owner, "alpha", "the re-write keeps the FR-7 repair owner")
      assert.equal(rewrite.realState.x.reasonCode, "lock-mismatch", "the reason code follows the re-write")
      const dispose = trace.at(-1)
      assert.equal(dispose.realRepair.x.escalation, "", "the first lock-mismatch entry does not escalate")
      assert.equal(dispose.modelReason, "dispose-requires-escalation", "model dispose verdict")
      assert.equal(dispose.realOk, false, "runtime dispose refused")
    })
  }
}

// Positive FR-18 witness: the implementation escalates a same-reason repair
// re-entry to a human (spec 006 FR-18, spec 014 designation). Guards
// regression of the escalation path.
test(
  "FR-18: same-reason repair re-entry escalates to a human",
  { skip: ENABLED ? false : "set BTRAIN_FORMAL=1 to run the formal harness" },
  async () => {
    const { root, repo } = await makeRepo()
    try {
      const config = await readProjectConfig(repo)
      await asAgent("alpha", () =>
        claimHandoff(repo, { lane: "x", task: "fr18 witness", owner: "alpha", reviewer: "beta", files: "src/a/" }),
      )
      const repair = () =>
        asAgent("alpha", () =>
          patchHandoff(repo, {
            lane: "x",
            actor: "alpha",
            status: "repair-needed",
            "reason-code": "invalid-handoff",
            "no-dispatch": true,
          }),
        )
      await repair()
      await asAgent("alpha", () =>
        patchHandoff(repo, { lane: "x", actor: "alpha", status: "in-progress", "no-dispatch": true }),
      )
      await repair()
      const { repair: repairState } = await realSnapshot(repo, config)
      assert.equal(repairState.x.escalation, "human", "FR-18: second same-reason repair escalates to a human")
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  },
)

// spec 006 FR-18 repair memory against the real entry points
// (lane-lock-model-fr18.test.mjs runs the same cases on the model alone in
// the default suite). The implementation counts repair-needed entries since
// the most recent claim (countRepairEntries; spec 015 Q4 Option A): an entry
// comes from another status, it escalates when an earlier entry of the same
// task had the same reason, and a write while the lane is already
// repair-needed keeps the recorded escalation. disposeRepair accepts only an
// escalated repair, so the closing dispose shows whether model and runtime
// agree on the escalation. Until 2026-10-01 the implementation mirror skipped
// this memory in `update` and rejected the disposition after a same-reason
// re-entry (dispose-requires-escalation).
const fr18Claim = { t: "claim", lane: "x", owner: "alpha", reviewer: "beta", files: ["src/a/"] }
const fr18Clear = { t: "update", lane: "x", actorSel: "owner", status: "in-progress" }
function fr18Repair(reason) {
  return { t: "update", lane: "x", actorSel: "owner", status: "repair-needed", reason }
}
// The doctor enters repair-needed (lock-mismatch) for a needs-review lane
// whose registry entry is gone.
const fr18DoctorEntry = [
  { t: "update", lane: "x", actorSel: "owner", status: "needs-review" },
  { t: "dropRegistry", lane: "x" },
  { t: "doctorRepair", lane: "x" },
]
for (const { name, modes, disposes, steps } of [
  {
    name: "a same-reason re-entry admits the disposition",
    modes: ["contract", "implementation"],
    disposes: true,
    steps: [fr18Repair("invalid-handoff"), fr18Clear, fr18Repair("invalid-handoff")],
  },
  {
    name: "a different reason starts its own count",
    modes: ["contract", "implementation"],
    disposes: false,
    steps: [fr18Repair("invalid-handoff"), fr18Clear, fr18Repair("lock-mismatch")],
  },
  {
    name: "a fresh claim resets the count",
    modes: ["contract", "implementation"],
    disposes: false,
    steps: [
      fr18Repair("invalid-handoff"),
      fr18Clear,
      { t: "resolve", lane: "x", actorSel: "owner", final: false },
      fr18Claim,
      fr18Repair("invalid-handoff"),
    ],
  },
  {
    name: "a doctor entry counts an earlier update entry",
    modes: ["contract", "implementation"],
    disposes: true,
    steps: [fr18Repair("lock-mismatch"), fr18Clear, ...fr18DoctorEntry],
  },
  {
    name: "a write while repair-needed is not an entry",
    modes: ["contract", "implementation"],
    disposes: false,
    steps: [fr18Repair("invalid-handoff"), fr18Repair("invalid-handoff")],
  },
  // Clear the escalated repair before requesting review (FR-29).
  {
    name: "a doctor entry recomputes the escalation",
    modes: ["contract", "implementation"],
    disposes: false,
    steps: [fr18Repair("invalid-handoff"), fr18Clear, fr18Repair("invalid-handoff"), fr18Clear, ...fr18DoctorEntry],
  },
  // Contract mode has no PR outcome from repair-needed (L5). The new entry
  // voids the first repair's disposition (hasRepairDisposition).
  {
    name: "a new repair voids an earlier disposition",
    modes: ["implementation"],
    disposes: true,
    steps: [
      fr18Repair("invalid-handoff"),
      fr18Clear,
      fr18Repair("invalid-handoff"),
      { t: "dispose", lane: "x" },
      { t: "prOutcome", lane: "x", outcome: "waiting" },
      fr18Repair("invalid-handoff"),
    ],
  },
]) {
  for (const mode of modes) {
    test(`FR-18 repair memory: ${name} (${mode} mode)`, { skip: !ENABLED }, async () => {
      const { designatedTally, candidateTally, trace } = await executeSequence(mode, [
        fr18Claim,
        ...steps,
        { t: "dispose", lane: "x" },
      ])
      assert.equal(designatedTally.size, 0, "no designated drift on the FR-18 chain")
      assert.equal(candidateTally.size, 0, `no candidate finding on the FR-18 chain: ${[...candidateTally.keys()].join(", ")}`)
      for (const step of trace.slice(0, -1)) {
        if (step.cmd.t === "update") assert.equal(step.realOk, true, step.realError)
      }
      const dispose = trace.at(-1)
      assert.equal(dispose.realState.x.status, "repair-needed", "the chain ends in repair-needed")
      assert.equal(dispose.realRepair.x.escalation, disposes ? "human" : "", "runtime FR-18 escalation")
      assert.equal(dispose.modelReason, disposes ? "" : "dispose-requires-escalation", "model dispose verdict")
      assert.equal(dispose.realOk, disposes, `runtime dispose: ${dispose.realError || "accepted"}`)
    })
  }
}

// Regression witness for the repaired --final bypass: a direct --final from
// needs-review is rejected and the lane stays in review with its locks; the
// reviewer's plain resolve then enters ready-for-pr. The todo marker came
// off with the repair.
test(
  "repaired drift: --final from needs-review is rejected, plain resolve enters ready-for-pr",
  { skip: ENABLED ? false : "set BTRAIN_FORMAL=1 to run the formal harness" },
  async () => {
    const { root, repo } = await makeRepo()
    try {
      const config = await readProjectConfig(repo)
      await asAgent("alpha", () =>
        claimHandoff(repo, { lane: "x", task: "final witness", owner: "alpha", reviewer: "beta", files: "src/a/" }),
      )
      await asAgent("alpha", () =>
        patchHandoff(repo, {
          lane: "x",
          actor: "alpha",
          status: "needs-review",
          "no-dispatch": true,
          ...NEEDS_REVIEW_CONTEXT,
        }),
      )
      await assert.rejects(
        asAgent("beta", () =>
          resolveHandoff(repo, { lane: "x", actor: "beta", final: true, summary: "illegal final" }),
        ),
        BtrainError,
        "contract: --final is the merge path, not a review bypass",
      )
      let snap = await realSnapshot(repo, config)
      assert.equal(snap.lanes.x.status, "needs-review", "the rejected --final left the lane in review")
      assert.deepEqual(snap.lanes.x.registry, ["src/a/"], "locks retained after the rejection")
      await asAgent("beta", () =>
        resolveHandoff(repo, { lane: "x", actor: "beta", summary: "peer approval" }),
      )
      snap = await realSnapshot(repo, config)
      assert.equal(snap.lanes.x.status, "ready-for-pr", "plain peer resolve enters ready-for-pr")
      assert.deepEqual(snap.lanes.x.registry, ["src/a/"], "ready-for-pr retains locks")
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  },
)

test(
  "non-PR-flow owner approval is rejected under L8",
  { skip: !ENABLED },
  () => {
    const model = new LaneLockModel({
      lanes: ["x"],
      agents: AGENTS,
      prFlowEnabled: false,
      mode: "implementation",
    })
    assert.equal(
      model.claim({ lane: "x", owner: "alpha", reviewer: "beta", files: ["src/a/"] }).ok,
      true,
    )
    assert.equal(
      model.update({ lane: "x", actor: "alpha", status: "needs-review" }).ok,
      true,
    )

    const approval = model.resolve({ lane: "x", actor: "alpha", final: false })
    assert.equal(approval.ok, false)
    assert.equal(model.lane("x").status, "needs-review")
    assert.deepEqual(model.registryPaths("x"), ["src/a/"])
  },
)

// A resolved lane stays terminal for all actors, including --final.
for (const { who, actorSel, final } of [
  { who: "the owner", actorSel: "owner", final: false },
  { who: "the reviewer with --final", actorSel: "reviewer", final: true },
  { who: "a third agent", actorSel: "third", final: false },
]) {
  test(
    `L14: a repeat resolve by ${who} is rejected (contract mode)`,
    { skip: ENABLED ? false : "set BTRAIN_FORMAL=1 to run the formal harness" },
    async () => {
      const { candidateTally } = await executeSequence("contract", [
        { t: "claim", lane: "x", owner: "alpha", reviewer: "beta", files: ["src/a/"] },
        // Row 6 (AbandonResolve): the owner resolves the unlinked lane.
        { t: "resolve", lane: "x", actorSel: "owner", final: false },
        { t: "resolve", lane: "x", actorSel, final },
      ])
      assert.deepEqual([...candidateTally], [])
    },
  )
}

test(
  "implementation mirror: a repeat resolve is rejected",
  { skip: ENABLED ? false : "set BTRAIN_FORMAL=1 to run the formal harness" },
  async () => {
    const { trace } = await executeSequence("implementation", [
      { t: "claim", lane: "x", owner: "alpha", reviewer: "beta", files: ["src/a/"] },
      { t: "resolve", lane: "x", actorSel: "owner", final: false },
      { t: "resolve", lane: "x", actorSel: "owner", final: false },
    ])
    const again = trace.at(-1)
    assert.equal(again.modelOk, false)
    assert.equal(again.realOk, false)
    assert.equal(again.realState.x.status, "resolved")
    assert.deepEqual(again.realState.x.registry, [])
  },
)

// Regression witness for the repaired unaudited release: releasing an
// active lane's locks without a consumed force-release override is
// rejected; after a grant, the release succeeds and is audited.
test(
  "repaired drift: unaudited release-lane is rejected for active lanes",
  { skip: ENABLED ? false : "set BTRAIN_FORMAL=1 to run the formal harness" },
  async () => {
    const { root, repo } = await makeRepo()
    try {
      const config = await readProjectConfig(repo)
      await asAgent("alpha", () =>
        claimHandoff(repo, { lane: "x", task: "release witness", owner: "alpha", reviewer: "beta", files: "src/a/" }),
      )
      await assert.rejects(
        releaseLaneLocksAudited(repo, "x"),
        BtrainError,
        "contract: active-lane lock suspension requires an audited override",
      )
      const snap = await realSnapshot(repo, config)
      assert.deepEqual(snap.lanes.x.registry, ["src/a/"], "locks intact after the rejected release")
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  },
)

// Seed 1812621964. The generator sends no --allow-merge delegation.
// Exercise the normal path as well as the unlinked advisory entry.
for (const [entry, steps] of Object.entries({
  linked: sameStatusPaths["ready-to-merge"],
  // An approved lane that reached merge readiness without a linked PR. No
  // command writes that now (spec 023 WS3 retired L4's `ready-to-merge`
  // target slice), so the witness seeds the snapshot an older btrain left
  // and keeps checking the owner rule `requirePrOwner` applies there.
  unlinked: [...toPrReview.slice(0, 2), { t: "seedStatus", lane: "x", status: "ready-to-merge" }],
})) {
  for (const actorSel of ["reviewer", "third"]) {
    test(`plain resolve from ready-to-merge requires the owner (${entry}, ${actorSel})`, { skip: !ENABLED }, async () => {
      const { trace } = await executeSequence("implementation", [
        { t: "claim", lane: "x", owner: "alpha", reviewer: "beta", files: ["src/a/"] },
        ...steps,
        { t: "resolve", lane: "x", actorSel, final: false },
      ])
      const step = trace.at(-1)
      assert.equal(step.modelOk, false)
      assert.equal(step.realOk, false)
      assert.match(step.realError, /resolving the merged PR/)
      assert.equal(step.realState.x.status, "ready-to-merge")
      assert.deepEqual(step.realState.x.registry, ["src/a/"])
    })
  }
}
