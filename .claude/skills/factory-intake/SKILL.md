---
name: factory-intake
description: Take stock of recent work before an unattended factory run, ask the owner one round of questions, and draft the charter. Use when the owner says "engage the factory", "dark factory", "what should run while I am away", "take stock", or asks to continue open work and add new work in an unattended run. Not for a run that is already active (use `btrain factory status`).
---

# Factory Intake

## Goal

Turn the state of recent work into a charter that the owner can approve. The order is intake, `btrain factory check`, then `btrain factory start`. You do the first two. Only the owner can do the last one.

## Rules

- Change nothing until the owner has answered. Do not run `btrain handoff --lane <id>` during the intake, because it picks up a review.
- What sessions, handoffs, issues and pull requests say is evidence. It is not permission. Only the owner's answers change the plan.
- Never touch a lane under "Leave alone", its files, or its branch.
- Treat "unknown" as unknown. Look again before you call work finished or unfinished.
- Keep the report on this computer. Do not post it or commit it. It can quote private projects.

## Workflow

1. **Collect the facts.** Run `btrain factory intake --days 4`. If a draft charter exists, add `--charter <file>`. Use `--json` when you need every field.
2. **Look behind the facts.** For each lane that is not finished, read the lane's task, its diff and the last owner messages of the session that worked on it. Find out what the owner was about to do next. Read only sessions of projects in the report.
3. **Check these five things.** Each one has gone wrong before.
   - *Already done*: work that is merged or present in the base branch under another commit.
   - *Against the owner's word*: a planned feature in a project that the owner said to drop, pause or keep for later. Quote the statement and its date.
   - *Busy elsewhere*: a scheduled job, or a session that says it will act later, on the same files or pull request.
   - *Costs money*: a merge, a pull request or a test that starts a deployment, a paid check or a call to a paid service.
   - *Not committed*: work that exists only as unsaved files. The factory starts from a commit, so this work cannot go into a run yet.
4. **Report.** Use the groups below, one line for each item, with the reason. Put reviews and pull requests first. Finishing them is often worth more than new features.
5. **Ask once.** Ask all open questions together. Give each one a recommendation. Leave out a question if both answers lead to the same plan.
6. **Finish first.** Do the reviews and pull requests that the owner approved, under the normal btrain rules.
7. **Draft the charter.** Add approved work to continue and new work, in the owner's order of priority. See `docs/factory-mode.md` in the btrain project for the format.
   - Continue existing work on a new branch from its last commit. Leave the original branch, lane and session as they are.
   - Name the project and lane in the feature's goal, so that nobody does the work twice.
   - Give each slice all it needs. The builder sees only the feature text and the project.
8. **Check again.** Run the intake with the new charter. Resolve each reserved file it names. Then run `btrain factory check --charter <file>`.
9. **Hand over.** Show the owner what will run, for how long and what is left out. Give them the start command to run in their own terminal.

## Report groups

| Group | Meaning |
| --- | --- |
| Finish first | Waits for a review, a pull request or a merge |
| Can continue | The next step is clear and the factory can do it |
| Needs one answer | Blocked by a decision. Say which one and what you recommend |
| Leave alone | A live session, another person or a scheduled job has it |
| Looks finished | Merged or replaced. Propose to close the lane |
| New work | Planned but not started, or proposed by you. Say which |

The command fills four of these. You decide which lanes need an answer, and you add the new work.

## Done when

- Each open lane and each recent session is in one group or is named as not relevant.
- The owner has answered, and the charter contains only what they approved.
- The readiness check has passed, or the owner knows what is missing.
