# Formal Validation Harness (spec 014 FR-6)

This directory holds the code-to-model validation harness for the lane/lock
pilot. It checks that real btrain behavior conforms to the designated
contract, using fast-check model-based command sequences per spec 014 FR-6.

## Files

- `lane-lock-model.mjs` — executable transcription of the designated contract
  (spec 014 v0.1.9 exact normative ranges). The model cites its sources
  inline. It is btrain-owned prose-derived work: change it only with a
  formal-impact declaration.
- `lane-lock-harness.test.mjs` — the harness. It drives `claimHandoff`,
  `patchHandoff`, `requestChangesHandoff`, `resolveHandoff`, `disposeRepair`
  (spec 006 FR-29 `btrain repair dispose`), `releaseLocks`, and
  `applyPrStatusToHandoff` against throwaway repos and compares every step
  with the model.
- `lane-lock-model-same-status.test.mjs` — checks that contract mode reads a
  `--status` equal to the lane's current status as a spec 015 row 19
  identity update. It runs in the default `npm test`; the harness's
  same-status witnesses run the same writes against the real entry points.
- `lane-lock-model-fr18.test.mjs` — checks the model's spec 006 FR-18 repair
  memory in both modes. It runs in the default `npm test`; the harness's FR-18
  repair-memory witnesses run the same cases against the real entry points.
- `lane-lock-model-doctor.test.mjs` — checks how the model's `doctorRepair`
  handles a resync that conflicts with another lane's lock (spec 015 rows 17
  and 13) and a lane whose coverage came back outside a resync, in both
  modes. It runs in the default `npm test`; the harness's doctor resync
  conflict and doctor coverage witnesses run the same cases against the real
  `doctor --repair`.

## Run

```bash
npm run test:formal
```

Environment knobs:

- `BTRAIN_FORMAL=1` — enables the tests (the default suite skips them).
- `BTRAIN_FORMAL_RUNS` — property runs per mode (default 15).
- `BTRAIN_FORMAL_SEED` — reproduce a recorded failure.
- `BTRAIN_FORMAL_TRACE_DIR` — where failing traces are written (default:
  `$TMPDIR/btrain-formal-traces`).

Every failure prints its seed and writes a JSON trace. This satisfies the
FR-6 requirements for trace emission and seed reproducibility. Runs need no
agent or provider credentials.

## Modes and verdicts

| Test | Meaning | Expected today |
| --- | --- | --- |
| contract mode (ledger gated) | Real behavior vs the designated contract; candidate findings are tallied, each divergent lane is adopted so the rest of the sequence stays checked | Must pass; a divergence outside the candidate ledger fails as `validation_mismatch`. No designated drift remains — a reappearance fails |
| candidate findings absent | Asserts the candidate tally is empty | FAILS while ledger candidates 4, 6, 7, 9, 10 (active-status slice), and 11 sit in their spec 015 FR-5 advisory stages (6 and 11 since spec 016 WS3 on 2026-09-08; 4, 7, 9, 10 since WS4 on 2026-09-09): the implementation still accepts those legacy paths with a `transition-advisory` record, contract mode still rejects them, so the tally persists by design until the enforcement lanes land. The formal verdict is `validation_mismatch` and the suite exits non-zero (spec 014 blocks on it). Since 2026-10-13 (entry 13) the idle-lane paths (finding 5, and the idle source of 10 and of reassignment) are enforced and no longer tally. Further retirements require the evidence checks in spec 015 FR-5 |
| implementation mode | Real behavior vs the implementation mirror | Must pass; a failure means a new, unknown divergence |
| closed-chain check | Deterministic close-without-merge chain | Must pass with zero tallies: the chain conforms end to end |
| FR-18 witness | Same-reason repair re-entry | Must pass: the implementation escalates to a human (verified working) |
| FR-18 repair-memory witnesses | Repair entries, clears, a reclaim, and a doctor entry, each closed by a dispose | Must pass: model and implementation agree on every escalation (five cases in both modes, two in implementation mode only) |
| same-status witnesses | `--status X` on a lane already in X, for each modeled status and actor, plus a new-reason `repair-needed` re-write | Must pass: a spec 015 row 19 identity update in both modes; contract mode tallies only a third agent's write (`metadata-actor-unchecked`) |
| repaired-drift witnesses | Close-without-merge, `--final` rejection, unaudited-release rejection | Must pass: normal regression tests since the drift-repair lane |

A contract-mode failure is a fresh `validation_mismatch` verdict in spec 014
terms: a divergence no ledger entry explains. Candidate findings never pass
silently — they fail the dedicated gate test, so `npm run test:formal` exits
non-zero while any exist. An implementation-mode failure is a regression
signal: real behavior moved away from the recorded reality.

## Findings ledger

Repaired designated drift (fixed in the drift-repair lane; each is guarded
by a passing regression witness, and a reappearance fails contract mode as
an unknown divergence):

1. Close-without-merge routes to `repair-needed` instead of terminal
   `resolved` plus lock release (`src/brain_train/pr-flow.mjs`,
   `applyPrStatusToHandoff`).
2. `btrain locks release-lane` drops registry entries with no audited
   override and leaves the handoff locked-file record behind.
3. `handoff resolve --final` from `needs-review` or a PR-flow status
   terminally resolves. Spec 002 requires plain resolve into `ready-for-pr`.

Candidate findings surfaced by harness runs. All are now designated: 6, 8,
and 11 by spec 016 WS3 (2026-09-08), and 4, 5, 7, 9, 10 by WS4 (2026-09-09,
spec 002 resolve/update/claim authority and PR-flow non-terminal outcomes,
spec 005 FR-5 reassignment, spec 006 FR-18 and FR-2, spec 014 rescope/resync
split). The implementation accepts each legacy path with a `transition-advisory`
record during the spec 015 FR-5 advisory stage; contract mode rejects it, so every
label below keeps tallying until the enforcement lanes retire the rows, when
the labels become regressions. The first retirement is entry 13 (2026-10-13):
`resolve-from-idle` is no longer a candidate label, and an idle source no
longer reaches `rescope-authorization` or `reassign-authorization`; a
reappearance of any of the three fails contract mode as an unknown
divergence. Label notes: `pr-outcome-source-status` also covers a
non-terminal outcome on a `changes-requested` reached by a local
`request-changes` (not PR-flow feedback); `rescope-authorization` also covers a
resync by a non-owner (`resync-requires-owner`).

4. Entry 17 rejects non-reviewer approval from `needs-review` (L8).
   The separate L1 advisory still permits a
   lane agent to resolve from PR-flow statuses and terminally release retained
   locks. The designated contract assigns `ready-for-pr` entry to the reviewer
   and terminates PR-flow lanes through merge or closure.
5. `resolveHandoff` resolves an idle, never-claimed lane. When the lane's
   handoff file is absent it also falls back to repo-level state and writes a
   `Previous Handoffs` entry into a newly created lane file using another
   lane's task text (reproduced 2026-09-01). **Enforced 2026-10-13 (entry
   13):** spec 015 L2 is retired; the transition gate rejects a resolve on an
   idle lane before lane/event publication, in lane and single-handoff
   mode. Idle resolve can write `locks.json` before the gate and restores
   its logical contents on rejection. The
   missing-file half was closed by finding 8.
6. When the reviewer (not the owner) moves a lane to `needs-review`,
   `inferPeerReviewer` reassigns the reviewer to the owner. The lane then
   waits for review with reviewer == owner, which breaks owner/reviewer
   separation. **WS3 (2026-09-08):** the reassignment is repaired
   (`inferPeerReviewer` now excludes the owner, not the actor; spec 015
   FR-9) and the non-owner handoff itself is accepted with
   `transition-advisory: L3` until enforcement. Contract mode still rejects
   it (`needs-review-requires-owner`), so the tally persists by design.
7. `patchHandoff` validates the target status name but not the source
   status: `needs-review` from `resolved`, `pr-review` from `in-progress`,
   and direct `ready-to-merge` updates are all accepted. **Enforced
   2026-12-20 (entry 18):** L4's PR-flow target slices are retired, so
   `pr-review` and `ready-to-merge` writes, and manual `ready-for-pr`
   entry, are rejected from every source. Both modes share the rule, so
   `pr-review-from-invalid-status` and `ready-to-merge-requires-clear-bots`
   are no longer candidate labels. L3 also refuses `needs-review` from
   `repair-needed` under FR-29. Clear the repair before requesting review.
   Other unretired sources remain advisory.
8. `patchHandoff` crashes with a raw `ENOENT` (not a `BtrainError`) when the
   lane has never been claimed. **Closed (WS2/WS3):** a missing lane handoff
   file is a `BtrainError` naming the restore step in `patchHandoff`,
   `resolveHandoff`, and `disposeRepair`; `test/core.test.mjs` carries the
   regression test. The harness's `ENOENT` tolerance stays as a guard.
9. `applyPrStatusToHandoff` with an explicit `--pr` applies the non-terminal
   outcomes (`waiting`, `feedback`, `ready-to-merge`) from any lane status,
   so an `in-progress` lane can enter `pr-review` without peer approval.
   The terminal half (merged or closed from a non-PR-flow lane) was repaired
   in PR #33 and is now rejected. **Still advisory on 2026-10-13 (entry 13):**
   this is live usage, not only a harness artifact. Lane j linked PR #100 to
   an `in-progress` lane and polled it straight to `ready-to-merge` on
   2026-10-08 (`transition-advisory: L5` in `.btrain/events/lane-j.jsonl`),
   which is exactly the harness's `pr-outcome-from-invalid-status` case.
   Spec 015 FR-5 forbids merging the enforcement while an L5 event is less
   than 7 days old, so the L5 bound is 2026-10-15T14:25:18.747Z, and retiring it
   removes the shortcut from the workflow (the designated route is
   `needs-review`, peer resolve, `pr create`). The
   `pr-outcome-source-status` tally persists until that decision.
10. Entry 13 enforced the idle source of L6. Entry 17 rejects a scope
    change while in review or PR flow, a non-owner resync and an
    unauthorized scope change bundled with a status update.
11. Before entry 17, `resolveHandoff` could release repair locks before
    a human decision. Spec 014 designates repair
    exit-to-resolved only as a terminal disposition after escalation.
    **WS3 (2026-09-08):** spec 006 FR-29 now owns the rule and both exits
    exist in code: `btrain repair dispose --lane <id> --confirmed-by <human>
    --reason "..."` writes the `repair-disposition` event (only after the
    escalation), and `btrain override grant --action repair-resolve` is
    consumed by the resolve. A plain resolve that meets neither condition is
    rejected by L7 in both modes. The model's
    `dispose` op and the harness's `dispose` command exercise the legal path.

Harness-found implementation defect, repaired 2026-09-30:

12. `patchHandoff` refused a metadata-only update (no `--status`, `--files`,
    `--owner`, or `--reviewer`) on a `resolved` lane. It took the lane's own
    `resolved` status as the next status and hit the guard for `--status
    resolved`, whose fix text (resolve again) is the repeat resolve that
    spec 002 rejects (L14). Spec 015 row 19 allows the update in any status,
    and spec 002 update authority names only its actor. Implementation mode
    found it with `BTRAIN_FORMAL_SEED=-1468514561` (resolve an idle lane,
    then update its metadata), and contract mode with `-154424753` (claim,
    owner abandon resolve by row 6, owner metadata update). The harness had
    scored a roleless reassign as accepted without consulting the model, so
    row 19 was never checked: not in `resolved`, not its lane-agent actor
    (L12), and not the FR-7 canonical actor that the update records.
    Repaired: `patchHandoff` exempts the metadata-only case, read from the
    four flags because a caller can supply `transitionEvent`; `--status
    resolved`, and files or roles on a resolved lane, stay rejected (rows
    16, 17, and 20 have no resolved source). The model's `metadata` op
    transcribes row 19, and a reassign draw with neither role runs as
    `metadata`. `test/handoff-update-resolved.test.mjs`, the row 19
    witnesses here, and the `test/transitions.test.mjs` cross-check fixtures
    guard it. Two differences remain: a metadata update of a resolved lane
    whose registry still holds stale entries releases them, as idle lanes
    already did, although row 19 says locks unchanged (harness runs never
    leave stale entries on an inactive lane); and `LaneLock.tla` has no
    metadata action, so the `lastActor` effect is mirror-only and belongs in
    the `specs/tla/README.md` known-differences list.

Harness-found advisory paths retired, 2026-10-13 (first spec 015 FR-5
enforcement):

13. On a clean `main` (72e51a8) the candidate gate reported
    `pr-outcome-source-status=2, reassign-authorization=5,
    rescope-authorization=6, resolve-from-idle=9` with
    `BTRAIN_FORMAL_SEED=1167269621 BTRAIN_FORMAL_RUNS=15`. Every tallied step
    was one of four cases: `handoff resolve` on an idle lane (L2),
    `handoff update --files` on an idle lane (the idle source of L6),
    `handoff update --owner/--reviewer` on an idle lane (the idle source of
    L10), and a `pr poll` non-terminal outcome with `--pr` on an
    `in-progress` lane (L5). Across six random seeds the three idle cases
    were 99 of 118 tallies. The model matched the designated prose in all
    four: spec 002 (Resolve, update, and claim authority) rejects resolving
    an idle lane and an explicit `--pr` outside the PR flow; spec 014
    defines a rescope on an active lane; spec 005 FR-5 reassigns only
    `in-progress`, `needs-review`, or `changes-requested` lanes. So the
    implementation violated the contract, inside its advisory window, and
    the fix is the FR-5 second step. FR-5 quiescence was checked against the
    workflow event logs of every registry entry, including disabled repos
    and registered test fixtures. The complete audit command below scanned
    52 entries, 43 with event directories. Of these, 20 are project
    checkouts, 13 with event directories; the other 32 are temporary test
    registrations. No idle-source L6 or L10 event exists. One L2 event was
    emitted by a registered test fixture at 2026-10-13T19:15:31.714Z. The
    former FR-5 rule held this PR for a fresh audit on October 20. Do not omit that event
    merely because it came from a test. No L2 event appears in the project
    checkouts. L5 last appeared in kitchen_vision on 2026-10-08 and stays
    advisory. The original two-repository audit and its dates were
    incomplete. Repaired in the transition
    gate rather than in `core.mjs`: `transitions.mjs` rows carry an
    `enforced` field (L2 `"$all"`; L6 and L10 `["idle"]`), `applyTransition`
    throws a `TransitionRejection` (BtrainError's what/why/fix shape, naming
    the row and the claim command) for a retired match, and each entry point
    runs the gate before publishing lane state (`resolveHandoff` inside
    `releaseLocks`'s publish callback, which can create `locks.json` before
    the gate runs but rolls the registry back on a throw; `patchHandoff` before its inactive-lane release branch; the
    doctor resync only on active lanes). The mirror rejects the three in
    both modes with reasons outside the candidate map (`resolve-from-idle`,
    `rescope-from-idle`, `reassign-from-idle`), so a reappearance is an
    unknown divergence. `test/handoff-idle-lane.test.mjs` (real entry
    points and the CLI), `test/formal/lane-lock-model-idle.test.mjs`, the
    idle-lane witnesses here, and `test/transitions.test.mjs` guard it;
    `test/core.test.mjs`'s L2 witness now asserts the rejection. The
    candidate gate still failed at the time of this audit. The table below
    preserves the historical event dates and former bounds. Use entry 16
    and spec 015 FR-5 for current merge requirements. L7, L9, L13 and L15
    had no recorded events. L4 and L8 saw over twenty uses each in October,
    so retirement required a workflow decision as well as a
    harness fix. Follow-up: `TransitionRejection` is a separate class
    because `transitions.mjs` is a leaf module and `BtrainError` lives in
    `core.mjs`; once `core.mjs` is free, move `BtrainError` to a leaf module
    and derive `TransitionRejection` from it so `instanceof BtrainError`
    covers gate rejections too. Two compatibility gaps remain: a blank
    Status line can bypass `legacyRowEnforced` because the core passes an
    empty status, and an idle update that bundles `--status in-progress`
    with `--owner` now rejects the idle L10 reassignment. Use `handoff claim`
    for that operation. The blank-status normalization needs a separate
    core.mjs fix and regression test.


Complete registry audit, 2026-10-13 (UTC; re-run immediately before merge):

| Row | Last event (UTC) | Seven-day bound (UTC) | Source |
| --- | --- | --- | --- |
| L1 | 2026-10-09T03:21:19.441Z | 2026-10-16T03:21:19.441Z | kitchen_vision |
| L2 | 2026-10-13T19:15:31.714Z | 2026-10-20T19:15:31.714Z | registered test fixture |
| L3 | 2026-10-09T19:12:42.760Z | 2026-10-16T19:12:42.760Z | kitchen_vision |
| L4 | 2026-10-13T17:08:06.665Z | 2026-10-20T17:08:06.665Z | zo_cal |
| L5 | 2026-10-08T14:25:18.747Z | 2026-10-15T14:25:18.747Z | kitchen_vision |
| L6 | 2026-10-10T03:34:35.716Z | 2026-10-17T03:34:35.716Z | ai_sales (no idle source) |
| L8 | 2026-10-13T20:06:14.429Z | 2026-10-20T20:06:14.429Z | btrain |
| L10 | 2026-10-13T20:19:54.268Z | 2026-10-20T20:19:54.268Z | btrain (no idle source) |
| L11 | 2026-10-08T21:35:39.357Z | 2026-10-15T21:35:39.357Z | kitchen_vision |
| L12 | 2026-10-09T01:37:05.757Z | 2026-10-16T01:37:05.757Z | kitchen_vision |
| L14 | 2026-10-10T04:17:13.765Z | 2026-10-17T04:17:13.765Z | ai_sales |

Registry cleanup, 2026-10-14 (lane c): the 33 temporary registrations,
throwaway repositories that unisolated scratch `btrain init` runs had added,
were removed from `~/.btrain/repos.json` after a backup
(`~/.btrain/repos.json.bak-2026-10-14-before-temp-prune`). Their advisory
events are preserved in `~/.btrain/audit/pruned-temp-registrations-2026-10-14.json`.
That snapshot holds exactly one advisory event, the L2 fixture event at
2026-10-13T19:15:31.714Z above, so the bound for this PR is unchanged. The
command below reads every snapshot in `~/.btrain/audit/` as well as the
registry, so the pruned evidence keeps counting.

The missing registered checkout (`btrain-g-red-team-5VPmpf`) is explained,
not silently dropped. It was the Codex reviewer's red-team test of this PR's
own gate code. That test asserted that the idle resolve, `--files`, and
`--owner` paths each exit 1 with "is idle", and a rejected write records no
workflow event, so the checkout could not have held an L2 or idle-source
L6/L10 event. The re-audit on 2026-10-14 (54 registrations, 43 with event
directories) found no newer L2 event and still no idle-source L6 or L10
event. It also checked the `role-advisory` field and blank or `Idle`
statuses. Rows this PR does not retire have moved since the table above: L4
last 2026-10-13T23:15:41.026Z, L10 2026-10-14T01:43:51.039Z (a pr-review
reassign, not idle), and L11 2026-10-13T23:16:31.297Z. The 2026-10-20 audit
refreshes the table. FR-5 measures the whole row. At the time, the active L10 event moved the
bound to 2026-10-21T01:43:51.039Z.

#### 2026-11-24 audit reconciliation

The audit found 37 registrations, 17 live event directories, and one
preserved advisory event. It reported 12 gaps from deleted checkouts. The
archived Cursor transcript `98425aca-e4d2-43ce-b5c9-ee3835e2cc28` accounts for
11 of them. Three full runs of `cursor-runner-red-team.test.mjs` registered
two, three, and three fixtures. Three filtered runs registered one fixture
each. The counts and order match the 11 consecutive registrations with the
`btrain-cursor-rt-` prefix, from 15:43:18Z through 15:44:24Z. In these
fixtures, btrain ran `init`, `handoff claim`, and `loop --dry-run` only.
The test set review states directly in fixture files for dry-run checks.
None of those operations could emit an advisory for a row in this PR. The
twelfth gap is the lane g reviewer fixture. Its preserved snapshot and the
2026-10-14 review record identify the three rejected writes described above.

| Row | Latest recorded advisory (UTC) | Seven-day bound (UTC) |
| --- | --- | --- |
| L2 | 2026-10-13 19:15:31 | 2026-10-20 19:15:31 |
| L3 | 2026-11-24 17:02:12 | 2026-12-01 17:02:12 |
| L5 | 2026-10-08 14:25:18 | 2026-10-15 14:25:18 |
| L6 | 2026-11-24 16:18:38 | 2026-12-01 16:18:38 |
| L10 | 2026-11-24 16:50:33 | 2026-12-01 16:50:33 |

Under the former policy, FR-5 measured advisory events for the entire row. The latest idle L6 event
was 2026-10-16 at 02:32:27Z. No idle L10 advisory was found. The recent
active L6 and L10 events blocked enforcement of their idle slices at that time.
Run a fresh audit before requesting merge review.

With seed `1167269621` and 15 runs, the contract harness reported two L3
events where a non-owner entered `needs-review` from `in-progress`, and two
L5 events where PR polling applied a non-terminal outcome to an
`in-progress` lane without a recorded PR. They are distinct from the L4
direct PR-link shortcut. After enforcement of these two in-progress paths, the same run passed all
98 tests with no candidate findings. Other L3 and L5 source states stay in
advisory mode. Other seeds can still surface those or other legacy paths.

Run from the root of the candidate checkout. This command reads the registry, the pruned-evidence
snapshots, and event logs only. It includes disabled repositories and test
registrations. Missing event directories have no events to inspect; missing
checkouts or malformed logs are explicit gaps and cannot establish
coverage unless the ledger explains them. This local inventory check compares
the multiset of applicable events (including their source) and the exact gaps
with the evidence investigated in entries 16 and 17. A mismatch exits 1. Examine
changed records, update the dispositions and tests, and submit a new digest
for review. Never copy a digest simply to clear a mismatch. A match alone
does not authorize a merge. See spec 015 FR-5 for the independent checks.
Earlier ledger dates and waiting periods are historical only.

```sh
node --input-type=module <<'JS'
import { blocksAuthorityRollout } from "./src/brain_train/transitions.mjs"
import { createHash } from "node:crypto"
const reviewed = "c85adb38eac3147c806735e7ebc22833a3346b408c286dbd21848738b81a0a69"
const evidence = []
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex")
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
const known = new Set(["idle", "in-progress", "needs-review", "changes-requested", "repair-needed", "ready-for-pr", "pr-review", "ready-to-merge", "resolved"])
const prFlow = new Set(["ready-for-pr", "pr-review", "ready-to-merge"])
const home = process.env.BRAIN_TRAIN_HOME || path.join(os.homedir(), ".btrain")
const { repos } = JSON.parse(fs.readFileSync(path.join(home, "repos.json"), "utf8"))
const rows = {}, gaps = [], authority = {}
let withEvents = 0, snapshotEvents = 0
const tally = (event, repository) => {
  if (!event || typeof event !== "object" || Array.isArray(event)) {
    gaps.push(`Malformed event: ${repository}`)
    return
  }
  const ids = new Set([event.details?.["transition-advisory"], event.details?.["role-advisory"]].filter(Boolean))
  for (const id of ids) {
    if (typeof event.recordedAt !== "string" || !Number.isFinite(Date.parse(event.recordedAt))) {
      gaps.push(`Advisory ${id} has no valid timestamp: ${repository}`)
      continue
    }
    const row = rows[id] ??= { count: 0, idle: 0, last: "", lastIdle: "", repository: "" }
    row.count += 1
    const extra = ["L6", "L7", "L8", "L11", "L12"].includes(id)
      || (id === "L5" && ["in-progress", "needs-review"].includes(event.before?.status))
      || (id === "L4" && (prFlow.has(event.after?.status) || !known.has(event.after?.status)))
      || (id === "L5" && !known.has(event.before?.status))
    if (extra || ["L3", "L4", "L10"].includes(id)) {
      const gate = authority[id] ??= { count: 0, latest: null }
      if (extra || blocksAuthorityRollout(id, event)) {
        evidence.push(hash([repository, id, event]))
        gate.count++
        const time = Date.parse(event.recordedAt)
        if (!gate.latest || time > Date.parse(gate.latest)) {
          gate.latest = new Date(time).toISOString()
        }
      }
    }
    if (String(event.before?.status ?? "").trim().toLowerCase() === "idle") {
      row.idle += 1
      if (event.recordedAt > row.lastIdle) row.lastIdle = event.recordedAt
    }
    if (event.recordedAt > row.last) {
      row.last = event.recordedAt
      row.repository = repository
    }
  }
}
for (const repo of repos) {
  if (!fs.existsSync(repo.path)) { gaps.push(`Missing checkout: ${repo.path}`); continue }
  const dir = path.join(repo.path, ".btrain", "events")
  if (!fs.existsSync(dir)) continue
  withEvents += 1
  for (const file of fs.readdirSync(dir).filter(file => file.endsWith(".jsonl"))) {
    for (const line of fs.readFileSync(path.join(dir, file), "utf8").split("\n").filter(Boolean)) {
      let event
      try { event = JSON.parse(line) } catch { gaps.push(`Malformed event: ${dir}/${file}`); continue }
      tally(event, repo.path)
    }
  }
}
// Pruned registrations keep counting through their evidence snapshots.
const auditDir = path.join(home, "audit")
for (const file of fs.existsSync(auditDir) ? fs.readdirSync(auditDir).filter(file => file.endsWith(".json")) : []) {
  const snapshot = JSON.parse(fs.readFileSync(path.join(auditDir, file), "utf8"))
  for (const { entry, advisoryEvents = [], gaps: entryGaps = [] } of snapshot.entries || []) {
    for (const { event } of advisoryEvents) { tally(event, `${entry.path} (pruned; ${file})`); snapshotEvents += 1 }
    for (const gap of entryGaps) gaps.push(`Pruned ${entry.path}: ${gap}`)
  }
}
const digest = hash([evidence.sort(), gaps.slice().sort()])
console.log(JSON.stringify({ registered: repos.length, withEvents, snapshotEvents, rows, authority, gaps, digest }, null, 2))
if (digest !== reviewed) process.exitCode = 1
JS
```

14. Spec 023 WS3 (T012, T014 in part): L9 and L15 retired, 2026-11-25.
    The audit command above, run at 2026-11-25T08:50:57Z, found 37
    registrations, 17 with event directories, and one preserved snapshot
    event. Its 12 gaps are the 11 `btrain-cursor-rt-` fixtures and the lane
    g reviewer fixture that the 2026-11-24 reconciliation explains.

    | Row | Advisory events | Latest (UTC) | Seven-day bound (UTC) | Repository |
    | --- | --- | --- | --- | --- |
    | L4 | 212 | 2026-11-25 07:05:01 | 2026-12-02 07:05:01 | btrain |
    | L8 | 225 | 2026-11-22 03:47:36 | 2026-11-29 03:47:36 | ai_sales |
    | L9 | 0 | none | none | none |
    | L15 | 0 | none | none | none |

    L9 and L15 have no advisory event in any registered repository, so FR-5
    quiescence holds and both rows are enforced as whole rows
    (`enforced: "$all"`). `applyTransition` refuses the reviewer's approval
    of a lane whose coverage a force-release suspended, naming the owner's
    resync, and `acquireLocks` rolls the approval's re-acquire back. It
    refuses a request for changes with no recorded reviewer or no verified
    actor. The mirror rejects the first as `approve-uncovered-lane` in both
    modes; its request-changes already required the recorded reviewer.

    Under the former rule, L8 awaited its bound and L4 was measured as a
    whole row. The latest events then were owners moving
    `pr-review` or `ready-to-merge` lanes to `changes-requested` with
    `handoff update --status` to address bot feedback. Each move reset the former clock. `btrain pr poll --apply` records bot feedback
    through row 9 and writes no L4 event. Run a fresh audit before merging
    either retirement.

    Later on 2026-11-25, an L4 event restarted the window. At
    2026-11-25T15:26:03.628Z, lane f moved from `ready-for-pr` to
    `in-progress` with `handoff update --status`. The lane's PR (spec 025
    T016) was approved on a branch stacked on PR #124. Then #124 was
    squash-merged, so the branch was rebuilt on main, and the merge rule
    needs a new approval at the new head. No designated row leads from
    `ready-for-pr` back to review, so the re-review was recorded as L4 by
    decision. It is not routed around. The old rule moved the bound to December 2.

15. Repeat resolve, 2026-12-14. The 17:04 UTC FR-5 audit covered all 25
    registrations, 16 event directories and one preserved advisory event.
    The other nine registrations had no event directory. The 11 archived
    gaps are the lane-g red-team fixture and ten deleted Cursor runner
    fixtures from the November reconciliation above. None performed a
    repeat resolve. No additional gaps were reported. The advisory period
    exceeded 14 days and the last L14 event was over seven days old.

    | Row | Events | Latest event (UTC) | Seven-day bound (UTC) |
    | --- | ---: | --- | --- |
    | L14 | 37 | 2026-11-19T03:50:04.696Z | 2026-11-26T03:50:04.696Z |

    Use `handoff update` for a note on a resolved lane. A second resolve
    now fails without changing events or locks. Re-run the registry audit
    before merge. L3, L4 and L10 remain subject to their own audit.

16. **Authority rollout under FR-5, 2026-12-20.** The local inventory
    covered 25 registrations, 16 event directories and one preserved advisory.
    It includes the 11 documented gaps from entry 15 (ten deleted Cursor
    fixtures and one missing reviewer fixture). These cannot prove an
    absence of violations. The expanded entry 17 digest binds those exact gap reports
    and all 127 applicable records to the following dispositions. Review the
    raw totals separately. Ordinary authorized work does not reset the audit.

    | Row | Records | Finding and supported path |
    | --- | ---: | --- |
    | L3 | 2 | Reviewers sent the owner's work to review. Require the owner to submit it. The other 36 in-scope requests were verified owner actions. |
    | L4 | 53 | 29 reviewers and 24 other actors linked or reused a PR without proof of delegation. Require the owner or an explicit permitted delegate and the existing local-review checks. |
    | L4 | 1 | The owner resumed a repair without proof of repair authority. Require the recorded repair owner to clear it. |
    | L10 | 50 | On linked PRs, 16 owner changes, 31 reviewer changes (including zo_cal PR 19) and 3 other role writes lacked a valid exception. Freeze roles and use ordinary re-review with the assigned peer. |
    | L10 | 5 | A new PR link accompanied role flags. Complete role changes before linking through the PR flow. |
    | L10 | 4 | Unlinked changes from ready-for-pr fall outside row 20. Return to an eligible work state before changing roles. |
    | L10 | 1 | An unlinked role repeat included a prior author as reviewer. Select an independent reviewer. |
    | L10 | 11 | Unlinked writes lacked proof of authority or reviewer eligibility. Reissue through row 20 with a verified actor and eligible reviewer. |

    The remaining 35 of 106 L10 records were proven linked repeats.
    `test/transitions.test.mjs` covers historical evidence, actor checks and
    inventory changes. `test/core.test.mjs` checks row 20 publication and
    author history. `test/local-review-gate.test.mjs` covers linked re-review,
    delegated linkage and stale writes. Run the regression suite, verify
    rollback and obtain independent review before merging. Preserve any
    formal advisory differences for reviewer disposition.

    Seed `1812621964` exposed an omitted owner check in implementation
    mode. A plain resolve from `ready-to-merge` runs `requirePrOwner`
    even without a linked PR. The harness checks both paths for the
    reviewer and a third agent. It never supplies `--allow-merge`.
    Contract mode retains its stricter PR termination rule.

    The generated commands model ordinary PR links only. They never
    request `--allow-pr`. The delegate exception for initial linkage is
    exercised separately by `test/cli-internal-options.test.mjs` and
    `test/transitions.test.mjs`. Extend the mirror before generating that
    flag or the owner-only predicate will report a false divergence.

    Both modes preserve the recorded reviewer on an implicit re-review,
    including after a roster case change or removal. A missing or invalid
    reviewer that requires replacement must pass the role gate. An absent
    repair owner can still cause the loop to nominate the lane owner, but
    that nomination cannot authorize a repair clear. The L4 repair check
    covers the exit to `in-progress` only. The separate L3 transition from
    repair to `needs-review` remained advisory until entry 18.
    Neither a manual role flag nor `assignBackupReviewer` may reassign that
    linked lane. Outage evidence and fallback retain their own gates.
    A link update without an explicit PR number can reuse an existing
    number without rechecking the local approval fold in that write.
    The later request and clearance checks still require current approval.

    Keep counting historical `role-advisory` records from earlier builds.
    The draft rejects all L10 violations before publishing an event, so
    the role warning branches in both paths of `patchHandoff` are dormant.
    Remove them together with the function span update in the separately
    maintained decomposition inventory. Explicit role flags still select
    reassignment except for the linked owner review repeat in FR-5.
    Row 19 covers status identity without role flags.

17. **Merged.** `transitions.mjs` carries each retirement below as
    `enforced`. Reject manual merge readiness
    (L4) and nonterminal PR poll outcomes (L5) from `in-progress` and
    `needs-review`. Enforce file scope and owner
    resync authority on active lanes (L6), configured reviewer approval
    (L8), human-authorized repair closure (L7), lane-agent abandonment of unlinked work (L11) and metadata by
    recorded lane agents only (L12). Claim an idle lane before editing it. An explicit status
    change cannot carry a file scope change past row 16. A CLI name does
    not authorize a system repair. The earlier L6 and L8 advisory entries
    describe historical behavior.

    Repeat the inventory above. The entry 17 digest includes the entry 16
    records plus these additional dispositions, with the same 11 known gaps.
    Require fresh independent review of this scope, tests and rollback.

    | Row | Count | Disposition |
    | --- | ---: | --- |
    | L4 | 0 | No manual transition to merge readiness from either targeted source. Require clear bot results. |
    | L5 | 2 | Both early polls need local approval and PR linkage before polling. |
    | L6 | 60 | 23 owner updates in work states can rescope. For the other 37 require an owner resync of recorded paths or return to a work state for a scope change. Verify repair authority separately. |
    | L7 | 0 | Keep the repair decision or audited override requirement. |
    | L8 | 258 | 191 recorded reviewers require configuration checks. Reject 39 owner and 28 other actor approvals. Route to the assigned configured reviewer. |
    | L11 | 13 | 12 lane actors can close unlinked work. Reject the outside actor and require a lane agent. |
    | L12 | 40 | 29 owner updates retain metadata access. Reject the 11 other writes and require a lane agent. Claim an idle lane first. |

18. **PR entry authority under FR-5, 2026-12-20 (spec 023 WS3, T013 and
    T015).** L4's three PR-flow target slices are retired: no
    `handoff update --status` enters `ready-for-pr`, `pr-review` or
    `ready-to-merge`. Rows 7, 12 and 21, `btrain pr create` and
    `btrain pr poll --apply` keep every designated entry, and the explicit
    `--allow-pr` delegate link stays an L4 advisory. The `extra` condition
    above now binds every L4 record whose target is a PR-flow status or
    unknown, which supersedes entry 17's narrower merge-readiness slice.

    The inventory ran on the same 25 registrations, 16 event directories and
    one preserved advisory as entries 15 to 17, with the same 11 documented
    gaps (ten deleted Cursor fixtures and one missing reviewer fixture).
    It counted 98 relevant L4 records, 96 of them with a PR-flow or unknown
    target, and produced digest
    `c85adb38eac3147c806735e7ebc22833a3346b408c286dbd21848738b81a0a69`.

    | Row | Records | Finding and supported path |
    | --- | ---: | --- |
    | L4 | 1 | A historical AI Sales lane owner resumed work from repair without being its recorded repair owner. Entry 16 already requires the repair owner, system or authorized override for row 14. |
    | L4 | 1 | Seed 1060033892 exposed a direct repair exit to review. One historical AI Sales owner update used it. L3 now refuses this source for every actor. The repair owner clears to `in-progress` under row 14 before the owner requests review under row 2. Audit these exits under L4, their historical event label. |
    | L4 | 96 | Manual writes into the PR flow, or into an unrecorded target. Reach `ready-for-pr` through the reviewer's `btrain handoff resolve` or the evidenced outage fallback (row 21), link the PR with `btrain pr create` (row 7), return after bot feedback with `handoff update --status pr-review` (row 12), and let `btrain pr poll --apply` record merge readiness. |
    | L4 | 0 | No remaining manual merge readiness from `in-progress` or `needs-review`, the entry 17 slice. |

    `test/transitions.test.mjs` covers every source, target and actor of the
    retired slices and the preserved rows 7, 12, 19 and 21.
    `test/core.test.mjs`, `test/cli-internal-options.test.mjs` and
    `test/local-review-gate.test.mjs` cover the CLI refusals and the
    delegate link. `test/formal/lane-lock-model.mjs` shares the rule between
    both modes, so the PR-entry reasons are no longer candidate findings.
    Roll back atomically to release `7e987af`, not by editing L4's record in
    place. The `targets` slice replaced entry 17's `in-progress` and
    `needs-review` source slices, which it subsumes, so dropping `targets`
    alone would leave premature merge readiness accepted from both of those
    sources. The contract mirror moved with it — `lane-lock-model.mjs` now
    shares the PR-entry rule between its two modes, and the harness fixtures
    seed the snapshots the retired writes used to produce — so a revert of
    `transitions.mjs` by itself desynchronizes the model and the tests. Take
    `transitions.mjs`, `core.mjs`, the mirror, the fixtures and this ledger
    entry back together.

    The round trip was verified candidate to `7e987af` and back on an
    archived overflow lane and a repair lane: both lanes kept their locks and
    both event-log prefixes were preserved in each direction. Run the
    regression suite, verify the rollback and obtain independent review
    before merging.

Recovery checks for entries 16 and 17

- For a legacy repair with a recorded lane owner and no repair owner, a
  direct resume fails. A lane agent may repeat the repair status with
  `btrain handoff update --lane <id> --status repair-needed`. Check the
  recorded repair owner using `btrain handoff --lane <id>`. That actor
  can resume work after repair. The CLI regression in the repair routing
  suite checks outsider refusal, state retention and the two-step recovery.
- A linked PR keeps its reviewer. For an unavailable runner the same
  assigned reviewer can use another supported client with the correct
  model and lab. Restore the original collaborator if removed. When
  no assigned reviewer can act, escalate to the operator under 023 FR-7.
  A transfer to a different identity remains inactive until the separate
  005 proposal is implemented. An outage grant requires its own evidence.
  Never repurpose a reviewer identity to clear this check.
- The L10 audit accepts only a linked, unchanged role repeat in the
  re-review exception. Unlinked role changes must independently satisfy
  the ordinary reassignment checks.

Mirror maintenance: after PR #33 the implementation mirror still accepted
terminal PR outcomes from any status, so implementation mode reported a
`validation_mismatch` that was a stale double, not a regression. Fixed on
2026-09-01; implementation mode is a regression signal again.

Mirror maintenance, 2026-10-01: the implementation mirror's `update` set the
status and returned before the FR-18 bookkeeping. After a same-reason repair
re-entry it still expected no escalation, so it rejected the disposition
(`dispose-requires-escalation`) that `disposeRepair` accepts. Random seeds
rarely draw that sequence; a review of the model found it. The mirror now
records each `repair-needed` entry the way `resolveRepairAssignment` counts
it, in `update` and in `doctorRepair`. An entry comes from another status. It
escalates when an earlier entry since the last claim had the same reason, and
a write while the lane is already `repair-needed` keeps the recorded
escalation. An entry also voids an earlier repair's disposition, because
`hasRepairDisposition` reads only dispositions recorded after the latest
entry. The FR-18 repair-memory witnesses and `lane-lock-model-fr18.test.mjs`
guard it.

Contract maintenance, 2026-10-06: contract-mode `update` treated a `--status`
equal to the lane's current status as a transition. `classifyTransitionEvent`
records the write as `handoff update --metadata` (spec 015 row 19, or L12 for
an agent outside the lane). So a same-reason `repair-needed` re-write tallied
`repair-escalation-missing`, a label this ledger did not list at the time. A
new-reason re-write moved the repair owner to the most recent actor before it,
so when that actor was not the FR-7 repair owner (after an entry by the
reviewer or a third agent, say), contract mode failed with a false
`validation_mismatch` (repair owner diverged), and random seeds can draw that
sequence. Same-status `needs-review`, `pr-review`, and `ready-to-merge`
writes, and the reviewer's `in-progress` write, tallied `update-source-status`
or `update-actor-unchecked`. Brian Faris designated the row 19 reading on
2026-10-06 over L4 (a literal reading of row 13's CLI source, which excludes
`repair-needed`), in line with spec 015's note that identity updates (same
status) stay accepted. Spec 002's Resolve, update, and claim authority records
it. `LaneLock.tla` has no metadata or same-status action, so the write is a
stutter step there and only its pin was refreshed. Contract-mode `update` now
routes the write through `metadata`. A lane agent's write keeps the status,
the locks, and the repair records (owner, escalation, attempts), and records a
supplied reason code and PR number, as `patchHandoff` does. Another agent's
write maps to `metadata-actor-unchecked`. The implementation mirror already
agreed on every compared field. It still moves the repair owner on a re-write,
which `patchHandoff` keeps, but implementation mode never reads or compares
the repair owner. The same-status witnesses, the FR-18 repair-memory
witnesses, `lane-lock-model-same-status.test.mjs`, and the
`test/transitions.test.mjs` cross-check fixtures guard it.

Verified working (positive witnesses): spec 006 FR-18 same-reason repair
re-entry escalates to a human (`repairEscalation: "human"`, attempts
counted).

Observed during this lane's own workflow (not harness-derived): the pre-push
guard blocks all pushes while any lane is `in-progress`, including pushes
that only carry another lane's reviewed work.

## Known gaps

- Spec 015 Q4 (Option A), designated in spec 006 FR-18 on 2026-09-09: a
  fresh claim resets the FR-18 repair count and `RepairClear` does not. The
  implementation counts only entries after the most recent claim
  (`countRepairEntries` via `eventsSinceLastClaim`) and the mirror resets
  `repairReasonsSeen` on claim. The FR-18 repair-memory witnesses compare
  the reset through a closing dispose; `test/core.test.mjs` carries the
  production-level reclaim regression (the harness does not compare
  attempt-counting internals).
- The override exit from `repair-needed` (spec 006 FR-29, `repair-resolve`
  override) is not generated by the harness: throwaway repos grant no
  overrides. `test/core.test.mjs` covers it end to end.
- Repeat resolve (spec 015 L14): spec 002 resolve authority rejects resolving
  a `resolved` lane again, and `LaneLock.tla` has no resolve action from
  `resolved`. Contract mode rejects it for every actor
  (`resolve-from-resolved`). Both modes now require rejection. The December 14
  FR-5 audit found the last L14 event on November 19 at 03:50 UTC across
  25 registrations and the preserved snapshots. The seven-day bound expired
  November 26. The historical checkout gaps are described above.
- Reassignment (spec 015 row 20, Q8) now requires the same role, source,
  linkage, distinctness and author-history checks in both modes. See
  `test/core.test.mjs` for status updates bundled with role changes.
- The status-update checks reject non-owner handoff and re-handoff, a
  non-owner resuming work after changes, a repair clear by someone other
  than the responsible actor, and (entry 18) every status update that would
  enter the PR flow outside rows 7, 12 and 21. Identity updates remain
  row 19, and the `--allow-pr` delegate link remains the one accepted L4
  entry. Other L4 advisories retain their own evidence checks.
- **Merge prerequisite** Repeat the entry 16 inventory check and verify all
  spec 015 FR-5 evidence on the proposed head before merging.
  To check the original failing seed for regressions, expect no candidates from
  `BTRAIN_FORMAL_SEED=1060033892 BTRAIN_FORMAL_RUNS=15 npm run test:formal`.
- Metadata-only updates (spec 015 row 19) are generated as `metadata` (a
  reassign draw with neither role). L12 (entry 17) rejects metadata edits by a
  non-lane agent. An idle lane has no lane agent, so claim it before
  editing a note or repeating its status. On a
  `needs-review` lane the implementation reruns the needs-review gate
  (reviewer context and reviewable diff), which row 19 does not name; the
  throwaway repos have no git history, so the diff half always passes and
  the harness cannot see a rejection.
- Doctor resync (spec 015 row 17, Q2) runs as deterministic witnesses in
  both modes: the harness drops a lane's registry entry (`dropRegistry`) and
  runs the real `doctor --repair` (`doctorRepair`); the model restores
  coverage in the three permitted statuses and enters repair-needed
  elsewhere. Status and metadata updates on an uncovered lane are not
  generated: the implementation rejects them as a lock-state mismatch until
  a resync restores coverage (only request-changes and peer resolve
  re-acquire), while the contract rows name no coverage guard for them, an
  undesignated difference for a later lane. Row 17's guard also requires
  that no other lane holds a lock that overlaps the recorded set. When one
  does, the real resync fails (the doctor catches the `acquireLocks`
  conflict), the integrity check finds an active lane with no locks, and the
  doctor writes repair-needed with `lock-mismatch` (row 13). From
  in-progress or changes-requested that is an FR-18 entry; on a lane already
  repair-needed it is a re-write, not an entry, that keeps the repair owner
  and disposition and changes the reason code. Until 2026-10-06 the
  model skipped the conflicting lane; the doctor resync conflict witnesses
  and `lane-lock-model-doctor.test.mjs` guard the fall-through. A failed
  resync of a lane already repair-needed is guardian intervention that still
  cannot restore a healthy state, so spec 006 FR-18 escalates it to a human
  (designated 2026-10-07; row 13 has the watchdog re-write compute the
  escalation). Contract mode expects that escalation. The implementation
  keeps the recorded escalation on the re-write, so the mirror does too and
  contract mode tallies `repair-escalation-missing`, which persists like the
  other candidate labels until the runtime escalates. Like the real doctor,
  the model reads coverage from the registry: it resyncs a lane in one of
  the three permitted statuses whose registry entries differ from a
  non-empty recorded set that overlaps no other lane's lock, and otherwise
  repairs an active lane only when it holds no registry entry. Until 2026-10-07 it read coverage loss
  from its `uncovered` flag, which a re-acquire (implementation-mode
  request-changes and peer resolve) or a contract-mode rescope to a new set
  leaves set, so a later doctor run sent a covered review or PR-flow lane to
  repair-needed that the real doctor leaves alone. The doctor coverage
  witnesses and `lane-lock-model-doctor.test.mjs` guard the registry read.
- PR-flow `changes-requested` provenance: the implementation reads the
  workflow event that entered `changes-requested` (`details.transitionEvent
  === "pr-poll"`); the mirror tracks the same fact as `prFeedbackEntered`,
  set by `prOutcome` feedback and cleared by any other status change,
  including a local `requestChanges`. A forged `pr-review-feedback` reason
  code from the CLI is covered by `test/core.test.mjs` (the shortcut then
  records L4); the harness never forges it.
- Metadata-only updates of a `needs-review` lane (spec 015 row 19, decided
  2026-09-30) skip row 2's reviewable-diff, code-simplifier, and cgraph
  checks. They re-check reviewer-context completeness only when they edit a
  context field or `--base`. The harness observes neither half: its metadata
  updates send only `--next`, and its repos are plain directories without
  cgraph, so the diff check never had a base to resolve even before the
  change. `test/handoff-update-needs-review-metadata.test.mjs` covers the
  rule with a real repository whose lane diff lives only on a worktree branch.

- Crash-window injection (partial failure between the lock-registry write
  and the handoff write) is not exercised yet.
- Concurrent interleavings are not exercised; runs are sequential.
- The FR-18 comparison checks escalation presence on same-reason re-entry,
  and the FR-7 comparison checks the assigned repair owner (most recent
  canonical actor before the repair). The implementation's attempt-counting
  internals are not designated and not compared.
- Spec 002 (Resolve, update, and claim authority) records the same-status
  reading, and spec 015's ledger note #7 points to it, but spec 015 row 19's
  event cell still reads `handoff update` without `--status`, `--files`,
  `--owner`, or `--reviewer`. Lane h edits that row, so the cell's wording
  waits for it.
- Traces are harness-internal JSON. Exporting them for TLC trace validation
  against `specs/tla/LaneLock.tla` is future work (`specs/tla/README.md`).
