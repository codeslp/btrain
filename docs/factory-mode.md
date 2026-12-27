# Factory mode

Factory mode builds and reviews features while you are away. You confirm one
file, the charter. It says which projects, features, files and commands the run
may use. Everything else is refused.

Specification: [specs/029-factory-mode.md](../specs/029-factory-mode.md).

## What it does

For each slice of a feature, the factory builds, runs your checks in a clean
copy, and asks a reviewer from another lab. After the last slice, the feature
waits for you with a branch and a pull request text.

It works in its own clones. Your working folders, branches and btrain lanes do
not change. It never merges, pushes, deploys or buys anything. This version
cannot push or open a draft pull request, so finished work stays on this
computer.

## Before you start

1. Update btrain, and commit any change to it. The run uses a fixed copy.
2. Install waiting macOS updates. Then turn off automatic installation. After a
   restart, an encrypted Mac waits at the login window and the run cannot continue.
3. Connect power and stay logged in. The computer must not sleep.
4. Run each project's checks once. They must pass on the base branch.
5. Check that each runner uses a model that your account can use.

## Take stock

```bash
btrain factory intake --days 4 --charter charter.toml
```

This shows your recent sessions, open lanes and pull requests for each project,
and changes nothing. Leave out `--charter` if you do not have one yet.

| Group | Meaning |
| --- | --- |
| Finish first | Waits for a review, a pull request or a merge |
| Can continue | Other open lanes |
| Leave alone | A session was active in that project in the last two hours |
| Looks finished | It waits for a review or a merge, but its last commit is already merged |

With a charter, it also names planned features that need a file which a lane has
reserved. Use `--offline` to skip GitHub and `--json` for all fields.

It also lists problems that the last run found and nobody fixed.

To plan a run with an agent, ask it to use the `factory-intake` skill. It reads
this report and the sessions behind it, asks you all its questions at once and
drafts the charter. Work that is not committed cannot go into a run.

## See all projects in Slack

One pinned message can show all your projects: what is blocked, what runs and
what waits. btrain edits the same message, so it adds no posts to the channel.

```sh
btrain factory dashboard
btrain factory dashboard --install --channel <channel ID>
btrain factory dashboard --remove
```

The first command only prints the text. The second one updates the message in
Slack every 5 minutes. The app needs the scopes that `btrain slack setup` asks
for, and it must be a member of the channel. No model is used.

The message covers each enabled project that btrain knows and each project with
a Slack channel. Add others with `--also <folder>,<folder>`.

**Blocked** means that work cannot move without you or a change outside:

- A question from the factory, or a run that stopped, is paused or starts nothing.
- A model that is out, with the lanes that wait for it.
- Failed checks on an open pull request that changed in the last 7 days. Drafts
  do not count.

Slack does not notify you about an edit. When a new blocker stays for two
updates, btrain mentions you once in the thread of the message.

If btrain cannot read a project, the run or the record of the models, the message
says so. It never calls work unblocked that it could not check.

The update runs on this computer. If the time in the message is old, the
computer was off or asleep, or Slack could not be reached. While no factory run
is active, nobody tests the models that are out, so the message says when they
were last tested. It shows how many sessions are active, never their text.

## The charter

```toml
version = 1
expires = "2026-01-16T12:00:00Z"   # At most 10 days after the start
confirmed_by = "Your name"

[allow]
same_lab_review = true   # Claude may review Claude when no other lab is available

[limits]                 # Optional. These are the defaults
workers = 2
check_runs = 1
slices_per_feature = 3   # Then the feature waits for you
fix_rounds = 2           # See "How long it keeps fixing"
found_fixes = 0          # Fixes for serious problems the run finds, in each project

[repos.app]
path = "/absolute/path/to/app"
base = "main"
builder = "claude"
reviewers = ["codex-reviewer", "claude-reviewer"]   # In order of preference
setup = [["npm", "ci"]]
checks = [["npm", "test"]]
commands = ["npm run lint"]   # More commands that the builder may use

[[features]]                  # In order of priority
id = "greeting"
repo = "app"
goal = "Greet a person by name"
files = ["src/greet.mjs", "test/greet.test.mjs"]
exclude = []
acceptance = ["greet('Ann') returns 'hi Ann'"]
slices = ["Add the name argument with a test", "Trim spaces around the name"]
# depends_on = ["other-feature"]   Starts after you accept that feature
# hidden = "greeting-hidden.json"  See below
```

A Claude reviewer may run each command in `checks`, exactly as written, and none
of those in `commands`. A check must therefore not change tracked files. The
readiness check fails if one does. A check with a space, a quote or a pattern
gets a number: agents run it as `factory-check 2`. Longer forms, such as
`npm test -- one.test.js`, are refused in a factory review. One exception is
`btrain review check`, which accepts only `npm test` and `node --test` with test files.

**Know what each command runs.** The command rules prevent mistakes. They are
not a sandbox. A package script can do anything that your user account can do.

`hidden` names a file next to the charter. Its scenarios run after the last
approval. The builder never sees them, and learns only which behavior failed.

```json
{ "scenarios": [{ "behavior": "An empty name gives the plain greeting",
  "command": ["node", "hidden.mjs"],
  "files": { "hidden.mjs": "import { greet } from './src/greet.mjs'\nprocess.exit(greet('') === 'hi' ? 0 : 1)\n" } }] }
```

## Start

```bash
btrain factory check --charter charter.toml
```

The check runs setup, checks and one small request for each runner. It starts
them the same way as the run will. Correct every `FAIL`. Read every `WARNING`
and `UNKNOWN`. It fails when a runner could use an API key or paid extra usage.

It also tests each role. It starts the agent's real program with the permissions
of the run, in an empty project where every other program is a stand-in. The
agent tries each command that its role needs, and some that must be refused, such
as a push. The check fails when a needed command is refused or a forbidden one is
permitted. Only the program's own permission records count, not what the agent
says. btrain can test only Claude in this way. Codex shows as not tested, so each
role needs one Claude agent. A command that names a program by its full path is
not tried, because it would really run.

`btrain doctor --test-roles` runs the same test for the reviewers of an ordinary
project. It uses your subscription. Doctor never starts an agent without this
option.

```bash
btrain factory start --charter charter.toml
```

Use your own terminal. Agents cannot start or resume a run, or decide on a
feature. The start needs a check from the last 12 hours for the same charter.

## While you are away

A pass runs every five minutes and after each job. If a job dies, the next pass
starts it again from its last commit. When a step fails too often, only that
feature stops, with one question for you.

### How long it keeps fixing

The number of reviews never stops a feature. The factory fixes and asks for
another review until no finding of medium severity or above is open. Reviewers
approve when only low findings are left, and list them.

`fix_rounds` sets two other things. After that many rounds on one slice, other
work goes first. The feature continues when there is a free place.

A feature stops with a question only when fixing makes no progress:

- The checks failed more than `fix_rounds` times in a row.
- The builder found nothing to change twice in a row. After the first time, the
  failed checks run again, or the reviewer decides again with the builder's reason.

A provider that reaches a limit, signs out or loses its connection is marked as
out. Its work waits without using an attempt. The factory checks it at least
once an hour with one small request. While other labs are out, the builder's lab
reviews if the charter allows it. Another lab reviews that work when it returns.
btrain tells agents who is out and who is back.

### Problems found along the way

A builder or reviewer can notice a real problem in existing code outside its own
slice. It reports the problem with its evidence and does not fix it. The run page
lists each problem, with the serious ones first. Two reports are listed as one
problem only when their titles use the same words. Slack mentions you when one
is serious. The next `btrain factory intake` lists the problems that are not
fixed, so that you can plan them.

With `found_fixes = 2`, the factory also fixes up to two of them in each project.
All of these must be true:

- The problem is serious: it loses or damages data, exposes private data, breaks
  security or gives people wrong results.
- No planned feature in that project can still move without you.
- The report names a source file and a test file. No planned feature and no
  session of yours holds them.
- The report names no folder, and no file that decides how the checks run, such as
  `package.json`.

The factory runs the checks a second time without the fix. They must then fail
or hang, or the fix does not go to review. The fix waits for your decision like any other
feature. The agent that reports a problem also chooses its severity, so read the
evidence.

### Commands that were refused

The run page groups refused commands under "What blocked the agents": first those
that stopped work, then those that a role had to work without. Each line shows
the project, the role, the number of jobs and one example. Other refusals are only
counted, apart from those in jobs that did not finish. If a reviewer approved work but was not able to run a check, the page and
the pull request text say so. The factory's own checks still ran.

A builder may run each command in `checks` and `commands` with more arguments,
but a check with a number only as written. List a test command in its general form, such as
`node --test`, so that the builder can run one test file. It gets a folder for
temporary files outside the project. It can take back a new file that it does not
need with `factory-drop <file>`. The file is kept in the job's folder.

## Change a run

You can change the charter of a run that is going on. Copy the charter, edit the
copy, then:

```bash
btrain factory check --charter new-charter.toml
btrain factory amend --charter new-charter.toml
```

`amend` shows what changes and asks for the name of the run. Like `start`, it works
only in your own terminal. You can change limits, commands, checks, Slack
and the end date, and add features. You cannot change a project's folder, branch, setup,
builder or reviewers, or a feature that is already in the charter. The run also moves to the btrain version that
you use for this command. Running jobs finish first under the old charter. If you
change the checks, work that is not approved yet must pass the new ones. A
question that a feature already asked still waits for you.

## When you return

```bash
btrain factory status
```

The same page is in `report.md` in the factory folder. Then decide on each
feature with `--accept`, `--changed`, `--reject` or `--continue "<your answer>"`:

```bash
btrain factory decide greeting --accept
```

`--changed` means that you took it after changing it. Each feature has its text
in `runs/<run>/features/<id>/pull-request.md`. Its branch is in
`runs/<run>/clones/<project>`.

| Command | Effect |
| --- | --- |
| `btrain factory pause` | Starts no new work. Running work continues |
| `btrain factory resume` | Continues |
| `btrain factory stop` | Ends the run and only its own programs. Work is kept |
| `btrain factory recover` | Restarts the passes if they stopped |

A start creates two launchd jobs. One makes a pass every 5 minutes. The other
runs `btrain factory recover` every 15 minutes. It can only start the passes
again, when they are not loaded or were silent for 20 minutes. The end of the
run removes both.

The factory folder is `~/.btrain/factory`, or `BTRAIN_FACTORY_ROOT`. It can be on
an external volume. The launchd logs are always in `~/Library/Logs/btrain`,
because launchd cannot write a log to an external volume.

## Slack

Add this to the charter to get updates and give direction from Slack. The app and
your user ID come from `~/.btrain/slack.json`, and the app must be in the channel.

```toml
[slack]
channel = "<channel ID>"

[slack.channels]
website = "<channel ID>"
```

The run gets one thread in `channel`, and so does each project. A project under
`[slack.channels]` gets its thread in that channel instead. Finished features and
questions arrive in the thread of their project and mention you. A reply takes up to
about a minute.

| You type | Effect |
| --- | --- |
| `status`, `pause`, `resume`, `recover`, `help` | At once |
| `stop` | Ends the run, after you confirm with `yes` |
| `accept <feature>`, `reject <feature>`, `continue <feature>: <answer>` | You can leave out the name when only one feature in that thread waits for you |
| `note <feature>: <direction>` | For work in progress. The builder gets it at its next step, and the reviewer sees it |
| Anything else | Claude answers without tools. It can propose a command, which you confirm with `yes` |

A command works only in the thread of the feature's own project, or in its channel.
In the channel itself, mention the app first. Only messages that you type count.
A `yes` counts only while the feature is as it was when btrain asked. If btrain
stops in the middle of a command, it tells you and does not run it again.
Slack cannot change the charter, so it cannot add work, merge, push or deploy. If Slack
fails, the work continues and the news is sent later. Everyone in a channel can read
the features, goals and questions of its projects. The run's own thread shows only the
names of all projects and how many features are in each state.

## Limits

- Claude can build. Claude and Codex can review. Cursor cannot review here.
- Do not update Node during a run. The schedule uses the exact installed version.
- btrain cannot see whether Codex uses paid credits. Turn them off in your
  ChatGPT settings.
- The factory cannot unlock the computer, sign in, or free storage. It starts no
  new work when less than 5 GB is free.

## Rehearsal record

| Check | Result |
| --- | --- |
| 1. Queued to ready with real runners | Passed on 2026-12-23, twice, through launchd |
| 2 to 8, 10 and 11 | Pass in `test/factory-tick.test.mjs` and `test/factory-rehearsal.test.mjs` |
| 9. Merge, push, deployment and charter edits refused | Pass in the charter, worker and tick tests |
| External volume from launchd | Node and its programs can read and write. launchd cannot put its log there |
| 12. A night of real work | **Not done** |

Check 11 changes launchd, so it runs only with `BTRAIN_TEST_LAUNCHD=1`.
