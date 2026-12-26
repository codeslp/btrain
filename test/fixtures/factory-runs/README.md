# Failed run captures

Final events of real `claude -p --output-format stream-json` runs (CLI 2.1.274),
captured 2026-12-22. `test/factory-classify.test.mjs` uses them for spec 029 FR-022.

The runs used an empty config folder and a dummy key. A local server supplied the
failure, so no account was used. The first event, IDs and usage figures are
removed. The local server's address is removed from the overload message.

| File | Local failure |
| --- | --- |
| `claude-connection-refused.jsonl` | No server on the port |
| `claude-expired-certificate.jsonl` | HTTPS server with an expired certificate |
| `claude-overloaded.jsonl` | HTTP 529 |
| `claude-signed-out.jsonl` | HTTP 401 |
| `claude-rate-limited.jsonl` | HTTP 429 without plan details |
| `claude-not-logged-in.jsonl` | No key and no login |

`codex-model-refused.jsonl` holds the last two events of a real
`codex exec --json` run (CLI 0.162.1) whose configured model was not available
to the account.

No capture exists yet of a complete event stream that ends in a real session or
weekly limit. The test builds one from the 429 capture and the real message in
`../runner-signals/`.
