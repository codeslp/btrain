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

1. Read repository instructions before changing branches or staging files.
   In a btrain-managed repository, run `btrain handoff` and confirm the
   current lane, writer, branch and locks cover the requested changes.
   Stop if they do not. Follow the lane's branch and commit rules.
   Inspect `git status -sb` and the staged diff. Keep the current feature branch.
   In an unmanaged repository on the default branch, create `codex/{description}` unless the repo specifies another convention.
2. Inspect both staged and unstaged changes. Stop for clarification if a
   requested file is partially staged or includes unrelated changes. Stage only
   the verified files. Review their diff and run the project checks. Use
   `git commit --only -m "$MESSAGE" -- <verified-file-paths>` with exact files.
   Leave unrelated staged entries intact.
3. Check the repo instructions and configuration. Choose one workflow.

   - In unmanaged repos, run steps 4–8 directly. Ignore btrain settings.
   - In a btrain-managed repo, follow local review gates and check `btrain status`.
     Skip steps 6–8.
     - If PR flow is disabled, report lane status and stop.
     - If enabled, prepare the body in steps 4–5. Once review clears, use only
       authorized btrain PR commands. Return lane status and the PR URL when available.

4. From the repository root, look for a GitHub PR template in `.github/`, the
   root or `docs/`. Check both single files and `PULL_REQUEST_TEMPLATE/` directories,
   including lowercase names. Follow the repo's selection rule or ask if ambiguous.
5. Prepare the body in a temporary file with real newlines. Fill the template or
   describe the problem, effect, changes, verification and remaining risks.
6. For a direct GitHub flow, set `BRANCH=$(git branch --show-current)` and stop
   on error or an empty name. Push the current branch with tracking. Stop and
   report push errors. Run `gh pr list --state open --head "$BRANCH" --json number,headRepositoryOwner,baseRefName,isDraft,url`.
   Verify the source repository and intended base. Stop on lookup failure or
   ambiguity. Only a successful lookup with no matching open PR permits creation.
7. Update an existing open PR in place with `gh pr edit`, preserving its review
   state. Only create a new PR when none is open. Use `gh pr create --draft`
   with the current head branch. Pass `--title` and `--body-file` to either command.
8. Verify the PR head, title, body and draft state. Return its URL and check results.
