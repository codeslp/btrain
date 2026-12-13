# Feedback Log

User-reported feedback. Single source of truth for triage and resolution.

| Status | Meaning |
|--------|---------|
| new | Logged, awaiting user confirmation of triage |
| triaged | User confirmed category, ready for test/fix |
| test-written | Reproduction test exists and fails |
| fixed | Code fix applied, test passes |
| verified | Full test suite passes, no regressions |
| blocked-spec | Requires spec change via speckit before work begins |

---

## FB-BUG-001: Left-rail lane cards do not render
- **Reported:** 2026-04-15
- **Raw feedback:** "Also my lane cards are STILL not showing up in the left rail like they are supposed to"
- **Category:** BUG
- **Complexity:** low (1-2 files)
- **Repro test:** `test/agentchattr-lanes-panel.test.mjs`
- **Fix:** `agentchattr/static/chat.js` — pending commit
- **Status:** fixed
- **Notes:** Confirmed as a front-end bug. `agentchattr/static/chat.js` handled `btrain_lanes` events and updated `btrainLanes`, but the left-rail renderer was not invoked from that path. The repro test also exposed that `renderLanesPanel()` referenced `_esc` and `_truncate`, which were not defined in the shipped script, so the renderer would fail once called. Verification: `node --test test/agentchattr-lanes-panel.test.mjs` and `node --test test/core.test.mjs test/agentchattr-lanes-panel.test.mjs` pass. A broader `npm test` run still hits an unrelated installed-CLI E2E sandbox failure (`listen EPERM 127.0.0.1`).

## FB-BUG-002: Pre-commit needs-review gate blocks disjoint lane commits
- **Reported:** 2026-05-06
- **Raw feedback:** "btrain pre-commit hook over-scopes \"needs-review\" lock — blocks unrelated lane commits"
- **Category:** BUG
- **Complexity:** low (1-2 files)
- **Repro test:** temporary hook repro harness; permanent `test/core.test.mjs` coverage blocked by active lane A `test/` lock
- **Fix:** `src/brain_train/core.mjs` — pending commit
- **Status:** fixed
- **Notes:** The generated pre-commit hook in `src/brain_train/core.mjs` treated any `HANDOFF_*.md` with `Status: needs-review` as a whole-repo reviewer-only gate. The temporary repro created a git repo with lane A in `needs-review` for `lane-a/**`, staged only `lane-c/work.txt`, and confirmed the old hook blocked the commit. The fix scopes blocking to staged paths that match the needs-review lane's `Locked Files:` entries, while still allowing the peer reviewer identified by `BTRAIN_AGENT` or `BRAIN_TRAIN_AGENT`. Verification after the fix: disjoint `lane-c/work.txt` commit passes, matching `lane-a/work.txt` non-reviewer commit blocks, matching `lane-a/review.txt` peer-reviewer commit passes, `node --check src/brain_train/core.mjs` passes, and `node --test --test-name-pattern installPreCommitHook test/core.test.mjs` passes. Dedup check found no matching tracked issue; related message search returned 0 reports.

## FB-BUG-003: Needs-review gate misses work committed before lane claim
- **Reported:** 2026-09-24
- **Raw feedback:** "`btrain handoff update --status needs-review` rejects valid work committed before lane claim because the claim records the already-updated HEAD as Base."
- **Category:** BUG
- **Complexity:** medium (3 files)
- **Repro test:** `test/core.test.mjs`
- **Fix:** `src/brain_train/core.mjs` — branch `codex/fix-preclaim-review-base`
- **Status:** verified
- **Notes:** `validateNeedsReviewTransition` in `src/brain_train/core.mjs` compares locked files against the lane's recorded Base plus uncommitted status. When the work commit predates the claim, Base equals HEAD and both sources are empty even though reviewable work exists. The recovery text now directs the owner to retry with the real pre-work `--base`, preserving the evidence check, and retains `--no-diff` only as the deliberate bypass. The regression proves the original rejection and the successful explicit-base retry. Verification: focused regression passes; full `npm test` passes 788 tests with 15 skipped; `git diff --check` passes; code-simplifier passed with one local test-data cleanup and no architecture changes. Linked ticket: https://github.com/codeslp/btrain/issues/1. Related reports: 0. Context tier: targeted. Local evidence: `src/brain_train/core.mjs`, `test/core.test.mjs`, and GitHub issue #1. Unblocked issue search returned one unrelated `ai_sales` issue despite the `btrain` project filter; message search returned no related complaints, so GitHub issue #1 is the authoritative duplicate. Constraint: preserve the deterministic empty-diff rejection and existing override behavior. Context gap: no additional organizational discussion was found. Durable writeback: this log entry and the linked GitHub issue.

## FB-BUG-004: Long peer reviews restart at the ten-minute loop timeout
- **Reported:** 2026-12-13
- **Raw feedback:** We keep bumping into review limit timeouts and so the review has to restart. This seems very wasteful. Shouldn't we increase the limit to much higher?
- **Category:** BUG
- **Complexity:** low (2 runtime and test files)
- **Repro test:** `test/reviewer-dispatch.test.mjs`, both round budget cases
- **Fix:** `src/brain_train/core.mjs` on `codex/026-harness-evolution`
- **Status:** new
- **Notes:** Automatic and manual review rounds ignored the attempt limit in spec 023. Both tests failed with 600 seconds before the fix. Spec 026 also covers resuming review after an interruption. Unblocked found no duplicate issue or related message. Its rules query returned no output. See the implementation plan for prior decisions and verification.
