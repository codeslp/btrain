# Subscription reviewer routing

Use this opt-in command for adversarial reports on committed changes. It
does not modify btrain handoffs, approve a PR, create quota evidence for
an override or dispatch a formal review. Use the ordinary btrain workflow
for those decisions. The existing CLI works without this command, AI Switch
or Slack.

## Configure trusted local clients

Use native sign-in with the Claude and Cursor CLIs. Use a trusted PATH
outside the checkout. Disable paid overages and inspect client settings
for custom endpoints, keys, hooks and external tools before opting in.
The command checks login and discards inherited provider keys, endpoints,
Git and btrain variables. For Claude's native credential lookup, the router
sets `USER` from the current operating system account. It ignores the
parent shell's `USER`. A local sign-in check cannot enforce a provider's
billing settings. If subscription-only operation is uncertain, omit that
client. There is no API route or automatic purchase.

Create a private directory `~/.btrain/review-routing` (mode 0700). In it
create `subscriptions.json` (mode 0600). Each entry authorizes sharing the
specified patch with that native client for this command. Use actual
model IDs available on your accounts. Preference follows array order.

```json
[
  {"cli":"claude","model":"claude-opus-5","billing":"subscription"},
  {"cli":"cursor","model":"grok-4.7-high-fast","billing":"subscription"}
]
```

To suspend one route, set `holdUntil` on its entry to an absolute timestamp
with an offset, such as `2026-12-17T00:00:00-06:00`. The next invocation
after expiry automatically considers that route in its original position.

## Request a report

Run at the checkout root. Pass all author labs across the change as one
comma-separated argument. Supported labels are `openai`, `anthropic`, `xai`
and `google`. Use `openai` for a Codex-only patch. Do not dispatch if you
cannot establish the authors or permission to share the change.

```sh
node scripts/review-route.mjs plan openai
node scripts/review-route.mjs status
node scripts/review-route.mjs run "$(git rev-parse origin/main)" "$(git rev-parse HEAD)" openai src/brain_train/review/provider-routing.mjs
```

Only `run` starts clients. Both `plan` and `run` show the per-client
review budget in milliseconds from `[review].attempt_max` (default 45
minutes). The separate local sign-in check has ten seconds. Use individual paths from the lane lock.
Review the selected diff for confidential material first. The built-in
secret patterns cannot catch every disclosure. The command pins the
current commit, selects the merge-base diff, limits it to 1 MiB and
uses a temporary directory. Cursor reads a patch in ask mode with the sandbox enabled. The temporary directory contains only the selected patch. The CLI uses `--trust` to avoid an interactive workspace prompt in a session without a terminal. Keep untrusted plugins and MCP servers disabled in the native client. Claude
receives the patch on stdin with tools disabled. Keep stdout private.

The report names the requested model and lab. `observedModel` is the
model reported by the client, or null when unknown. Model metadata is
not independent attestation. A mismatch stops selection and pauses the route for an hour. Investigate the native model configuration before retrying. A complete
report ends the run even if it finds defects. Exit 2 means no usable
report. Exit 1 means configuration, scope or execution needs attention.

`health.json` retains up to 100 recent attempt records plus cumulative outcome counts and
elapsed milliseconds per client. It contains no prompts, report bodies,
account IDs or provider stderr. Recognized quota and login failures cool down for
15 minutes unless a recognized reset gives a more precise time. A service
outage pauses a route for two minutes. The runner table identifies captured Claude failures. An HTTP 429 on stderr also pauses the route. Unrecognized wording, including an unfamiliar limit notice, is a generic failure. A generic failure affects this
request only. No timer launches a review in the background.

A single `active` directory serializes calls across local checkouts. After
the client exits, its output streams and process group share up to two
seconds to finish. Both must finish before the router accepts a report or
tries another client. A timeout, uncertain exit or interrupted write leaves the lock in
place. An uncertain exit also pauses the client for 15 minutes. Verify the original client and all its workers stopped before
removing the empty directory with `rmdir`. Inspect the last state before
retrying. To disable routing, stop calling the script and remove the
subscription list after active work ends. No CLI configuration rollback
is needed.

## Optional AI Switch quota overview

Use a local snapshot of the upstream [QuotaOverview](https://github.com/ai-switch/ai-switch/blob/9f4ae17ba4fedf8027182119f40811d6343f149b/src-tauri/src/core/quota_overview.rs)
as `quota.json` in the same private directory (0600). A trusted exporter
must refresh it. Do not copy a credential export or the AI Switch database.
Set the Claude route's `account` to the same local ID. The ID only selects
a quota row and never switches the signed-in account.

```json
{"rows":[{"id":"work","provider":"claude","quota_updated_at":"2026-12-17T03:00:00Z","primary_remain":0,"reset_primary":"2026-12-17T06:00:00Z","weekly_remain":40}]}
```

Only a unique matching Claude row at most 15 minutes old can defer a
route. An exhausted primary or weekly window must have a future reset
within eight days. The latest applicable deadline wins. Missing, stale
or invalid snapshots leave native routing intact. AI Switch cannot add
a reviewer, change the requested model, clear a local cooldown or proxy
the review. Cursor uses its own signals.

## Verify offline

`node --test test/review-provider-routing.test.mjs` uses a temporary Git
repository, simulated clocks and fake executables. It needs no signed-in
clients, AI Switch, network access or evaluation budget.
