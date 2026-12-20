---
name: speckit-taskstoissues
description: Convert tasks from tasks.md into GitHub issues. Use after task breakdown
  to track work items in GitHub project management.
compatibility: Requires spec-kit project structure with .specify/ directory
metadata:
  author: github-spec-kit
  source: extensions/github/commands/speckit.github.taskstoissues.md
---

# Speckit Taskstoissues Skill

## User Input

```text
$ARGUMENTS
```

Consider the user input before proceeding, when it is not empty.

## Outline

1. Run `bash .specify/extensions/github/scripts/bash/resolve-tasks.sh --json` when
   installed. Otherwise run `bash .specify/scripts/bash/check-prerequisites.sh --json --require-tasks --include-tasks`.
   Read `TASKS` or `FEATURE_DIR/tasks.md`. Stop on resolver errors.
2. Verify `git remote get-url origin` names the intended GitHub repository.
   Stop on a missing or mismatched target. Create issues only when authorized.
   Never create an issue in any repository other than the verified origin.
   Supply that exact owner and repository to every MCP lookup and creation.
   Recheck the remote before writing. Stop if it changed.
3. Extract the task ID and description from each task line. Strip checkbox,
   parallel and story markers. Match whole IDs with `\bT\d{3,}\b` so that
   `T100` and `T1000` remain distinct. Flag duplicate task IDs before writing.
4. Set `OWNER` and `REPO` from the verified remote before using the CLI.
   List open and closed issues in the verified repository with GitHub MCP
   or `gh api --paginate "repos/$OWNER/$REPO/issues?state=all&per_page=100"`.
   Exclude pull requests from REST results. Follow pagination
   until each task is accounted for or there are no more pages. Compare IDs
   within the same feature. Check the issue body for the feature path when
   titles alone are ambiguous. Stop on a failed lookup or unresolved match.
5. Skip existing matches. For the CLI, set `TITLE`, write the issue body to
   a temporary file and set `BODY_FILE` to its path for each missing issue.
   Create only authorized missing issues in dependency
   order with GitHub MCP or `gh issue create --repo "$OWNER/$REPO" --title "$TITLE" --body-file "$BODY_FILE"`.
   Use a title such as `T001: Create project structure` and include the feature
   path and dependencies in the body. Report created and skipped issue URLs.
