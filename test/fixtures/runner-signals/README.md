# Runner signal samples

Spec 023 FR-4 classifies a reviewer runner's exit from its exit code and the
last lines of its output. `src/brain_train/review/runner-table.mjs` ships a
quota, authentication, or refusal pattern only when a real sample of that
message is here (implementation plan, "Runner table": no sample, no pattern).
`test/review-runner-table.test.mjs` checks every shipped pattern against its
sample.

| File | Executable | Class | Where it was captured |
| --- | --- | --- | --- |
| `codex-usage-limit.txt` | `codex` | `tool_unavailable` (quota) | The turn error the Codex CLI recorded in its local session log on 2026-11-23, when the account was out of usage. Copied verbatim, including the curly apostrophe. |
| `codex-turn-failed-usage-limit.txt` | `codex` (codex-cli 0.162.1) | `tool_unavailable` (quota) | The same captured message, in the terminal event shape the installed CLI serializes: `turn.failed` with an error object that has **no** `codex_error_info`. The shape comes from the pinned upstream source — `codex-rs/exec/src/exec_events.rs` (`ThreadErrorEvent` holds only `message`) and `codex-rs/exec/src/event_processor_with_jsonl_output.rs` (`TurnStatus::Failed`) at `rust-v0.162.1` — and the same shape appears in a captured exec JSONL quota incident, <https://github.com/character-ai/larch/issues/3390>. The message is verbatim from `codex-usage-limit.txt`; the envelope around it is reconstructed from those two sources, not captured on this machine. |
| `claude-session-limit.txt` | `claude` | `tool_unavailable` (quota) | Final progress line of a local Claude review on 2026-12-16, immediately before exit 1. The dispatch wrapper indentation is omitted. Used for request routing only. |
| `claude-weekly-limit.txt` | `claude` | `tool_unavailable` (quota) | Error message in local `claude -p` session records from December 2026, with error type `rate_limit` and status 429. |
| `claude-weekly-limit-dated.txt` | `claude` | `tool_unavailable` (quota) | The same limit when the reset is more than a day away, from local session records in December 2026. |
| `claude-not-logged-in.txt` | `claude` | `tool_unavailable` (authentication) | The `result` text of `claude -p --output-format json` run with an empty config directory on 2026-09-02 (`is_error: true`). |
| `cursor-weekly-usage-limit.txt` | `agent` (Cursor CLI 2026.12.01-2cce722) | `tool_unavailable` (quota) | The line the Cursor CLI wrote **on stderr** before exit 1 on this machine on 2026-12-02, when the weekly limit was reached. Copied verbatim. A probe with `agent -p --mode ask --trust --output-format stream-json` put only JSON system/init and user events on stdout. |
| `cursor-usage-limit-forum.txt` | `agent` (Cursor CLI) | `tool_unavailable` (quota) | The first line reported in <https://forum.cursor.com/t/cursor-agent-cli-limit-hit/128577>. A second wording of the same limit, kept because the CLI prints either one. |

The two Cursor samples feed the quota signatures in
`src/brain_train/review/runner-table.mjs`, not `RUNNER_TABLE`: the table still
has no `agent` entry, so `agent` still has no lab and no fresh-session flags.

## Quota proof reaches the classifier on the provider's own channel

`classifyProviderQuota` authorizes a review gate, so it reads only the channel
the provider itself writes, and a failing exit of that same process:

| Executable | Channel | What counts |
| --- | --- | --- |
| `agent`, `cursor-agent` | `providerStderr` | A signature anchored at the start of a stderr line. |
| `codex` | `providerEvents` | The **last** event of the structured `--json` stream, when it is a terminal error event, and either its `codex_error_info` is the signature's code or its `error.message` starts with the signature's wording. The installed 0.162.1 CLI sends the message only, so a code-only rule would leave it unable to prove its own outage. |

The runner's stdout transcript is never a channel, and a merged transcript is
never a channel. An agent inside the run writes item events and prose, so a
copy of a sample here — even byte for byte — authorizes nothing.

Everything else fails closed, and the request loop simply tries the next
reviewer: a clean exit, a timed-out dispatch, a kill (no exit code, or the
exit 1 the loop runner reports for a signalled close), a generic crash, a
network error, a signature of another executable, and a Codex error event the
run continued past. A Codex quota error that arrives with exit 0 is also not
evidence; if a release makes that the normal exit, capture it here first.

No sample exists yet for:

- a refusal (`policy_blocked`) from any runner;
- a Gemini message of any class;
- the Codex `model_not_found` error (the plan names it, but only a config
  comment mentions it, not captured output).

Add a sample here first, then its pattern. Until then those exits classify as
`failed`, and the request loop still tries the next reviewer; only the label
is less specific. A repository can add patterns without a release in
`[review.signals.<executable>]`.
