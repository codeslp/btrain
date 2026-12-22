---
name: pre-handoff
description: Run a CLI-only quality gate immediately before any `btrain handoff update --status needs-review`. Use it whenever a lane is about to move to review, especially after docs-only work, multi-file changes, or rushed fixes, to catch placeholder reviewer context, empty diffs, skipped verification, missing simplification passes, and missing risk-based context receipts.
---

# Pre-Handoff

Use this skill immediately before `btrain handoff update --status needs-review`.

## Goal

Block bad review handoffs before they reach the reviewer.

## Workflow

1. Run `btrain handoff` and confirm the lane is yours, `in-progress` or `changes-requested` (the owner hands either one to `needs-review`), and the locked files match the work you actually did.
2. If needed, run `btrain locks` or `btrain status` to confirm lane and lock state. Do not read `HANDOFF_*.md` directly.
3. Check the locked-file diff that `needs-review` reviews, the committed change plus any uncommitted edits: `git diff <Base>...HEAD -- <locked files>` and `git diff -- <locked files>`. If both are empty, whitespace-only, or superseded by a priority change, do not hand it off. Mark it stale or keep working.
4. **Context receipt gate** — classify the lane with `context-scout`:
   **Local receipt first** · When the repo's `context_scout` feature is on and you hold a lane, run
   `btrain review context --lane <id> --local` and reuse what still applies. When the `unblocked`
   feature is off (`btrain features list`), do not call, install or enable its helper. Continue with
   local sources and record what they cannot answer as a context gap.

   - For `none`, record in `--preflight` why current local evidence fully answers the task.
   - For `targeted` or `deep`, confirm the receipt names questions, cited sources,
     constraints, gaps, and durable writeback. Reuse claim-time `--unblocked-context` when it
     is still sufficient; otherwise run `btrain review context --lane <id>` or the helper.
   - Turn relevant prior PRs/issues into `--review-ask` bullets. Fold cited rationale into
     `--why` and record `_skipped`, timeouts, or missing authentication with `--gap`.
   - Block when the tier requires context but there is neither a receipt nor an explicit
     skip/gap. Provider availability itself remains a soft gate.
5. **Native advisory evidence** — inspect the planning hint in `btrain handoff --lane <id>`.
   When the repository opts into native advisory checks, run this sequence. It is the same
   sequence `speckit-formal` gives, so writer and reviewer use the same commands:
   1. Operator, once, in an unscoped session: `btrain formal doctor`.
   2. Writer, on the final commit: `final=$(git rev-parse HEAD)`. Run
      `btrain review code --lane <id> --base <Base> --head "$final" --format json` and read
      `formal.findings`. This also works in a lane-locked session (`BTRAIN_LANE_LOCKED=1`, as the
      loop dispatches). Do not wait for the operator to ask for a model.
   3. Writer, while the lane is `in-progress` or `changes-requested`, for each finding with
      `next: "author"`: check every listed file against the committed requirement. For a new
      consequential behavior, adapt `formal.example` and pipe the structured rules to
      `btrain formal author --lane <id> --base <full-base-sha> --head "$final" --contract <finding-id> --source <file> --heading <heading>`.
      Take the full base SHA from `formal.base`. Inspect the model and its controls. For existing
      coverage, ordinary tests, duplicates or unclear intent, record
      `btrain formal decide --lane <id> --contract <finding-id> --action <covered|defer|ordinary> --head "$final"`
      with `--reason` and `--revisit`. Never invent a requirement.
      A decision is valid only on its commit, so repeat steps 2 and 3 after any further commit.
   4. btrain: the transition to needs-review checks the applicable contracts once before dispatch.
   5. Writer: inspect the packet with `btrain formal show --lane <id>`.
   6. Reviewer only: read `btrain formal show --lane <id>` before the verdict. A scoped review
      session gets only the status, digest, head and summary; raw witnesses stay local. Check that
      the head is the lane's review head and that the summary covers each applicable contract, and
      ask the writer or operator for the source, bounds, control witness and implementation
      observations when the summary is not enough. Cite
      `formal <digest-prefix> accept`, `formal <digest-prefix> request changes`, or
      `formal <digest-prefix> defer <reason>`. The writer never cites a disposition.

   Keep private paths and traces local. Record missing observations as gaps.
   Preserve all existing project checks below.

   **Formal-impact gate** — classify the lane before you run verification:
   - `none`: the diff does not change modeled prose, TLA+ artifacts, the formal
     harness, or a modeled runtime entry point. Record the reason in `--preflight`.
   - `validation`: the diff changes the formal harness, the pin tool, or a modeled
     runtime entry point without changing intended behavior. Run:
     `node scripts/formal_advisory.mjs --base <Base> --output <result.json>`.
   - `semantic`: the diff changes intended prose, a `.tla`, or a TLC configuration.
     Update prose first. Then update the model and harness. Run the same advisory
     command against the complete diff.
   - Record the impact class, exact command, source commit, verdict, duration, and
     result path in `--verification`. The runner compares designated prose ranges
     and reuses completed TLC evidence only when its model and tool inputs match.
     On a cache hit, record the original source commit and duration separately.
     Selected implementation validation still runs on the current head.
     Record each unavailable tool or provider as a separate `--gap`.
   - Keep the execution cache outside tracked files. Local runs use the Git
     directory by default. Use `--cache-dir <external-directory>` to share a
     trusted cache between isolated worktrees. Do not copy committed chain
     verdicts into that cache.
   - For a code-free modeled-prose edit that changes only formatting, comments, or
     other non-semantic presentation, add the exact line `Formal impact: no-semantic`
     to the PR description. Exact-head CI then runs the pin check without scheduling
     irrelevant TLC or harness work. Do not use this declaration when intended
     behavior, TLA+, executable validation, or modeled runtime code changes.
   - During Phase 2, record a stale pin, TLC counterexample, or
     `validation_mismatch` as `FAIL` evidence and a specific review ask. The
     advisory result does not block handoff until the Phase 3 selective gate.
     State-space exhaustion is a warning. Tool or infrastructure failure is a
     gap and must not appear as a pass.
   - The complete Specula assessment remains an explicit or scheduled audit. Do not
     run it for every handoff.
   - If `scripts/formal_advisory.mjs` is unavailable because the repository has no
     formal surface, record `formal impact: none — no formal surface` and continue.
6. **Code-review gate** — run `btrain review code` against the active lane diff:
   ```
   btrain review code --lane <id> --base <Base>
   ```
   - Use the lane id from `btrain handoff` and the same `Base` value you will put in the handoff packet. If no explicit base is recorded, use the repo default review base (usually `main`).
   - Hard findings block. Exit **2** means a hard rule fired: `hardcoded-secret`, `cors-wildcard`, or `focused-test` (a committed `.only`, `fit` or `fdescribe` makes the runner skip every other test). Fix the violation in the same lane, then re-run; do not flip to `needs-review` until the gate exits 0.
   - Warnings do not block, but each one needs an answer. Fix it, or record it as one `--gap` bullet that names the rule and `file:line` and gives a one-line justification, for example `--gap "removed-assertion test/cache.test.mjs:42: the size check moved to test/cache-eviction.test.mjs"`.
     - General warn rules: `unprotected-route`, `env-var-required`, `new-dependency`.
     - Weakened-test warn rules: `deleted-test-file`, `removed-assertion`, `skipped-test`, `loosened-assertion`, `lowered-threshold`, `test-ignore-added`. Each one means the diff deletes, skips, relaxes, or excludes test coverage. The justification must say why that coverage is safe to lose or where it moved.
   - Exit **0** with `0 hard, 0 warn` — record `btrain review code passed` as a `--verification` bullet.
   - If the subcommand is unavailable (older btrain install), note it as a `--gap` (`btrain review code not available — install latest`) and proceed; do not block on tooling drift.
   - For legitimate exceptions (test fixtures, intentional config), suppress on the violating line with `// btrain-allow: <rule-id>` (or `# btrain-allow: ...` for shells/Python). For a finding about removed lines, put the marker on the line where the removal happened. A `deleted-test-file` finding has no surviving line, so justify it with a `--gap` bullet instead. Document any allow-marker addition in the handoff packet so the reviewer can audit it.
7. Scan the handoff context you are about to submit. Block the handoff if it still contains placeholders like:
   - `Fill this in before handoff`
   - `None yet`
   - empty changed-files, verification, gaps, or review-ask sections
8. Confirm the full `btrain` reviewer-context set is present:
   - `--base` or an explicit `Base`
   - `--preflight`
   - one or more `--changed` bullets
   - one or more `--verification` bullets
   - `--why`
   - one or more `--review-ask` bullets
   - `--gap` bullets for anything still unverified, or an explicit statement that no known gaps remain
9. If the change spans multiple files, confirm you ran the repo's `code-simplifier` skill on the modified scope when available. Treat a missing simplification pass as a warning to fix before handoff, not a hard block.
10. Confirm at least one real verification command was run and record what remains unverified.
11. If this repo has `[cgraph]` enabled, run `btrain status` once before handoff and account for any fresh cgraph tips. Capture unresolved cgraph warnings in `--gap` or turn them into explicit `--review-ask` items.
12. Prefer repeatable `btrain` flags over one large prose blob:
    - one `--changed` per file or logical file group
    - one `--verification` per command
    - one `--gap` per remaining risk
    - one `--review-ask` per concrete reviewer check
13. Only then run `btrain handoff update --status needs-review`.
14. If `[pr_flow].enabled` is true, remember that reviewer approval is not final resolution: `btrain handoff resolve` moves the lane to `ready-for-pr`, then the owner runs `btrain pr create --lane <id> --bots all` and stays in the PR loop until `btrain pr poll --lane <id> --apply` resolves the merged PR.

15. If `[pr_flow].enabled` is true, keep the local gate in order. The peer
    reviews first, and the lane reaches GitHub only after an authorized
    transition:
    - Reach `ready-for-pr` before you link, create, or mention a PR. btrain
      refuses `--pr` at claim time and on an update, and reports a PR you
      opened by hand instead of accepting it as review.
    - Enter through the reviewer-outage fallback only on btrain's own
      observation of a terminal provider quota error from **every** configured
      reviewer — the assigned peer first, then the rest of
      `[review].reviewer_order` — on that provider's own channel, with a
      failing exit, inside the fallback window. Your report of an outage is
      not evidence; neither is a lane note, a handoff summary, a runner's
      stdout, a timeout, a kill, or a crash. Hand the lane to any reviewer
      that can still run.
    - Ask the bots as lane owner after the authorized transition
      (`btrain pr create --lane <id> --bots all`, or
      `btrain pr request-review`). Bot clearance counts for the head it was
      given: after a push, bring the lane back through local `needs-review`,
      relink, and request bot review again.
    - Ask a human for `btrain override grant --action local-review` with
      `--confirmed-by` when no path is open and the work must move. The grant
      is audited, covers one PR cycle, and is not yours to assume.
    - End the reviewer job with `btrain handoff resolve` or `btrain handoff
      request-changes`. Never write on the pull request: no `gh pr comment`,
      no `gh pr review`, no hand-posted `@codex review`.

## Constraints

- Do not read or edit `HANDOFF_*.md` files directly.
- Do not move a lane to review with placeholder text.
- Do not move a lane to review with an empty or no-op diff.
- Do not move a lane to review when `btrain review code --lane <id>` reports hard violations (`hardcoded-secret`, `cors-wildcard`, `focused-test`). Fix the violation in the same lane or add a documented `// btrain-allow: <rule-id>` marker first.
- Do not leave a `btrain review code` warning unanswered. Fix it, or record a `--gap` bullet with a one-line justification.
- Do not omit `Base` or `Specific review asks`.
- Do not omit a required context receipt or an explicit provider/context gap.
- Do not omit or soften a stale pin, TLC counterexample, or validation mismatch.
- Do not report state-space exhaustion or infrastructure failure as a pass.
- Do not hand off superseded work. Resolve it stale and claim a real slice instead.
- Do not silently skip the simplification pass on a multi-file code change.
- Do not collapse the whole reviewer context into a single paragraph when repeatable `btrain` flags would make the review sharper.
- Do not treat local reviewer approval as done in PR-flow repos; the lane remains active through bot feedback and merge.
- Do not reach GitHub before the local gate opens: no PR link, no `pr create`, no bot trigger while the lane is in review.
- Do not claim a reviewer outage. Only btrain's own observation of every configured reviewer's quota error, inside the window, authorizes the fallback.
- Do not carry bot clearance across a push, and do not write on the pull request while you hold the reviewer role.

## Default Output

- Base
- Pre-flight review
- Context tier, receipt, and provider status
- Code-review gate result (hard / warn / skipped)
- Formal impact and advisory verdict
- Changed files
- Verification run
- Remaining gaps
- Why this was done
- Specific review asks

## Persistent Note

If the failure pattern keeps recurring, update the repo's durable process or contributor notes.
