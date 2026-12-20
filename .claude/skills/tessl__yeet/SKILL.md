---
name: "yeet"
description: "Use only when the user explicitly asks to stage, commit, push, and open a GitHub pull request in one flow using the GitHub CLI (`gh`)."
---

## Prerequisites

- Require GitHub CLI `gh`. Check `gh --version`. If missing, ask the user to install `gh` and stop.
- Require authenticated `gh` session. Run `gh auth status`. If not authenticated, ask the user to run `gh auth login` (and re-run `gh auth status`) before continuing.

## Naming conventions

- Branch: `codex/{description}` when starting from main/master/default.
- Commit: `{description}` (terse).
- PR title: `[codex] {description}` summarizing the full diff.

## Workflow

1. Inspect `git status -sb` and the staged diff. Keep the current feature branch.
   From the default branch, create `codex/{description}` unless the repo specifies another convention.
2. Stage only the requested paths. Keep unrelated staged changes out of the commit.
   Review the diff, run the project checks and commit the verified changes.
3. In a btrain repo, follow the lane's local review and PR gates. Use the authorized
   btrain PR commands when PR flow is enabled. Do not push or open a PR early.
   In that flow, prepare the body in steps 4–5, then use btrain and return the
   lane status and PR URL when available. Skip steps 6–8.
4. From the repository root, look for a GitHub PR template in `.github/`, the
   root or `docs/`. Check both single files and `PULL_REQUEST_TEMPLATE/` directories,
   including lowercase names. Follow the repo's selection rule or ask if ambiguous.
5. Prepare the body in a temporary file with real newlines. Fill the template or
   describe the problem, effect, changes, verification and remaining risks.
6. For a direct GitHub flow, push the current branch with tracking. Stop and
   report push errors. Check `gh pr view --json number,state,isDraft,url` for
   the current branch. Distinguish no open PR from a lookup failure.
7. Update an existing open PR in place with `gh pr edit`, preserving its review
   state. Only create a new PR when none is open. Use `gh pr create --draft`
   with the current head branch. Pass `--title` and `--body-file` to either command.
8. Verify the PR head, title, body and draft state. Return its URL and check results.
