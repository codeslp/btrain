# Formal advisory checks

Use this when an interrupted or concurrent operation could violate a written rule. Checks are opt-in per clone. Linked worktrees share the primary checkout's private Git storage. A finding never blocks handoff, approves a change or overrides normal peer and PR gates.

This guide covers native consumer checks. The existing [LaneLock workflow](../.github/workflows/formal-advisory.yml) has its own [test guide](../test/formal/README.md). Both use [TLC 1.7.4](https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar) with SHA-256 `936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88`.

## Try it locally

Run from an initialized btrain checkout with the formal feature enabled. The existing skill setting alone leaves this workflow off. Use a trusted JDK 17 or 21 installation and set `TLC_JAR` to the pinned tla2tools.jar or put it in `~/.btrain/formal/tla2tools.jar`. Doctor reports Java and the jar digest check separately. Nothing is downloaded. Native TLC runs require macOS sandbox-exec or Linux Bubblewrap with permitted user namespaces and a system JDK at `/usr/bin/java`. The checker uses a private working directory, a pinned jar and an offline Java launcher. It rejects I/O modules and never falls back to an unsandboxed run. Doctor checks the toolchain only. Use check to verify isolation is available.

```sh
btrain formal doctor
btrain formal init --mode advisory
btrain formal init --mode advisory --apply
btrain formal assess --lane a --base main --head HEAD
btrain formal scan --head HEAD
```

The first init previews the change. Use `btrain formal init --mode off --apply` to disable and retain receipts. These commands leave tracked files, existing hooks and LaneLock checks alone. An existing pilot still runs on commit until separately retired.

Use committed revisions. Assessment considers both sides of a change, declared dependencies and fallback directories. The heuristic looks for paired clues such as a lease and retry. It scans up to 150 source files and skips selected data directories. Missing inputs or incomplete scans warrant manual investigation. An ordinary result cannot establish safety. Scan examines the repository at one revision.

Commands emit JSON. Add `--json` for compact output. Scan, assess and check can exit 1 for reviewable findings, including a successful model with remaining review work. Read the result before interpreting the exit code.

## Let the writer find and model risks

With advisory mode on, the operator does not have to ask for a model. btrain gives the active writer the instructions at these points.

1. **Claim and dispatch.** When the task text shows a paired risk signal, `btrain handoff` and the writer's prompt tell the writer to write the structured rules. Other tasks get only a reminder to run the check in step 2. This text depends only on the task, so it repeats until the lane goes to review. Step 2 shows which findings are still open.
2. **Before handoff.** `btrain review code --lane <id> --base <base> --head HEAD` also assesses the committed diff. This finds risks that the task description did not mention. Use `--format json` to get the finding IDs, the affected files, an example machine and the exact command.
3. **Review.** The peer sees the status of each writer draft and the number of open decisions.

The writer adapts the example to a committed requirement and pipes one schemaVersion 2 object to the command.

```sh
btrain formal author --lane a --contract <finding> --base <sha> --head <sha> --source rules.md --heading Publication < machine.json
```

Use the full commit SHAs from the plan. The machine and the TLC results stay in private Git storage, so the command changes no tracked file. The rule source must be committed. If the intent is missing or conflicts, the writer records the question with `formal decide --action defer`. The writer also uses `decide` for ordinary tests, existing coverage and duplicates. The writer must never invent a requirement.

The plan ignores risk wording in test files. It gives one finding for each question and lists up to five affected files, with a total when there are more. Check every affected file and give each distinct behavior its own rule in the same machine. A decision is valid only for its commit, so the owner authors or decides again after each fix commit. This also works while the lane is `changes-requested`. If an interruption leaves a draft without its decision, run the same command with the same input to finish. If a staged draft is wrong, replace it with an explicit `decide`. If a draft was edited after it was recorded, the plan marks its finding `decide` and prints that command. If the draft file was deleted, the plan marks the finding `author` again.

If btrain cannot detect the current agent, the plan still appears and asks for `BTRAIN_AGENT`. Authoring always requires the lane owner. Peer review sessions cannot author.

The signals are heuristics. A missing finding does not establish safety. A writer draft shows only that the rule and its faulty variants behave as modeled. The implementation stays unverified, the draft approves nothing, and a finding never changes the exit status of `review code`.

## Start with intent

A dispatched writer can use author, decide and draft on its own `in-progress` or `changes-requested` lane. Use an unscoped operator session for import, activation and explicit checking. The active owner can record the decision for a finding ID. Use a unique Markdown heading in a committed source. Resolve conflicting requirements before confirming intent. For a two-worker lease where only the current holder may acknowledge, use the following example.

```sh
btrain formal decide --lane a --contract Lease --action model --source rules.md --heading Ownership --head HEAD
btrain formal draft --lane a --contract Lease --template lease --head HEAD
```

The private draft JSON includes the source hash, model, TLC configuration, intended example, mutation and checker output. Its sibling `.tla` and `.cfg` files contain the proposed inputs. This template models one takeover and late acknowledgement. It makes no progress or fairness claim. Inspect the scope, assumptions and mutant witness. Other scenarios get a writer brief when the template is omitted. No remote authoring service runs. Alternatives to `model` are `covered`, `defer` and `ordinary` with `--reason` and `--revisit`. Decisions attach to matching IDs for the same lane, owner, task and commit. They never suppress checks.

**Reconfirm after committing the implementation.** A planning decision is valid only on its original commit. Before requesting review, run assess on the final diff and repeat decide using the exact finding ID and final SHA. For example, if the assessment reports an `objective` finding, use the following commands.

```sh
final=$(git rev-parse HEAD)
btrain formal assess --lane a --base main --head "$final"
btrain formal decide --lane a --contract objective --action model --source rules.md --heading Ownership --head "$final"
```

The review packet attaches the decision only to that matching finding. Repeat for applicable contract or risk IDs after any further commits.

## Bind a reviewed candidate

Review the generated files and add them under normal file locks. For example, commit `specs/tla/Lease.tla`, `specs/tla/Lease.cfg` and this `specs/tla/contracts.json` alongside the implementation.

```json
{
  "schemaVersion": 1,
  "contracts": [{
    "id": "Lease",
    "source": [{"path": "rules.md", "heading": "Ownership"}],
    "runtime": ["worker.py"],
    "model": "specs/tla/Lease.tla",
    "config": "specs/tla/Lease.cfg",
    "obligations": [{
      "rule": "FR7",
      "invariant": "LeaseSafety",
      "mutation": ["/\\ i = owner", "/\\ i <= owner"],
      "examples": [
        {"case": "current", "kind": "positive", "expected": 1},
        {"case": "stale", "kind": "negative", "expected": 0}
      ]
    }]
  }]
}
```

Declare all relevant `dependencies` and `fallback` directory prefixes. For an optional implementation check, review a synthetic adapter at `adapters/Lease.py` under the primary Git directory's `btrain-native-formal/`. It must exercise the copied implementation and print JSON such as `{"schemaVersion":1,"observations":[{"rule":"FR7","case":"current","actual":1},{"rule":"FR7","case":"stale","actual":0}]}`. Never use real records or credentials. See [the runnable example](../test/native-formal.test.mjs).

```sh
btrain formal import --from manifest --contract Lease --adapter local
btrain formal import --from manifest --contract Lease --adapter local --head "$REVIEWED_COMMIT_SHA" --apply
btrain formal check --contract Lease --head HEAD --probe-sha "$REVIEWED_ADAPTER_SHA256"
```

Verify the full commit and adapter digest independently before substituting them. Omit `--adapter local` and `--probe-sha` for model-only work. Applying trusts that local model snapshot for future TLC runs. A tracked declaration alone cannot grant execution. For an existing machine-local pilot, preview `btrain formal import --from local-pilot`, inspect the pilot, then repeat with `--apply`. A conflicting candidate requires manual reconciliation. Imports never promote candidates. Pilot probes provide partial coverage even when they exit successfully. Implementation probes require explicit invocation and supported macOS isolation.

Local pilot import is for legacy installations only. The primary Git directory must contain `btrain-formal/profile.json` with module name `model`, invariant list `inv`, runtime paths `files`, mutation pair `mut`, document `doc` and heading `section`. Its siblings are `probe.py` and `specs/tla/<model>.tla` and `.cfg`. The default runtime is isolated. Only for an audited pilot requiring Git and Python packages, add `--pilot-runtime git-venv` to preview and apply. This permits the probe to fork, execute system Git and read the clone's Python 3.12 virtual environment packages. Verify these dependencies first.

An explicit single-contract check exits zero for a clean candidate. An absent adapter means model-only coverage. An expected adapter with no observations remains unverified.

## Review the evidence

Claim shows a planning hint. Selected checks run inline before dispatch with a 90-second scheduling budget. Setup and cleanup can add time. A shorter reviewer timeout limits scheduling. Use `--budget-ms` to shorten an explicit check. Ctrl-C requests cancellation. The CLI returns 130 for interruption and 2 for incomplete checks. Transition to needs-review assesses the committed diff, checks applicable local models and supplies a summary to the peer. Use `btrain formal show --lane a` to inspect the packet during review. An unscoped operator can recompute it with `btrain formal check --lane a --fresh`. Fresh skips receipt reuse, so implementation observations require a separate explicit probe run. Matching receipts can be reused for up to 24 hours. A stale or missing packet leaves an open question.

Inspect pin status, TLC bounds, the expected invariant failure in the negative control and separate implementation observations. A model pass can coexist with `validation_mismatch`. Cite `formal <digest-prefix>` from the summary and explain acceptance, deferral or requested changes. Use `formal <digest-prefix> accept`, `formal <digest-prefix> request changes` or `formal <digest-prefix> defer <reason>`. A missing, conflicting or stale acknowledgement leaves the formal decision unresolved. Scoped reviewers get phase statuses and search depth for their own lane. Ask an unscoped operator to confirm bounds and invariant details when only a summary is visible. Full local output can include private paths and traces. Keep it out of external prompts and PRs.

This advisory release has no automatic promotion, cross-repository sharing or enforcement. See the [release checklist](../specs/027-native-formal-verification-tasks.md) for outstanding validation.

## Generate a model from a rule

For a new workflow, ask the active writer to translate the confirmed rule into variables, actions and forbidden outcomes. The writer can include this block under a unique Markdown heading in the specification. Here the heading is `Publication`. The rule says that a document can only be sent after approval.

```btrain-machine
{
  "schemaVersion": 2,
  "actors": ["author", "publisher"],
  "variables": {"approved": [false, true], "sent": [false, true]},
  "initial": {"approved": false, "sent": false},
  "actions": [
    {"id":"approve", "actor":"author", "when":{"sent":false}, "set":{"approved":true}},
    {"id":"send", "actor":"publisher", "when":{"approved":true}, "set":{"sent":true}}
  ],
  "rules": [
    {"id":"Approval", "action":"send", "forbidden":{"sent":true,"approved":false},
     "fault":{"approved":false}, "observation":"Every sent document retains its approval"}
  ],
  "assumptions": ["Approval and sending are atomic"],
  "bounds": "A single document suffices to expose a missing approval",
  "exclusions": ["Revocation", "Eventual delivery"]
}
```

Commit the rule under the lane's normal locks. As the active owner, confirm that exact section and generate a private draft.

```sh
btrain formal decide --lane a --contract Publication --action model --source rules.md --heading Publication --machine @source --head HEAD
btrain formal draft --lane a --contract Publication --head HEAD
```

Use exactly one `btrain-machine` block in the selected section. You can also commit the JSON in a separate file and replace `@source` with its path. Without a machine or template the CLI returns instructions for the writer. It never infers missing requirements from prose.

Each variable has a finite domain of distinct nonempty strings up to 256 UTF-16 units, safe integers or booleans. Every field in `when` must match. An empty guard allows the action at any time. Each enabled action is one possible next step. Its `set` updates happen together and untouched fields keep their values. Actors label actions. Represent permissions, ownership and timing explicitly in the state. The checker assumes no fairness.

The generator explores reachable combinations and rejects any that match all fields in a forbidden pattern. The example reaches three states. For each rule, the generator finds a shortest sequence to a matching action where applying `fault` after the normal update would violate only that rule. Inspect `bundle.adapter` in the draft JSON for the steps, starting state of the last action, expected outcome and faulty outcome. The proposed observation still needs an implementation test.

TLC checks the generated model and a separate mutant per rule. A candidate requires agreement on the reachable state count and a counterexample for every intended invariant. The generator refuses unreachable actions and unsupported progress claims. Limits are 16 variables, 32 values per domain, 32 actors, 64 actions, 12 rules and 256 reachable states. Split larger problems along independent rules while preserving any shared state that affects safety.

## Draft a finite safety machine

Commit a JSON transition table alongside the written rule, then confirm both on the same revision. For example, use this table for a single-use receipt.

```json
{
  "schemaVersion": 1,
  "actors": ["client"],
  "states": ["unused", "used", "twice"],
  "initial": "unused",
  "actions": [
    {"id":"consume","actor":"client","from":"unused","to":"used"},
    {"id":"retry","actor":"client","from":"used","to":"used"}
  ],
  "rules": [
    {"id":"Once","action":"retry","forbidden":"twice","observation":"Replay updates zero rows"}
  ],
  "bounds": "Two attempts expose a duplicate",
  "assumptions": ["Each update is atomic"],
  "exclusions": ["Expiry"]
}
```

```sh
btrain formal decide --lane a --contract Once --action model --source rules.md --heading Consumption --machine once.json
btrain formal draft --lane a --contract Once
```

The writer supplies the intended transitions and the forbidden target for each fault. Check the rule map, actor assignments, excluded cases and adapter proposal against the prose. The generator accepts up to 256 states, 512 actions and 12 safety rules. It rejects explicit conflicts, progress claims, unreachable examples and reachable forbidden states. TLC must explore the expected number of states and each mutant must violate its own invariant with a witness. Compare a diagnostic retry with the previous file using `diff -u`. Append `--repair 1 --reason "…"` to draft for the first retry and use 2 for the last. Repairs retain earlier artifacts. Changing committed intent requires a new decision.

## Import and record acceptance

Omit the contract on a manifest import to preview all declarations. Apply with the full reviewed revision to stage the group atomically. Bind local adapters one at a time on initial import. Doctor reports an executable default post-commit hook as a reason to inspect existing triggers. Check custom hook paths separately.

After the peer accepts the digest and the lane reaches ready-for-pr, the unscoped owner can record a local acceptance for that revision. Use the full digest from the reviewed packet.

```sh
btrain formal promote --lane a --contract Lease --head "$REVIEWED_COMMIT_SHA" --digest "$PACKET_DIGEST"
```

Repeat with `--apply` to save the record. The command requires observed implementation examples, current receipts, matching model inputs and a peer resolution. Acceptance grants no execution privileges. A pilot cutover requires independent review of parity and rollback. To rehearse rollback, capture the hook digest, turn advisory mode off, verify the old check still runs once and compare the hook digest. Re-enable only after resolving discrepancies.

## Switch a legacy pilot and rehearse recovery

Run `btrain formal migrate` from the target clone before enabling native checks. The preview identifies the current revision and the digests of the hook, candidate and probe. Compare the legacy and native results for this revision. Review the hook, model and synthetic probe independently and record the owner's approval. Use `--pilot-runtime git-venv` consistently for a reviewed probe requiring that environment.

```sh
btrain formal migrate --head "$REVIEWED_HEAD" --hook-sha "$HOOK_SHA" \
  --candidate-sha "$CANDIDATE_SHA" --probe-sha "$PROBE_SHA" --apply
btrain formal doctor
btrain formal migrate --rollback
btrain formal migrate --rollback --apply
```

Only the stock v1 post-commit script in the default Git hook directory is eligible. The switch requires a fresh pin, bounded pass, expected counterexample and successful isolated probe. The probe remains partial. A private journal and backup under the common Git directory support recovery after interruption. Verify the restored hook digest against the preview and confirm native mode is off. Run the preview and reviewed switch again for the final activation. Resolve any changes to the hook or policy before retrying recovery. Leave the previous trigger authoritative whenever checks disagree.

## Observe imported pilot rules

A successful legacy process exit gives partial coverage. For structured results, install a reviewed JSON file under the common Git directory at `btrain-native-formal/adapters/<id>.pilot.json`. It contains `schemaVersion` 1, `contractSha` (SHA-256 of the imported contract serialized with JavaScript `JSON.stringify`), `source` (isolated Python) and `obligations`. Give each imported invariant exactly one `rule` of the same name and distinct `examples` with a `case`, `kind` and `expected` value. Include both positive and negative cases for each rule.

Review the actual code and its data sources. Hash the entire parsed adapter with the same serialization. Run `btrain formal check --contract <id> --head HEAD --probe-sha <digest>`. The adapter must print JSON with `schemaVersion` 1 and an `observations` array of `rule`, `case` and `actual` values. Missing results stay partial. Disagreement produces a validation mismatch. Run again without the digest to verify receipt reuse. A changed adapter requires fresh authorization. For a disposable external fixture, regenerate its snapshot-bound observations before each explicit run. Never reuse expired reports.

Rollback preserves the structured file. A later migration rehearses only the original legacy probe on both sides of the switch. Run the structured check separately after activation. Handoffs can reuse current receipts but cannot launch the adapter. Observed implementation cases still require independent semantic review. No pilot gains enforcement or automatic acceptance.
