# Private-channel replay for Spec 025 T003

Only a person using the real app in a private test channel can supply these
six captures. Keep raw responses outside the checkout. Before copying any
data here, replace all identifiers, names, timestamps, URLs and unrelated
text with fake values consistently across the two responses. Check nested
blocks, profiles, attachments, metadata and pagination tokens too. Never
include credentials. Keep the Slack field structure and text markup.

Each file is one JSON object with three keys.

- `history` holds the sanitized successful conversations.history body.
- `replies` holds the corresponding conversations.replies body including
  the parent. Use the parent timestamp when fetching the thread.
- `targetTs` is the replacement timestamp string for the message under test.

Include the parent in both responses and the target in replies. Include
the target in history for every case except ordinary thread approval.
Keep each target unique. Use `U0000OPER` for the operator and `U0000FAKE`
for the bot. Preserve Slack's escaping, links, thread fields and app markers.

| File | Action in the private test channel |
| --- | --- |
| `mention.json` | Type a top-level mention of the bot with a short question. |
| `files.json` | Type the three-line command below. Keep Slack's link markup on README.md if present. |
| `approve.json` | Type just `approve` as an ordinary thread reply. |
| `app.json` | Capture a top-level message posted by an app as the operator, including its app_id. |
| `broadcast.json` | Type `btrain> status` as a thread reply and also send it to the channel. |
| `code.json` | Type `btrain> status` inside a triple-backtick code block. |

Use a channel with command execution disabled and no pending proposals.

```text
btrain> start owner=codex
task: docs
files: README.md, src/x.py
```

Run `node --test test/slack-inbound.test.mjs test/slack-grammar.test.mjs`.
Missing captures are skipped individually. A malformed capture or failed
assertion fails the suite. The synthetic controls always run independently.
Review the provenance and sanitization of each capture before accepting T003.
