<!-- btrain:managed:start -->
## Brain Train Workflow

This repo uses the `btrain` collaboration workflow.

- **Always use CLI commands** (`btrain handoff`, `handoff claim`, `handoff update`, `handoff resolve`) to read and update handoff state. Do not read or edit `HANDOFF_*.md` files directly.
- Keep the lane `Delegation Packet` current for active work: `Objective`, `Deliverable`, `Constraints`, `Acceptance checks`, `Budget`, and `Done when`.
- When handing work to a reviewer, always fill the structured handoff fields: `Base`, `Pre-flight review`, `Files changed`, `Verification run`, `Remaining gaps`, `Why this was done`, and `Specific review asks`.
- When `[pr_flow].enabled` is true, peer `handoff resolve` means local review approval and advances the lane to `ready-for-pr`; use `btrain pr create|poll|request-review` until GitHub bot feedback is clear and the PR is merged.
- If the repo provides a `pre-handoff` skill, run it immediately before `btrain handoff update --status needs-review`.
- Use the `context-scout` skill to classify organizational context as `none`, `targeted`, or `deep`; use `--unblocked-context` on targeted/deep claims and record provider failures as explicit soft gaps.
- Run `btrain handoff` before acting so btrain can verify the current agent and tell you whose turn it is.
- When `BTRAIN_LANE_LOCKED=1`, stay inside `BTRAIN_LANE`: do not inspect or mutate other lanes, and do not bypass repository review or merge gates with administrative commands.
- After handing a lane to a peer, either continue on another lane or run `bth wait --lane <id>` so the current session wakes with fresh guidance when that lane changes.
- Before editing, do a short pre-flight review of the locked files, nearby diff, and likely risk areas so you start from known problems.
- Use `rtk` (Rust Token Killer) to execute shell commands when available to minimize token usage.
- Run `btrain status` or `btrain doctor` if the local workflow files look stale.
- Repo config lives at `.btrain/project.toml`.
- Use the `feedback-triage` skill when processing user-reported issues. It logs entries to `.claude/collab/FEEDBACK_LOG.md` and drives test-first resolution.
- Use the `bug-fix` skill for developer-found bugs. Write a failing reproduction test before editing production code.

### Collaboration Setup

- Active collaborating agents: `codex`, `codex-reviewer`, `claude`, `claude-reviewer`, `cursor-reviewer`
- Current lane target: 15 lane(s) (3 per collaborating agent): `a`, `b`, `c`, `d`, `e`, `f`, `g`, `h`, `i`, `j`, `k`, `l`, `m`, `n`, `o`
- Change `[agents].active` or `[lanes].per_agent`, then run `btrain init`, `btrain agents set`, or `btrain agents add` to scaffold missing lanes and refresh docs.

### Multi-Lane Workflow

When `[lanes]` is enabled in `project.toml`, agents work concurrently on separate lanes:

- Omit `--lane` on `handoff claim` to let btrain choose or create a lane. Use the returned `--lane <id>` (e.g. `a`, `b`, `c`, `d`, `e`, `f`) with `handoff update` and `handoff resolve`.
- Lock files with `--files "path/"` when claiming to prevent cross-lane collisions.
- Run `btrain locks` to see active file locks.
- When your lane is done locally, hand it to a peer reviewer while you continue on other work. In PR-flow repos, keep the lane locks through `ready-for-pr`, `pr-review`, and `ready-to-merge` until the PR merges or closes.

<!-- btrain:managed:end -->

# Agent Instructions

This file mirrors `AGENTS.md` so Claude Code auto-loads it. The managed block above is maintained by `btrain init`.

## Source of Truth

Project knowledge lives in the docs below. Read them; don't duplicate conclusions.

| What | Where |
| --- | --- |
| Architecture overview | `docs/architecture.md` |
| Numbered specs (authoritative) | `specs/` |
| BTH supervisor reassessment (July 2026, shelved 2026-10-13; history only) | `research/bth-supervisor-agentchattr-reassessment.md` |
| Orchestration platforms (A2A, LangGraph, LangSmith) | `research/a2a-langgraph-langsmith-evaluation.md` |
| Claude Agent SDK + GitHub Actions scoping | `research/014-claude-code-integrations.md` |
| Lane isolation filesystem evaluation | `research/branchfs-evaluation.md` |
| Semantic code search evaluation | `research/zvec-grep-evaluation.md` |
| Writing-standard skill evaluation | `research/ste-writing-evaluation.md` |
| Property-based test engine choice (spec 014 FR-6) | `research/fastcheck-engine-choice.md` |
| AgentChatTR MCP bridge proposal (superseded, not implemented) | `research/implementation_plan.md` |
| Session continuity | `~/.claude/projects/<repo-path-slug>/memory/MEMORY.md` (outside the repo) |

## Agent Rules

- No hardcoded API keys or paths — use env vars.
- Edit over create. Don't touch `.claude/settings*.json` unless asked.
- Research-first: ground recommendations in the docs above.
- Runtime alias: collaborator `GPT` → Codex runtime via `[agents.runners]` in `.btrain/project.toml`.
- Manual Codex sessions must set `BTRAIN_AGENT=codex` or `BTRAIN_AGENT=codex-reviewer` before they run btrain commands. Loop-dispatched sessions set this value automatically.

## Proactivity

When the user or a workflow signal (handoff, lane status, delegation packet, review request) names a concrete next step, **do it**. Do not summarize the step as a "next actionable item" and stop to ask permission. Ask only when the request is genuinely ambiguous, destructive, or out of scope.

## After `btrain handoff` (and `bth`)

`btrain handoff` tells you whose turn it is. Execute — don't just print the status.

- **needs-review, you are reviewer** → do the review now, then `btrain handoff resolve --lane <id> --summary "..." --actor "..."`. In PR-flow repos this local approval moves to `ready-for-pr`, not final `resolved`.
- **ready-for-pr, you are owner** → run `btrain pr create --lane <id> --bots all` or link an existing PR and move to `pr-review`.
- **pr-review** → run `btrain pr poll --lane <id> --apply`. After bot feedback, fix and commit the change, then send the lane through `needs-review`. After peer approval, push and relink the PR. Request bot review again with `btrain pr request-review --lane <id> --bots all`. The gate requires current peer approval or an audited `local-review` override consumed while the lane is in a PR status in this PR cycle. Grant after the lane enters a PR status. A new claim, change request, watchdog repair, any non-PR status snapshot after the grant, or a missing grant event retires the grant without authorization. This includes metadata-only updates at the same non-PR status. Owner or reviewer reassignment within the same claim preserves the grant only while the lane stays in a PR status. Obtain fresh human confirmation and run `btrain override grant --action local-review --lane <id> --requested-by <agent> --confirmed-by <human> --reason "..."` again.
- **ready-to-merge** → merge the PR, then run `btrain pr poll --lane <id> --apply` so btrain final-resolves and releases locks.
- **in-progress, you are owner** → keep working on the task. Only flip to `needs-review` after real completed work exists, reviewer context is filled in, and the `pre-handoff` skill has run.
- **New work** → `btrain handoff claim --task "..." --owner "..." --reviewer "..." --files "..."` and start working immediately. The lane pool summarizes idle, resolved and archived lanes. Use `btrain handoff --all` for details.
- `bth` in agent chat means the same thing: run `btrain handoff`, then do the work it points to. Never print status and stop.

## Handoff Gate

One model writes, the other reviews. Never edit a file the other model is actively working on.

- **Claim**: replace placeholder reviewer context with a real in-progress summary immediately.
- **needs-review**: locked files must contain a real diff (or pass `--no-diff` for docs-only). The handoff must name changed files, what changed, verification run, and remaining gaps. Run the `pre-handoff` skill first.
- If the fix is already present, the diff is empty, or the user already made the change, mark the lane stale/superseded — don't send a no-op to review.
- If `HANDOFF_HISTORY_PATH` is set, keep `npm run collab:watch-handoff-history` running, or install the shared launchd agent via `npm run collab:install-handoff-history-agent`. Register new repos with `npm run collab:register-handoff-watch -- /abs/path/to/repo`.

## Context Window

Prompt the user to clear context at natural stopping points when the window fills. Write current state to `MEMORY.md` first; resume by reading `MEMORY.md` plus the research docs.

## Skills

Project skills live in `.claude/skills/` and are auto-surfaced by the harness with trigger descriptions — don't duplicate them here. `btrain init` scaffolds the bundled pack; pass `--core-only` to skip.
