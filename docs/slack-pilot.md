# Local publisher measurements for Spec 024

Publisher measurements are optional. They do not enable publishing, listening,
a background service, credentials, or any network call. The report works
offline. With the environment variable unset the publisher writes no pilot
journal. Keep the pilot scoped to btrain.

## Collecting a sample

In the main checkout of the already opted-in repository, set the following
only for processes taking part in the pilot.

```sh
export BTRAIN_SLACK_PILOT_ROOT="$(pwd -P)"
```

Use the physical path of the main checkout even for a linked worktree.
Use normal lane commands for one week. Remove the variable to stop recording.
From the main checkout, run the read-only report.

```sh
unset BTRAIN_SLACK_PILOT_ROOT
node scripts/slack-pilot-report.mjs
```

The report summarizes all rows in the local `.btrain/slack/pilot.jsonl`.
Use a fresh journal for each sample and retain previous results privately.
The file is created with mode 0600. Each append checks the destination type,
permissions, owner, link count and an 8 MiB size budget. The publisher skips
unavailable storage or a busy journal and never retries a Slack operation
because of logging. A writer holds the `pilot.jsonl.lock` directory across
the size check and append. If a crash leaves this directory behind, stop all
pilot writers before removing the empty directory and resuming measurement.
No text, channel IDs, user IDs, token, paths or raw queue IDs enter the rows.
Only short lane IDs such as `a` and `a2` are retained. Others appear as `other`.

## Reading the results

- `first` and `last` bound the recorded observations in UTC. Collection is
  best effort. Missing processes, crashes, a full journal or storage errors
  can leave gaps. Confirm the observation window independently.
- Each lane reports successful root cards, card updates and thread replies.
  A second acknowledged reply for the same outbox ID counts as a duplicate.
  A collapsed batch posts one summary reply. These counts cannot detect a
  post whose acknowledgement never reached the publisher.
- `queueToReplyMs` measures from enqueue to acknowledgement of ordinary
  replies. Enqueue follows a state change, so this excludes time before the
  entry reached the queue. Collapsed summaries are excluded.
- `retryEntries` counts distinct entries scheduled for retry. `dropped` and
  `collapsed` count individual entries removed for each reason.
- `commandMs` covers the post-result delivery phase for commands with an
  enabled, configured target. It includes other targets served during that
  command and excludes the final timing append. Both timing summaries give
  the sample count, median and nearest-rank 95th percentile. Missing samples
  give null percentiles.
- `mentionsByDay` counts individual user mentions in acknowledged replies by
  UTC date. Days without observations are absent.

## Pilot decision

The existing publisher counters describe processed entries. They cannot
reconstruct earlier reply latencies, retry histories, duplicates or operator
judgments. Do not substitute zero for missing observations.

Review the sample with the operator. Record unnecessary mentions per day and
whether the channel was readable. Check separately for commands blocked or
failed by publishing and for secrets or agent-generated mentions. The
report leaves human judgments unset and cannot authorize a rollout.
Publishing to any further repository requires its own opt-in.

## Separate listener pilot for btrain

On 2026-12-16 the owner opted btrain into listening. The existing publisher
had recorded more than a week of lane activity. Earlier timings and operator
ratings are still missing. This opt-in does not certify either pilot.

The repository enables both Slack features. Other repositories retain their
own settings. Listening also requires a registered checkout, local Slack
credentials, an operator, a mapped channel and a running listener. Core
commands work without this setup.

Start one listener in the main checkout with `btrain slack listen`. It
serves all eligible mappings in that btrain home. During measurement,
export `BTRAIN_SLACK_PILOT_ROOT="$(pwd -P)"` there before starting it.
Any queue drains by a listener without that setting are absent from
`pilot.jsonl`. Other commands need their own exported setting.

Only the configured operator can issue a typed command. The three short
commands run in the registered checkout selected for the channel.

- `btrain> status` refreshes the cards and board.
- `btrain> flush` drains the queue.
- `btrain> poll-pr lane=a` runs `btrain pr poll --lane a --apply` when
  eligible. It can change lane state.

Guarded `retry-review`, `start` and proposed actions are unavailable.
Mention the bot for a conversation. Replies require a passing runner
profile. Listener startup runs a profile check. Outside a locked lane,
`btrain doctor` can also run that check if no matching result is cached.
The checks and conversation turns consume the configured subscription.

Use `btrain> pause` to suspend input across the home and
`btrain slack listen --resume` to discard the paused interval and resume.
Use `btrain slack listen --stop` for a foreground listener. Stop any service
manager that would restart it. To keep only publishing in this repository,
set `slack_listen = false` under `[features]`. Setting `slack = false`
disables both features here.

### Listener measurements for Spec 025

Run `node scripts/slack-listener-report.mjs` from the monitored checkout.
This offline reader needs no credentials. During the pilot, start the listener
with `BTRAIN_SLACK_PILOT_ROOT` set to the physical path of the sole served
repository. The repository needs an existing private `.btrain/slack` directory.
If the selected repository is absent or a second one is served, measurement
stops. Restart the listener with just the pilot repository to resume. Unset
the variable to disable collection on the next start.

The listener counts reads including rate limits, conversation openings,
model launches, limited turns, malformed proposals and outcomes for the
available commands. It measures latency from the operator message to the
successful reply, including retries across a restart. It stores the
originating message timestamp on queued pilot replies. Old queue entries
without that timestamp cannot contribute latency. The service needs a
restart on a build with this instrumentation before the samples can begin.

Unimplemented proposal and launch paths have no coverage. A zero count
cannot establish they work. Rejected input without a recognized verb has
no per-verb attribution. Interrupted cycles or a change in the served
repositories can leave gaps. Validate the observation window and record the
operator's judgment separately before completing T034.

The private `.btrain/slack/listener-pilot.jsonl` holds timestamps, fixed
categories and durations. It omits message text and user and channel IDs.
The report counts conversations, runs and limited runs by UTC day. Read
volume uses the busiest rolling 60 seconds, including rate-limited calls
and excluding budget deferrals. Reply latency uses the median and nearest
rank p95. The report covers the entire file. The first and last records
alone cannot establish continuous coverage.

Collection is best effort. A busy lock, a failed write, a full 4,096-row
buffer or the 64 MiB file cap can leave gaps. Confirm coverage separately.
Null safety and operator fields need independent evidence. Zero recorded
events do not establish safety or pilot acceptance.
