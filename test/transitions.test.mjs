import "./helpers/session-env.mjs"
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import fs from "node:fs/promises"
import path from "node:path"
import os from "node:os"

import { LaneLockModel } from "./formal/lane-lock-model.mjs"
import {
  TRANSITION_ROWS,
  TransitionRejection,
  advisoryRowId,
  blocksAuthorityRollout,
  applyTransition,
  classifyTransitionEvent,
  formatTransitionsMermaid,
  getPrimaryTransition,
} from "../src/brain_train/transitions.mjs"

const execFileAsync = promisify(execFile)

describe("lane transition contract", () => {
  it("checks optional attemptMatches only on the selected reviewer verdict row", () => {
    const lane = { status: "needs-review", owner: "codex", reviewer: "claude" }
    for (const [id, event, facts] of [
      ["3", "handoff request-changes", { to: "changes-requested", reasonCode: "spec-mismatch" }],
      ["4", "handoff resolve", { to: "ready-for-pr", prFlowEnabled: true, laneCovered: true }],
      ["5", "handoff resolve", { to: "resolved", prFlowEnabled: false }],
    ]) {
      const verdict = extra => applyTransition(lane, event, { actor: "claude", ...facts, ...extra })
      assert.equal(verdict({}).row.id, id)
      assert.equal(verdict({ attemptMatches: true }).row.id, id)
      for (const attemptMatches of [false, null, "true"]) {
        assert.throws(() => verdict({ attemptMatches }),
          error => error instanceof TransitionRejection && error.rowId === id)
      }
    }
    for (const [actor, laneCovered, id] of [["codex", true, "L8"], ["claude", false, "L9"]]) {
      assert.throws(() => applyTransition(lane, "handoff resolve", {
        actor, laneCovered, prFlowEnabled: true, to: "ready-for-pr", attemptMatches: false,
      }), error => error instanceof TransitionRejection && error.rowId === id)
    }
  })
  it("binds the FR-5 inventory to the reviewed events and gaps regardless of age", async t => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "fr5-audit-"))
    t.after(() => fs.rm(home, { recursive: true, force: true }))
    const dir = path.join(home, ".btrain", "events")
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(home, "repos.json"), JSON.stringify({ repos: [{ path: home }] }))
    const readme = await fs.readFile(new URL("./formal/README.md", import.meta.url), "utf8")
    const script = readme.split("node --input-type=module <<'JS'\n").find(part => part.startsWith("import { blocksAuthorityRollout }")).split("\nJS\n")[0]
    const run = async expected => {
      const code = expected ? script.replace(/const reviewed = "[a-f0-9]{64}"/, 'const reviewed = "' + expected + '"') : script
      const result = await execFileAsync(process.execPath, ["--input-type=module", "-e", code], {
        cwd: new URL("../", import.meta.url), env: { ...process.env, BRAIN_TRAIN_HOME: home },
      }).catch(error => error)
      return { exit: result.code ?? 0, ...JSON.parse(result.stdout) }
    }
    const file = path.join(dir, "lane.jsonl")
    const old = { recordedAt: "2001-01-01T00:00:00Z", details: { "role-advisory": "L10" } }
    await fs.writeFile(file, JSON.stringify(old))
    const inventory = await run()
    assert.equal(inventory.exit, 1)
    assert.match(inventory.digest, /^[a-f0-9]{64}$/)
    assert.equal((await run(inventory.digest)).exit, 0)
    await fs.writeFile(file, JSON.stringify({ ...old, actor: "different" }))
    assert.equal((await run(inventory.digest)).exit, 1)
    for (const id of ["L4", "L5", "L6", "L7", "L8", "L11", "L12"]) {
      const event = { ...old, before: { status: "needs-review", owner: "writer" }, actor: "writer",
        after: { status: "ready-to-merge" }, details: { "transition-advisory": id } }
      await fs.writeFile(file, JSON.stringify(old) + "\n" + JSON.stringify(event))
      const added = await run(inventory.digest)
      assert.equal(added.exit, 1)
      assert.equal(added.authority[id].count, 1)
    }
    const recent = { ...old, recordedAt: new Date().toISOString() }
    await fs.writeFile(file, JSON.stringify(recent))
    const changed = await run(inventory.digest)
    assert.equal(changed.exit, 1)
    const verified = await run(changed.digest)
    assert.equal(verified.exit, 0)
    assert.deepEqual(verified.authority.L10, { count: 1, latest: recent.recordedAt })
    await fs.writeFile(file, JSON.stringify(old) + "\n{bad")
    assert.equal((await run(inventory.digest)).exit, 1)
    await fs.writeFile(file, "")
    assert.equal((await run(inventory.digest)).exit, 1)
    await fs.mkdir(path.join(home, "audit"))
    const snapshot = { entries: [{ entry: { path: home }, advisoryEvents: [{ event: old }] }] }
    await fs.writeFile(path.join(home, "audit", "pruned.json"), JSON.stringify(snapshot))
    const pruned = await run(inventory.digest)
    assert.equal(pruned.exit, 1)
    assert.equal(pruned.authority.L10.count, 1)
    assert.equal((await run(pruned.digest)).exit, 0)
    snapshot.entries[0].advisoryEvents[0].event = recent
    await fs.writeFile(path.join(home, "audit", "pruned.json"), JSON.stringify(snapshot))
    const updated = await run(pruned.digest)
    assert.equal(updated.exit, 1)
    const archived = await run(updated.digest)
    assert.equal(archived.exit, 0)
    assert.equal(archived.snapshotEvents, 1)
    assert.deepEqual(archived.authority.L10, verified.authority.L10)
  })

  for (const [id, status, event, input] of [
    ["L6", "in-progress", "handoff update --files", { filesChanged: true }],
    ["L6", "needs-review", "handoff update --files", { filesChanged: false }],
    ["L8", "needs-review", "handoff resolve", { to: "ready-for-pr", prFlowEnabled: true }],
    ["L11", "in-progress", "handoff resolve", { to: "resolved" }],
    ["L12", "in-progress", "handoff update --metadata", {}],
  ]) {
    it(`rejects unauthorized ${event} from ${status} (${id})`, () => {
      const lane = { status, owner: "writer", reviewer: "peer" }
      assert.throws(() => applyTransition(lane, event, { actor: "third", ...input }), { rowId: id })
    })
  }

  it("does not let a status update carry an unauthorized scope change", () => {
    const lane = { status: "needs-review", owner: "writer", reviewer: "peer" }
    const update = filesChanged => applyTransition(lane, "handoff update --status", {
      to: "repair-needed", actor: "peer", filesChanged, reasonCode: "invalid-handoff",
    })
    assert.throws(() => update(true), { rowId: "L6" })
    assert.doesNotThrow(() => update(false))
  })

  it("audits only the L3/L4 actor slices and counts uncertain evidence", () => {
    const event = (status, to, actor = "writer") => ({
      before: { status, owner: "writer", repairOwner: "peer" }, after: { status: to }, actor,
    })
    const resume = event("changes-requested", "in-progress")
    assert.equal(blocksAuthorityRollout("L4", resume), false)
    assert.equal(blocksAuthorityRollout("L10", resume), true)
    assert.equal(blocksAuthorityRollout("L4", { ...resume, actor: "other" }), true)
    assert.equal(blocksAuthorityRollout("L4", event("ready-for-pr", "in-progress")), false)
    assert.equal(blocksAuthorityRollout("L4", event("repair-needed", "in-progress")), true)
    assert.equal(blocksAuthorityRollout("L4", event("repair-needed", "in-progress", "peer")), false)
    for (const status of ["ready-for-pr", "changes-requested"]) {
      assert.equal(blocksAuthorityRollout("L4", event(status, "pr-review", "other")), true)
      assert.equal(blocksAuthorityRollout("L4", event(status, "pr-review")), false)
    }
    for (const id of ["L3", "L4"]) {
      assert.equal(blocksAuthorityRollout(id, event("repair-needed", "needs-review")), true)
    }
    assert.equal(blocksAuthorityRollout("L3", event("pr-review", "needs-review")), false)
    for (const status of ["in-progress", "changes-requested"]) {
      assert.equal(blocksAuthorityRollout("L3", event(status, "needs-review", "peer")), true)
    }
    for (const id of ["L3", "L4"]) {
      for (const incomplete of [{}, { ...resume, actor: "" }, event("unknown", "in-progress"), event("changes-requested", "")]) {
        assert.equal(blocksAuthorityRollout(id, incomplete), true)
      }
    }
  })

  it("skips proven owner handoffs but counts conflicting or incomplete L3 records", () => {
    const before = { status: "in-progress", owner: "writer", reviewer: "peer", prNumber: "" }
    const after = { ...before, status: "needs-review" }
    const details = { transitionEvent: "handoff update --status", requestedStatus: after.status, "transition-advisory": "L3" }
    const blocks = change => blocksAuthorityRollout("L3", { type: "update", actor: "writer", before, after, details, ...change })
    assert.equal(blocks({}), false)
    for (const change of [
      { actor: "peer" }, { after: { ...after, owner: "peer" } }, { details: undefined },
      { details: { ...details, actingAgent: "third" } }, { details: { ...details, ownerChanged: true } },
    ]) assert.equal(blocks(change), true)
  })

  it("replays actual reassignment authority before exempting unlinked L10 events", () => {
    const before = { status: "needs-review", owner: "writer", reviewer: "peer", prNumber: "" }
    const after = { ...before, reviewer: "next" }
    const details = { transitionEvent: "handoff update --reassign", "transition-advisory": "L10",
      actingAgent: "peer", authorHistory: ["writer"], ownerChanged: false, reviewerLabAllowed: true }
    const blocks = change => blocksAuthorityRollout("L10", { type: "update", actor: "writer", before, after, details, ...change })
    assert.equal(blocks({}), false)
    assert.equal(blocks({ details: { ...details, actingAgent: "writer" } }), false)
    const transfer = { actor: "next", after: { ...before, owner: "next" },
      details: { ...details, actingAgent: "writer", ownerChanged: true, authorHistory: ["writer", "next"] } }
    assert.equal(blocks(transfer), false)
    assert.equal(blocks({ ...transfer, details: { ...transfer.details, actingAgent: "peer" } }), true)
    for (const change of [
      { actor: "peer" }, { before: { ...before, prNumber: "19" }, after: { ...after, prNumber: "19" } },
      { before: { ...before, prNumber: undefined } }, { after: { ...after, prNumber: "19" } },
      { before: { ...before, status: "repair-needed" }, after: { ...after, status: "repair-needed" } },
      { after: { ...after, status: "resolved" } }, { after: { ...after, reviewer: "WRITER" } },
    ]) assert.equal(blocks(change), true)
    for (const patch of [{ actingAgent: "third" }, { authorHistory: ["writer", "NEXT"] },
      { authorHistory: [] }, { ownerChanged: true }, { reviewerLabAllowed: false }, { reviewerLabAllowed: undefined },
      { requestedStatus: "resolved" }, { "transition-advisory": undefined }]) {
      assert.equal(blocks({ details: { ...details, ...patch } }), true)
    }
  })

  it("model rejects ambiguous linked role repeats and case variants of prior authors", () => {
    for (const mode of ["contract", "implementation"]) {
      const model = new LaneLockModel({ lanes: ["x"], agents: ["alpha", "Beta"], prFlowEnabled: true, mode })
      for (const invalid of [{ authors: ["alpha", "beta"] }, { authors: [] }, { prNumber: "0" }, { reviewer: " Beta" }]) {
        const lane = model.lane("x")
        Object.assign(lane, { status: "in-progress", owner: "alpha", reviewer: "Beta", authors: ["alpha"], prNumber: "7" }, invalid)
        assert.deepEqual(model.update({ lane: "x", actor: "alpha", status: "needs-review", repeatRoles: { reviewer: lane.reviewer } }),
          { ok: false, reason: "invalid-linked-review-repeat" })
      }
    }
  })

  it("excludes only proven owner re-review repeats from the L10 clock", () => {
    const roles = { owner: "writer", reviewer: "peer", prNumber: "7" }
    const repeat = {
      type: "update", actor: "writer",
      before: { ...roles, status: "in-progress" },
      after: { ...roles, status: "needs-review" },
      details: {
        transitionEvent: "handoff update --status", requestedStatus: "needs-review",
        "role-advisory": "L10", actingAgent: "writer", ownerChanged: false, authorHistory: ["writer"],
      },
    }
    const blocks = change => blocksAuthorityRollout("L10", { ...repeat, ...change })
    const unlinked = { before: { ...repeat.before, prNumber: "" }, after: { ...repeat.after, prNumber: "" } }
    assert.equal(blocks(unlinked), true)
    assert.equal(blocks({ ...unlinked, after: { ...unlinked.after, reviewer: "new" } }), true)
    assert.equal(blocks({}), false)
    assert.equal(blocks({ before: { ...roles, status: "changes-requested" } }), false)
    for (const actor of ["peer", "other", ""]) assert.equal(blocks({ actor }), true)
    for (const field of ["owner", "reviewer", "prNumber", "status"]) {
      for (const side of ["before", "after"]) {
        for (const value of ["changed", "", null, undefined]) {
          assert.equal(blocks({ [side]: { ...repeat[side], [field]: value } }), true)
        }
      }
    }
    for (const patch of [
      { ownerChanged: true }, { ownerChanged: undefined }, { actingAgent: "peer" },
      { authorHistory: ["writer", "PEER"] }, { authorHistory: [] }, { authorHistory: ["writer", null] },
      { transitionEvent: "handoff update --reassign" }, { requestedStatus: "" }, { "role-advisory": undefined },
    ]) assert.equal(blocks({ details: { ...repeat.details, ...patch } }), true)
    assert.equal(blocks({ type: "claim" }), true)
    assert.equal(blocks({ details: undefined }), true)
  })

  it("contains the 24 contract rows, 15 legacy rows, and one system row", () => {
    assert.equal(TRANSITION_ROWS.length, 40)
    assert.deepEqual(
      TRANSITION_ROWS.map((row) => row.id),
      [
        ...Array.from({ length: 24 }, (_, index) => String(index + 1)),
        ...Array.from({ length: 15 }, (_, index) => `L${index + 1}`),
        "L16",
      ],
    )
    assert.equal(TRANSITION_ROWS.filter((row) => row.kind === "contract").length, 24)
    assert.equal(TRANSITION_ROWS.filter((row) => row.kind === "legacy").length, 15)
    assert.equal(TRANSITION_ROWS.filter((row) => row.kind === "system").length, 1)
  })

  // spec 002 "The evidenced reviewer-outage fallback": the owner enters
  // ready-for-pr while btrain's own observations say no reviewer can run.
  // Without that evidence the row does not match, and the request falls to
  // the legacy row it falls to today.
  it("admits the owner on row 21 only with a current fallback", () => {
    const lane = { status: "needs-review", owner: "codex", reviewer: "claude" }
    const act = (input) => applyTransition(lane, "handoff update --status", {
      to: "ready-for-pr", prFlowEnabled: true, ...input,
    })

    const accepted = act({ actor: "codex", localReviewFallbackCurrent: true })
    assert.equal(accepted.row.id, "21")
    assert.equal(accepted.row.action, "FallbackResolve")
    assert.equal(accepted.next.status, "ready-for-pr")

    // No evidence, the reviewer instead of the owner, an uncovered lane, and
    // PR flow off are all outside the row, and spec 023 WS3 retired the L4
    // target slice that used to carry them, so each one is refused.
    for (const input of [
      { actor: "codex" },
      { actor: "codex", localReviewFallbackCurrent: false },
      { actor: "claude", localReviewFallbackCurrent: true },
      { actor: "codex", localReviewFallbackCurrent: true, laneCovered: false },
      { actor: "codex", localReviewFallbackCurrent: true, prFlowEnabled: false },
    ]) {
      assert.throws(() => act(input), (error) =>
        error instanceof TransitionRejection && error.rowId === "L4"
        && /btrain handoff resolve --lane <id>/.test(error.message))
    }
    // The reviewer's own approval still matches row 4, not row 21.
    assert.equal(applyTransition(lane, "handoff resolve", {
      to: "ready-for-pr", actor: "claude", prFlowEnabled: true, localReviewFallbackCurrent: true,
    }).row.id, "4")
  })

  it("requires the assigned peer, current attempt and fix eligibility for row 22", () => {
    const review = { status: "needs-review", owner: "writer", reviewer: "peer" }
    const input = { actor: "peer", to: "fix-confirmation", fixAllowed: true, attemptMatches: true, laneCovered: true }
    assert.equal(applyTransition(review, "handoff fix", input).row.id, "22")
    for (const key of ["attemptMatches", "fixAllowed", "laneCovered"]) {
      for (const value of [false, undefined]) {
        assert.throws(() => applyTransition(review, "handoff fix", { ...input, [key]: value }), /No transition row/)
      }
    }
    assert.throws(() => applyTransition(review, "handoff fix", { ...input, actor: "writer" }), /No transition row/)
    assert.throws(() => applyTransition({ ...review, owner: "PEER" }, "handoff fix", input), /No transition row/)
    assert.throws(() => applyTransition(review, "handoff update --status", input), { rowId: "L4" })
  })

  it("requires explicit facts and the correct PR flow exit for owner confirmation", () => {
    const pending = { status: "fix-confirmation", owner: "writer", reviewer: "peer" }
    assert.equal(getPrimaryTransition(pending.status).action, "ConfirmFix")
    assert.equal(classifyTransitionEvent({ status: pending.status }, pending.status, pending.status), "handoff update --status")
    const facts = { fixHeadMatches: true, reviewerApprovalRecorded: true, actorNotFixAuthor: true, laneCovered: true }
    for (const prFlowEnabled of [true, false]) {
      const input = { ...facts, actor: "writer", to: prFlowEnabled ? "ready-for-pr" : "resolved", prFlowEnabled }
      const confirm = patch => applyTransition(pending, "handoff confirm-fix", { ...input, ...patch })
      assert.equal(confirm().row.id, "23")
      for (const key of Object.keys(facts)) {
        for (const value of [false, undefined]) assert.throws(() => confirm({ [key]: value }), /No transition row/)
      }
      assert.throws(() => confirm({ actor: "peer" }), /No transition row/)
      assert.throws(() => confirm({ prFlowEnabled: !prFlowEnabled }), /No transition row/)
      assert.throws(() => confirm({ prFlowEnabled: undefined }), /No transition row/)
    }
  })

  it("keeps row 24 open to a prior fixer only after an owner amendment and a fresh diff", () => {
    const pending = { status: "fix-confirmation", owner: "writer", reviewer: "peer" }
    const facts = { commitAfterFixHead: true, reviewContextComplete: true, diffPresent: true, laneCovered: true }
    const amend = patch => applyTransition(pending, "handoff update --status", {
      ...facts, actor: "writer", to: "needs-review", actorNotFixAuthor: false, ...patch,
    })
    assert.equal(amend().row.id, "24")
    for (const key of Object.keys(facts)) {
      for (const value of [false, undefined]) assert.throws(() => amend({ [key]: value, override: true }), { rowId: "L4" })
    }
    assert.throws(() => amend({ actor: "peer" }), { rowId: "L4" })
  })

  it("rejects legacy exits and repair during confirmation but retains lock resync and suspension", () => {
    const pending = { status: "fix-confirmation", owner: "writer", reviewer: "peer" }
    for (const to of ["fix-confirmation", "repair-needed", "ready-for-pr", "pr-review", "ready-to-merge", "in-progress"]) {
      assert.throws(() => applyTransition(pending, "handoff update --status", { actor: "writer", to }), { rowId: "L4" })
    }
    for (const [event, to] of [
      ["watchdog-repair", "repair-needed"], ["handoff resolve", "resolved"], ["pr-poll", "resolved"],
      ["handoff claim", "in-progress"], ["handoff update --files", "fix-confirmation"],
    ]) {
      assert.throws(() => applyTransition(pending, event, { to, actor: "writer", prLinked: true, filesChanged: true }),
        /No transition row|Cannot use a legacy/)
    }
    assert.equal(applyTransition(pending, "handoff update --files", { actor: "writer", filesChanged: false }).row.id, "17")
    assert.equal(applyTransition(pending, "locks release", { actor: "writer", override: true }).row.id, "18")
  })

  it("identifies one primary transition for every lane status", () => {
    for (const status of [
      "idle", "in-progress", "needs-review", "changes-requested", "ready-for-pr",
      "pr-review", "ready-to-merge", "repair-needed", "resolved",
    ]) {
      const primary = getPrimaryTransition(status)
      assert.ok(primary, `missing primary transition for ${status}`)
      assert.ok(primary.primary.includes(status), `${primary.id} is not primary for ${status}`)
    }
  })

  it("prefers a contract row over a compatible legacy fallback", () => {
    const result = applyTransition(
      { status: "needs-review", owner: "codex", reviewer: "claude" },
      "handoff resolve",
      { to: "ready-for-pr", actor: "claude", prFlowEnabled: true },
    )

    assert.equal(result.row.id, "4")
    assert.equal(result.next.status, "ready-for-pr")
  })

  it("refuses owner approval under L8", () => {
    assert.throws(() => applyTransition(
      { status: "needs-review", owner: "codex", reviewer: "claude" },
      "handoff resolve",
      { to: "ready-for-pr", actor: "codex", prFlowEnabled: true },
    ), { rowId: "L8" })
  })

  it("cross-checks every modeled action against the hand-authored table", async () => {
    const tla = await fs.readFile(path.resolve("specs/tla/LaneLock.tla"), "utf8")
    const modeledActions = [...tla.matchAll(/^([A-Z][A-Za-z]+)\([^)]*\) ==/gm)]
      .map((match) => match[1])
      // Predicates are not actions. RepairDispose and RepairOverrideGrant are
      // spec 006 FR-29 human records, and ReviewerOutageObserved and
      // OutageExpire are btrain's own records of a reviewer outage and its
      // window: none of them changes a status, lock, owner, or reviewer, so
      // spec 015 FR-1 gives them no transition row.
      .filter((name) => ![
        "Conflicts", "IsOwner", "IsReviewer", "IsLaneAgent", "IsRepairOwner", "NoConflictWithOthers", "Authors",
        "RepairDispose", "RepairOverrideGrant", "ReviewerOutageObserved", "OutageExpire",
      ].includes(name))
    const tableActions = new Set(TRANSITION_ROWS.map((entry) => entry.action))

    // Spec 023 FR-7 gives row 20 two modeled callers. Both must stay in
    // the model even though the transition table has one Reassign row.
    const reassignment = TRANSITION_ROWS.find((entry) => entry.id === "20")
    assert.equal(reassignment.action, "Reassign")
    assert.ok(modeledActions.includes("Reassign"))
    assert.ok(modeledActions.includes("SystemReassign"))
    const actions = modeledActions.map((name) => name === "SystemReassign" ? reassignment.action : name)
    assert.deepEqual(actions.filter((name) => !tableActions.has(name)), [])
  })

  it("cross-checks designated acceptance against the contract model", () => {
    const fixtures = [
      {
        name: "reviewer requests changes",
        state: { status: "needs-review", actor: "claude" },
        event: "handoff request-changes",
        input: { to: "changes-requested", reasonCode: "spec-mismatch" },
        runModel: (model) => model.requestChanges({ lane: "a", actor: "claude" }),
      },
      {
        name: "owner cannot request changes",
        state: { status: "needs-review", actor: "codex" },
        event: "handoff request-changes",
        input: { to: "changes-requested", reasonCode: "spec-mismatch" },
        runModel: (model) => model.requestChanges({ lane: "a", actor: "codex" }),
      },
      {
        name: "reviewer approves for PR flow",
        state: { status: "needs-review", actor: "claude" },
        event: "handoff resolve",
        input: { to: "ready-for-pr", prFlowEnabled: true },
        runModel: (model) => model.resolve({ lane: "a", actor: "claude", final: false }),
      },
      ...[false, true].map((prLinked) => ({
        name: `owner links PR with prLinked=${prLinked}`,
        state: { status: "ready-for-pr", actor: "codex" },
        event: "handoff update --status",
        input: { to: "pr-review", prLinked },
        runModel: (model) => model.update({
          lane: "a",
          actor: "codex",
          status: "pr-review",
          pr: prLinked ? "42" : "",
        }),
      })),
      {
        name: "owner hands off to needs-review (row 2)",
        state: { status: "in-progress", actor: "codex" },
        event: "handoff update --status",
        input: { to: "needs-review" },
        runModel: (model) => model.update({ lane: "a", actor: "codex", status: "needs-review" }),
      },
      {
        name: "reviewer cannot hand off to needs-review (L3 is not designated)",
        state: { status: "in-progress", actor: "claude" },
        event: "handoff update --status",
        input: { to: "needs-review" },
        runModel: (model) => model.update({ lane: "a", actor: "claude", status: "needs-review" }),
      },
      {
        name: "reviewer declares repair-needed (row 13)",
        state: { status: "in-progress", actor: "claude" },
        event: "handoff update --status",
        input: { to: "repair-needed", reasonCode: "invalid-handoff" },
        runModel: (model) => model.update({ lane: "a", actor: "claude", status: "repair-needed", reason: "invalid-handoff" }),
      },
      ...["in-progress", "resolved"].flatMap((status) => ["codex", "claude"].map((actor) => ({
        name: `lane agent ${actor} updates metadata from ${status} (row 19)`,
        state: { status, actor },
        event: "handoff update --metadata",
        input: { to: status },
        runModel: (model) => model.metadata({ lane: "a", actor }),
      }))),
      {
        name: "a third agent cannot update metadata (L12 is not designated)",
        state: { status: "resolved", actor: "gemini" },
        event: "handoff update --metadata",
        input: { to: "resolved" },
        runModel: (model) => model.metadata({ lane: "a", actor: "gemini" }),
      },
      // A --status equal to the current status is a row 19 identity update
      // (that reading designated 2026-10-06): the runtime classifies it as a
      // metadata update, and the contract model routes it through row 19.
      ...["in-progress", "needs-review", "pr-review", "ready-to-merge", "repair-needed"].flatMap((status) =>
        ["codex", "claude", "gemini"].map((actor) => ({
          name: `${actor} re-writes --status ${status} on a ${status} lane (${actor === "gemini" ? "L12" : "row 19"})`,
          state: { status, actor, prLinked: ["pr-review", "ready-to-merge"].includes(status) },
          event: classifyTransitionEvent({ status }, status, status),
          input: { to: status },
          runModel: (model) => model.update({
            lane: "a",
            actor,
            status,
            reason: status === "repair-needed" ? "lock-mismatch" : undefined,
          }),
        })),
      ),
      ...[false, true].map((disposed) => ({
        name: `lane agent resolves repair-needed with disposition=${disposed} (row 15 / L7)`,
        state: { status: "repair-needed", actor: "codex", disposed },
        event: "handoff resolve",
        input: { to: "resolved", prFlowEnabled: true, humanDisposition: disposed },
        runModel: (model) => model.resolve({ lane: "a", actor: "codex", final: false }),
      })),
      ...["codex", "claude"].map((actor) => ({
        name: `lane agent ${actor} cannot resolve a resolved lane again (L14 is not designated)`,
        state: { status: "resolved", actor },
        event: "handoff resolve",
        input: { to: "resolved", prFlowEnabled: true },
        runModel: (model) => model.resolve({ lane: "a", actor, final: false }),
      })),
      ...[false, true].map((prLinked) => ({
        name: `system clears bots with prLinked=${prLinked}`,
        state: { status: "pr-review", actor: "system", prLinked },
        event: "pr-poll",
        input: { to: "ready-to-merge", prLinked },
        runModel: (model) => model.prOutcome({
          lane: "a",
          outcome: "clear",
          pr: prLinked ? "42" : "",
        }),
      })),
    ]

    for (const fixture of fixtures) {
      const model = new LaneLockModel({
        lanes: ["a"],
        agents: ["codex", "claude"],
        prFlowEnabled: true,
        mode: "contract",
      })
      model.adoptReal("a", {
        status: fixture.state.status,
        owner: "codex",
        reviewer: "claude",
        lockedFiles: ["src/"],
        registry: ["src/"],
        prNumber: fixture.state.prLinked ? "42" : "",
      })
      if (fixture.state.prLinked) model.lane("a").prNumber = "42"
      // A lane already in the PR flow got there through its peer's approval,
      // and that approval is what a `--pr` link stands on. The row table does
      // not model the precondition; the gate ahead of it does
      // (local_review.mjs), and the model mirrors the gate.
      if (["ready-for-pr", "pr-review", "ready-to-merge"].includes(fixture.state.status)) {
        model.lane("a").localApproved = true
      }
      if (fixture.state.disposed) {
        model.lane("a").escalationExpected = true
        model.lane("a").disposition = true
      }
      const modeled = fixture.runModel(model)
      let productionAccepted = false
      try {
        const production = applyTransition(
          { status: fixture.state.status, owner: "codex", reviewer: "claude" },
          fixture.event,
          { actor: fixture.state.actor, ...fixture.input },
        )
        productionAccepted = production.row.state === "designated"
      } catch {
        productionAccepted = false
      }

      assert.equal(
        productionAccepted,
        modeled.ok,
        `${fixture.name} differs`,
      )
    }
  })

  it("rejects unsatisfied data guards instead of selecting designated rows", () => {
    // Row 7 wants the PR number. Without it the request falls to L4, whose
    // pr-review target slice spec 023 WS3 retired.
    assert.throws(
      () => applyTransition(
        { status: "ready-for-pr", owner: "codex", reviewer: "claude" },
        "handoff update --status",
        { to: "pr-review", actor: "codex", prLinked: false },
      ),
      { rowId: "L4" },
    )

    assert.throws(
      () => applyTransition(
        { status: "needs-review", owner: "codex", reviewer: "claude" },
        "handoff request-changes",
        { to: "changes-requested", actor: "claude", reasonCode: "" },
      ),
      /No transition row matches/,
    )

    assert.throws(
      () => applyTransition(
        { status: "in-progress", owner: "codex", reviewer: "claude" },
        "locks release-lane",
        { to: "in-progress", actor: "codex", override: null },
      ),
      /No transition row matches/,
    )
  })

  // spec 023 WS3 (T014): L15 is retired. A request for changes with no
  // verifiable actor, or no recorded reviewer, is refused.
  it("rejects request-changes when actor detection is unavailable (L15 retired)", () => {
    for (const state of [
      { status: "needs-review", owner: "codex", reviewer: "claude" },
      { status: "needs-review", owner: "codex", reviewer: "" },
    ]) {
      assert.throws(
        () => applyTransition(state, "handoff request-changes", { to: "changes-requested", actor: "", reasonCode: "spec-mismatch" }),
        (error) => error instanceof TransitionRejection && error.rowId === "L15" && /recorded reviewer/.test(error.message),
      )
    }
  })

  it("revalidates lane transitions inside the registry publication lock", async () => {
    const core = await fs.readFile(path.resolve("src/brain_train/core.mjs"), "utf8")
    assert.match(
      core,
      /const publishUpdate = async \(\) => \{\s+const latestCurrent = await readLaneState[\s\S]*?validateStructuralTransition\(latestCurrent\)[\s\S]*?updateHandoff/,
    )
  })

  for (const status of ["in-progress", "needs-review", "repair-needed"]) {
    it(`blocks premature PR outcomes and merge readiness from ${status}`, () => {
      const lane = { status, owner: "codex", reviewer: "claude" }
      for (const actor of ["codex", "claude", "cursor"]) {
        assert.throws(() => applyTransition(lane, "handoff update --status",
          { to: "ready-to-merge", actor }), { rowId: "L4" })
      }
      assert.throws(() => applyTransition(lane, "pr-poll",
        { to: "pr-review", actor: "system", prLinked: true }), { rowId: "L5" })
    })
  }

  it("marks every contract row designated and every legacy row advisory or enforced after spec 016 WS3 and WS4", () => {
    const byId = new Map(TRANSITION_ROWS.map((row) => [row.id, row]))
    for (const row of TRANSITION_ROWS) {
      if (row.kind === "contract" || row.kind === "system") {
        assert.equal(row.state, "designated", `row ${row.id}`)
      } else {
        assert.ok(["advisory", "enforced"].includes(row.state), `row ${row.id}: ${row.state}`)
      }
    }
    // FR-5 retirement covers the complete L2 row and selected source states.
    assert.equal(byId.get("L2").state, "enforced")
    assert.equal(byId.get("L2").enforced, "$all")
    assert.deepEqual(byId.get("L3").enforced, ["in-progress", "changes-requested", "repair-needed"])
    // spec 023 WS3 (T013, T015): L4 keeps its actor slice and retires the
    // three PR-flow targets.
    assert.deepEqual(byId.get("L4").enforced, {
      sources: ["fix-confirmation"],
      targets: ["ready-for-pr", "pr-review", "ready-to-merge", "fix-confirmation"],
      actor: "$update-actor",
    })
    assert.deepEqual(byId.get("L5").enforced, ["in-progress", "needs-review", "repair-needed"])
    assert.ok(byId.get("L6").enforced.includes("needs-review"))
    assert.equal(byId.get("L10").enforced, "$all")
    assert.equal(byId.get("L6").state, "enforced")
    assert.equal(byId.get("L10").state, "enforced")
    // spec 023 WS3 (ledger entry 14): L9 and L15 retired as whole rows.
    for (const id of ["L9", "L14", "L15"]) {
      assert.equal(byId.get(id).state, "enforced", id)
      assert.equal(byId.get(id).enforced, "$all", id)
    }
    for (const row of TRANSITION_ROWS) {
      if (!["L2", "L3", "L4", "L5", "L6", "L7", "L8", "L9", "L10", "L11", "L12", "L14", "L15"].includes(row.id)) assert.equal(row.enforced, null, `row ${row.id} is not enforced`)
    }
    assert.equal(byId.get("20").actor, "reassign authority")
    assert.deepEqual(byId.get("8").from, ["pr-review", "ready-to-merge", "changes-requested"])
  })

  it("classifies advisory legacy matches, including the FR-29 repair cases on L4", () => {
    const lane = { status: "in-progress", owner: "codex", reviewer: "claude" }
    assert.throws(
      () => applyTransition(lane, "handoff update --status", { to: "needs-review", actor: "claude" }),
      { rowId: "L3" },
    )
    const changesRequested = { ...lane, status: "changes-requested" }
    assert.throws(() => applyTransition(changesRequested, "handoff update --status", { to: "needs-review", actor: "claude" }), { rowId: "L3" })

    const repair = { status: "repair-needed", owner: "codex", reviewer: "claude", repairOwner: "beta" }
    for (const actor of ["codex", "claude", "beta", "alpha"]) {
      assert.throws(() => applyTransition(repair, "handoff update --status", { to: "needs-review", actor }),
        { rowId: "L3", message: /repair owner/ })
    }

    const repairEntryFromResolved = applyTransition(
      { status: "resolved", owner: "codex", reviewer: "claude" },
      "handoff update --status",
      { to: "repair-needed", actor: "codex", reasonCode: "invalid-handoff" },
    )
    assert.equal(repairEntryFromResolved.row.id, "L4")
    assert.equal(advisoryRowId(repairEntryFromResolved.row, { status: "resolved" }, { to: "repair-needed" }), "L4")

    assert.throws(() => applyTransition(
      { status: "repair-needed", owner: "codex", reviewer: "claude" },
      "handoff resolve",
      { to: "resolved", actor: "codex", prFlowEnabled: true },
    ), { rowId: "L7" })
  })

  it("accepts the FR-29 exits on row 15 with a disposition or an override", () => {
    const repair = { status: "repair-needed", owner: "codex", reviewer: "claude" }
    const disposed = applyTransition(repair, "handoff resolve", { to: "resolved", actor: "claude", humanDisposition: true })
    assert.equal(disposed.row.id, "15")
    const overridden = applyTransition(repair, "handoff resolve", { to: "resolved", actor: "gemini", override: true })
    assert.equal(overridden.row.id, "15")
    assert.throws(() => applyTransition(repair, "handoff resolve", { to: "resolved", actor: "gemini", humanDisposition: true }), { rowId: "L7" })
  })

  it("requires the responsible actor on every guarded update path", () => {
    for (const [from, to, rowId] of [
      ["changes-requested", "needs-review", "L3"],
      ["changes-requested", "in-progress", "L4"],
      ["changes-requested", "pr-review", "L4"],
      ["ready-for-pr", "pr-review", "L4"],
      ["repair-needed", "in-progress", "L4"],
    ]) {
      const lane = { status: from, owner: "writer", reviewer: "reviewer", repairOwner: "repairer" }
      const update = (actor) => applyTransition(lane, "handoff update --status", {
        actor, to, prLinked: to === "pr-review", prFlowChangesRequested: true,
      })
      for (const actor of ["", "reviewer", "outside"]) assert.throws(() => update(actor), { rowId })
      if (from === "repair-needed") assert.throws(() => update("writer"), { rowId })
      assert.doesNotThrow(() => update(from === "repair-needed" ? "repairer" : "writer"))
    }
  })

  // spec 023 WS3 (T015): L4 no longer carries a lane into the PR flow from
  // any source, for any actor. Rows 4, 7, 12 and 21 keep their entries.
  it("retires the L4 PR-flow target slices and keeps rows 7, 12 and 21", () => {
    const sources = ["idle", "in-progress", "needs-review", "changes-requested",
      "ready-for-pr", "pr-review", "ready-to-merge", "repair-needed", "resolved"]
    const fix = {
      "ready-for-pr": /btrain handoff resolve --lane <id>/,
      "pr-review": /btrain pr create --lane <id>/,
      "ready-to-merge": /btrain pr poll --apply/,
    }
    for (const to of ["ready-for-pr", "pr-review", "ready-to-merge"]) {
      for (const from of sources.filter((status) => status !== to)) {
        const lane = { status: from, owner: "writer", reviewer: "peer", repairOwner: "writer" }
        for (const actor of ["writer", "peer", "outside", ""]) {
          const designated = (to === "pr-review" && actor === "writer"
            && (from === "ready-for-pr" || from === "changes-requested"))
            || (to === "ready-for-pr" && actor === "writer" && from === "needs-review")
          const act = () => applyTransition(lane, "handoff update --status", {
            actor, to, prFlowEnabled: true, prLinked: true,
            prFlowChangesRequested: true, localReviewFallbackCurrent: true, laneCovered: true,
          })
          if (designated) {
            assert.equal(act().row.kind, "contract", `${from} -> ${to} by ${actor}`)
            continue
          }
          assert.throws(act, (error) => {
            assert.ok(error instanceof TransitionRejection, `${from} -> ${to} by ${actor}`)
            assert.equal(error.rowId, "L4")
            // An idle lane has nothing to enter the PR flow with, so it keeps
            // the shared "claim it first" fix.
            assert.match(error.message, from === "idle" ? /btrain handoff claim --lane <id>/ : fix[to])
            return true
          }, `${from} -> ${to} by ${actor}`)
        }
      }
    }
    // Rows 7 and 12 keep the owner's designated links, and `pr create` and
    // `pr poll` never reach L4 at all.
    const linked = { status: "changes-requested", owner: "writer", reviewer: "peer", prNumber: "42" }
    assert.equal(applyTransition({ status: "ready-for-pr", owner: "writer", reviewer: "peer" },
      "pr-create", { to: "pr-review", actor: "peer", prFlowEnabled: true, prLinked: true, structuralCompatibility: true }).row.id, "7")
    assert.equal(applyTransition(linked, "handoff update --status",
      { to: "pr-review", actor: "writer", prLinked: true, prFlowChangesRequested: true }).row.id, "12")
    assert.equal(applyTransition({ status: "pr-review", owner: "writer", reviewer: "peer" },
      "pr-poll", { to: "ready-to-merge", actor: "system", prLinked: true }).row.id, "10")
    // An identity update stays row 19 territory: the slice retires the entry,
    // not a lane that is already there.
    for (const status of ["ready-for-pr", "pr-review", "ready-to-merge"]) {
      const lane = { status, owner: "writer", reviewer: "peer" }
      assert.equal(applyTransition(lane, "handoff update --metadata", { to: status, actor: "writer" }).row.id, "19")
      assert.doesNotThrow(() => applyTransition(lane, "handoff update --status", { to: status, actor: "writer" }))
    }
  })

  it("distinguishes repair closure from resuming without a recorded repair owner", () => {
    assert.throws(() => applyTransition({ status: "repair-needed", owner: "writer" },
      "handoff update --status", { actor: "writer", to: "in-progress" }), /No repair owner is recorded.*repair-resolve.*handoff resolve.*cannot resume/)
  })

  it("keeps explicit PR delegation limited to a reviewed initial link", () => {
    const input = { actor: "delegate", prDelegate: true, prFlowEnabled: true, prLinked: true, to: "pr-review" }
    const update = (status, extra) => applyTransition(
      { status, owner: "writer", reviewer: "reviewer" }, "handoff update --status", { ...input, ...extra })
    assert.equal(update("ready-for-pr").row.id, "L4")
    assert.throws(() => update("ready-for-pr", { prFlowEnabled: false }), { rowId: "L4" })
    assert.throws(() => update("changes-requested", { prFlowChangesRequested: true }), { rowId: "L4" })
    assert.throws(() => update("repair-needed", { to: "in-progress" }), { rowId: "L4" })
  })

  it("designates the WS4 rows: PR-flow shortcut, non-terminal poll sources, reassignment, resync", () => {
    const linked = { status: "changes-requested", owner: "codex", reviewer: "claude", prNumber: "42" }
    const prFlow = { prLinked: true, prFlowChangesRequested: true }
    assert.equal(applyTransition(linked, "handoff update --status", { to: "pr-review", actor: "codex", ...prFlow }).row.id, "12")
    assert.throws(() => applyTransition(linked, "handoff update --status", { to: "pr-review", actor: "claude", ...prFlow }), { rowId: "L4" })
    // A local request-changes withdraws approval: the shortcut falls back to
    // L4, and spec 023 WS3 retired that target slice, so it is refused.
    assert.throws(() => applyTransition(linked, "handoff update --status", { to: "pr-review", actor: "codex", prLinked: true, prFlowChangesRequested: false }), { rowId: "L4" })
    assert.equal(applyTransition(linked, "pr-poll", { to: "pr-review", actor: "system", ...prFlow }).row.id, "8")
    assert.equal(applyTransition(linked, "pr-poll", { to: "ready-to-merge", actor: "system", ...prFlow }).row.id, "10")
    assert.equal(applyTransition(linked, "pr-poll", { to: "pr-review", actor: "system", prLinked: true, prFlowChangesRequested: false }).row.id, "L5")
    assert.equal(applyTransition({ status: "ready-to-merge", owner: "codex", reviewer: "claude" }, "pr-poll", { to: "pr-review", actor: "system", prLinked: true }).row.id, "8")
    assert.throws(
      () => applyTransition({ status: "in-progress", owner: "codex", reviewer: "claude" }, "pr-poll", { to: "pr-review", actor: "system", prLinked: true }),
      { rowId: "L5" },
    )

    const lane = { status: "in-progress", owner: "codex", reviewer: "claude" }
    assert.equal(applyTransition(lane, "handoff update --reassign", { actor: "codex", ownerChanged: true, distinctReviewer: true }).row.id, "20")
    assert.throws(() => applyTransition(lane, "handoff update --reassign", { actor: "claude", ownerChanged: true, distinctReviewer: true }), { rowId: "L10" })
    assert.equal(applyTransition(lane, "handoff update --reassign", { actor: "claude", ownerChanged: false, distinctReviewer: true }).row.id, "20")
    assert.throws(() => applyTransition(lane, "handoff update --reassign", { actor: "codex", ownerChanged: false, reviewerIsPriorAuthor: true }), { rowId: "L10" })
    assert.throws(() => applyTransition({ ...lane, status: "pr-review" }, "handoff update --reassign", { actor: "codex", ownerChanged: false, prLinked: true }), { rowId: "L10" })

    const review = { status: "needs-review", owner: "codex", reviewer: "claude" }
    assert.equal(applyTransition(review, "handoff update --files", { actor: "codex", filesChanged: false }).row.id, "17")
    // A different set in review is a rescope, which spec 014 forbids there: L6, not row 17.
    assert.throws(() => applyTransition(review, "handoff update --files", { actor: "codex", filesChanged: true }), { rowId: "L6" })
    // Rows 14 and 16 check their actors: a third party rescoping in-progress work or clearing
    // a repair it does not own falls to the advisory rows.
    assert.throws(() => applyTransition(lane, "handoff update --files", { actor: "gemini", filesChanged: true }), { rowId: "L6" })
    assert.equal(applyTransition(lane, "handoff update --files", { actor: "codex", filesChanged: true }).row.id, "16")
    const repair = { status: "repair-needed", owner: "codex", reviewer: "claude", repairOwner: "codex" }
    assert.equal(applyTransition(repair, "handoff update --status", { to: "in-progress", actor: "codex" }).row.id, "14")
    assert.throws(() => applyTransition(repair, "handoff update --status", { to: "in-progress", actor: "claude" }), { rowId: "L4" })
    // Idempotent poll outcomes stay on their contract rows; ready-for-pr takes no poll outcome.
    const rtm = { status: "ready-to-merge", owner: "codex", reviewer: "claude", prNumber: "42" }
    assert.equal(applyTransition(rtm, "pr-poll", { to: "ready-to-merge", actor: "system", prLinked: true }).row.id, "10")
    assert.equal(applyTransition(linked, "pr-poll", { to: "changes-requested", actor: "system", ...prFlow, feedbackReason: "pr-review-feedback" }).row.id, "9")
    assert.equal(applyTransition({ status: "ready-for-pr", owner: "codex", reviewer: "claude" }, "pr-poll", { to: "pr-review", actor: "system", prLinked: true }).row.id, "L5")
    // An unlinked changes-requested abandon by a third party is L11, not L1.
    assert.throws(() => applyTransition({ status: "changes-requested", owner: "codex", reviewer: "claude" }, "handoff resolve", { to: "resolved", actor: "gemini", prFlowEnabled: true }), { rowId: "L11" })
    // L9 is retired (spec 023 WS3): peer approval on a lane whose coverage
    // was force-released is refused until the owner's resync.
    assert.throws(
      () => applyTransition({ status: "needs-review", owner: "codex", reviewer: "claude" }, "handoff resolve", { to: "ready-for-pr", actor: "claude", prFlowEnabled: true, laneCovered: false }),
      (error) => error instanceof TransitionRejection && error.rowId === "L9" && /resync/.test(error.message),
    )
    assert.equal(applyTransition({ status: "needs-review", owner: "codex", reviewer: "claude" }, "handoff resolve", { to: "ready-for-pr", actor: "claude", prFlowEnabled: true, laneCovered: true }).row.id, "4")
    assert.throws(() => applyTransition(review, "doctor repair", { actor: "btrain doctor", systemEvent: true, filesChanged: false }), { rowId: "L6" })
    assert.equal(applyTransition(lane, "doctor repair", { actor: "btrain doctor", systemEvent: true, filesChanged: false }).row.id, "17")
    assert.throws(() => applyTransition(review, "handoff update --files", { actor: "claude", filesChanged: false }), { rowId: "L6" })
    assert.equal(applyTransition(lane, "handoff resolve", { to: "resolved", actor: "claude", prFlowEnabled: true }).row.id, "6")
    assert.throws(() => applyTransition(lane, "handoff resolve", { to: "resolved", actor: "gemini", prFlowEnabled: true }), { rowId: "L11" })
    // L2 is enforced since 2026-10-13: the gate rejects instead of matching.
    assert.throws(
      () => applyTransition({ status: "idle" }, "handoff resolve", { to: "resolved", actor: "codex", prFlowEnabled: true }),
      (error) => error instanceof TransitionRejection && error.rowId === "L2",
    )
    assert.equal(applyTransition({ status: "pr-review", owner: "codex", reviewer: "claude" }, "handoff resolve", { to: "resolved", actor: "codex", prFlowEnabled: true, prLinked: true }).row.id, "L1")
  })

  // spec 015 FR-5 enforcement (2026-10-13): L2 (resolve from idle) and the
  // idle source of L6 (--files) and L10 (--owner/--reviewer) are rejected by
  // the gate itself, so every caller in core.mjs refuses them before any
  // write. Active L6 is also enforced.
  it("rejects the retired idle-lane legacy paths with a TransitionRejection", () => {
    const idle = { status: "idle", owner: "", reviewer: "" }
    const rejects = (fn, rowId) =>
      assert.throws(fn, (error) => {
        assert.ok(error instanceof TransitionRejection, `${rowId}: ${error?.constructor?.name}`)
        assert.equal(error.rowId, rowId)
        assert.equal(error.name, "TransitionRejection")
        assert.match(error.message, /^✖ /)
        assert.match(error.message, /Why: /)
        assert.match(error.message, /Fix: .*btrain handoff claim --lane <id>/)
        assert.match(error.message, new RegExp(`spec 015 ${rowId}`))
        return true
      })
    rejects(() => applyTransition(idle, "handoff resolve", { to: "resolved", actor: "codex", prFlowEnabled: true }), "L2")
    rejects(() => applyTransition(idle, "handoff resolve", { to: "resolved", actor: "", prFlowEnabled: false }), "L2")
    rejects(() => applyTransition(idle, "handoff update --files", { actor: "codex", filesChanged: true }), "L6")
    rejects(() => applyTransition(idle, "handoff update --files", { actor: "", filesChanged: false }), "L6")
    rejects(() => applyTransition(idle, "handoff update --reassign", { actor: "codex", ownerChanged: true, distinctReviewer: true }), "L10")
    rejects(() => applyTransition(idle, "handoff update --reassign", { actor: "codex", ownerChanged: false }), "L10")
    assert.equal(advisoryRowId(TRANSITION_ROWS.find((row) => row.id === "L2"), idle, { to: "resolved" }), "")
    assert.equal(advisoryRowId(TRANSITION_ROWS.find((row) => row.id === "L6"), idle, { to: "idle" }), "")
    assert.equal(advisoryRowId(TRANSITION_ROWS.find((row) => row.id === "L10"), idle, { to: "idle" }), "")

    const review = { status: "needs-review", owner: "codex", reviewer: "claude" }
    assert.throws(() => applyTransition(review, "handoff update --files", { actor: "codex", filesChanged: true }), { rowId: "L6" })
    assert.throws(() => applyTransition({ ...review, status: "pr-review" }, "handoff update --reassign", { actor: "codex", ownerChanged: false, prLinked: true }), { rowId: "L10" })
    assert.equal(advisoryRowId(TRANSITION_ROWS.find((row) => row.id === "L10"), review, { to: "needs-review" }), "")
    // Metadata-only updates on an idle lane are row 19 / L12 territory, not L6 or L10.
    assert.throws(() => applyTransition(idle, "handoff update --metadata", { actor: "codex" }), /L12/)
  })

  it("classifies combined updates by the mutation that changes workflow state", () => {
    assert.equal(
      classifyTransitionEvent({ status: "needs-review", reviewer: "claude" }, "in-progress", "needs-review"),
      "handoff update --status",
    )
    assert.equal(
      classifyTransitionEvent({ status: "in-progress", files: "src/" }, "in-progress", "in-progress"),
      "handoff update --files",
    )
    assert.equal(
      classifyTransitionEvent({ reviewer: "claude" }, "in-progress", "in-progress"),
      "handoff update --reassign",
    )
  })

  it("renders a Mermaid graph with stable action labels", () => {
    const mermaid = formatTransitionsMermaid()
    assert.match(mermaid, /^stateDiagram-v2/m)
    assert.match(mermaid, /needs-review --> ready-for-pr: 4 PeerResolve/)
    assert.match(mermaid, /pr-review --> ready-to-merge: 10 PrClear/)
    assert.doesNotMatch(mermaid, /\[\*\] --> \[\*\]: L4 legacy/)
    assert.match(mermaid, /idle --> resolved: L4 legacy/)
  })

  it("prints the transition table through the CLI", async () => {
    const cliPath = path.resolve("src/brain_train/cli.mjs")
    const jsonRun = await execFileAsync("node", [cliPath, "transitions", "--format", "json"])
    const rows = JSON.parse(jsonRun.stdout)
    assert.equal(rows.length, 40)
    assert.equal(rows[0].action, "Claim")

    const mermaidRun = await execFileAsync("node", [cliPath, "transitions", "--format", "mermaid"])
    assert.match(mermaidRun.stdout, /^stateDiagram-v2/m)
  })
})

it("reserving a review restart for the owner prevents a reviewer taking back the lane", () => {
  const lane = { status: "needs-review", owner: "gamma", reviewer: "alpha" }
  const restart = actor => applyTransition(lane, "handoff update --status", { actor, to: "in-progress" })
  assert.throws(() => restart("alpha"), /L4/)
  assert.throws(() => restart("beta"), /L4/)
  assert.equal(restart("gamma").row.id, "L4")
})
