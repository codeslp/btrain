# 027 — Native formal verification implementation plan

[Requirements](027-native-formal-verification.md) · [Tasks](027-native-formal-verification-tasks.md)

## Baseline and design decisions

Baseline `0364666`. The feature registry in `src/brain_train/repo_mode.mjs` controls skill installation. `scripts/formal_contracts.json` selects LaneLock. `scripts/formal_advisory.mjs`, `scripts/formal_cache.mjs` and `scripts/tla_pin.py` provide selection, caching and section hashing with btrain-specific assumptions. Keep the existing invocation and its fixtures green. Introduce a versioned adapter for it before considering replacement. Do not depend on a consumer copying scripts or installing btrain's npm test suite.

The local prototype proved that small models, negative controls and targeted probes can run across four consumers. Its post-commit trigger misses pre-code planning and peer dispatch. Its one-profile layout, implicit dependencies and machine-specific installation are migration inputs. Use native handoff integration instead of installing another Git hook.

Unblocked surfaced copies of the formal skills and differing consumer conventions. It did not establish a shared runner contract. The sources above and the four local pilots ground this proposal. Spec Kit can feed the same planning API as a plain written rule.

## A · Control plane and storage

Add a `formal` command group in `src/brain_train/cli.mjs` backed by focused modules under `src/brain_train/formal/`. Keep selection and policy pure. Inject Git, clock, process, generator and evidence storage. Additive configuration defaults to `[formal].mode = "off"` with optional `"advisory"`. Require the existing features flag too. A legacy true default never enables automation on its own. Resolve effective policy from trusted local configuration and accepted base. Changes proposed in the patch may narrow execution, never expand it.

| Proposed command | Contract |
| --- | --- |
| `btrain formal doctor` | Report mode, storage, tools, supported adapters, missing trust and double triggers without installing anything |
| `btrain formal init --mode advisory` | Preview paths and policy. Require `--apply` to write. Idempotent and reversible |
| `btrain formal scan --repo .` | Read-only inventory of candidate workflows and coverage gaps. No provider by default |
| `btrain formal assess --lane a` | Provisional packet at planning, committed assessment with `--base` and `--head` |
| `btrain formal decide --lane a --contract delivery-lease --action model` | Record confirmed source and owner disposition. Require reason and revisit condition for deferrals |
| `btrain formal draft --lane a --contract delivery-lease` | Require confirmed source and permitted writer. Stage artifacts and explain changes |
| `btrain formal check --lane a --head HEAD` | Check affected contracts. Allow explicit `--contract` and `--fresh`. Respect adapter authorization |
| `btrain formal show --lane a --contract delivery-lease` | Display receipt, limits, trace and reproduction instructions. Mark moved heads |
| `btrain formal import --from local-pilot` | Inspect local data and print migration diff. Require `--apply` for staging only |

Every command supports versioned `--json`. Exit 0 for completed inspection or successful checks, 1 for findings, 2 for invalid or incomplete execution. JSON distinguishes skip, disabled and pass. A CLI exit never grants approval.

For tracked projects propose `specs/tla/contracts.json` and named model/config pairs. Local projects use the common repository's ignored btrain storage. Store candidates, logs, reports and locks privately under the repository identity resolved by btrain. Use opaque IDs for artifacts. Verify canonical paths, file types and size limits. Reject paths escaping the repo, symlink escapes, duplicate IDs and unknown schema versions. A clone never inherits a local execution grant.

## B · Assessment and authoring

At planning, read the delegation packet, locked paths, explicit source anchors and approved contract index. Before review, compute both sides of the recorded Git diff, including old paths for moves and deletions. Build the reverse dependency index across all contracts. Expand shared modules and configured fallback directories. When impact cannot be narrowed, select the affected family conservatively and expose the uncertainty. Inspect added callers and new state transitions outside known globs for uncovered behavior. Never run arbitrary project discovery code.

Record per recommendation `id, revision, rule, anchors, matchedPaths, actors, actions, hazardTrace, property, alternatives, disposition, revisitWhen`. For novel work require a state-changing operation plus a failure mechanism or a concrete source obligation. A deterministic scanner proposes findings first. A permitted model may enrich sanitized candidates. Provider loss leaves deterministic results and explicit uncertainty. Route decisions through the owner-facing CLI and store them as scoped events. Reuse candidates across retries by stable identity.

Example proposed contract entry for a hypothetical service

```json
{
  "schemaVersion": 1,
  "id": "delivery-lease",
  "source": [{"path": "specs/delivery.md", "heading": "Lease ownership", "rule": "FR-7"}],
  "model": "specs/tla/DeliveryLease.tla",
  "config": "specs/tla/DeliveryLease.cfg",
  "runtime": ["src/queue/ack.ts", "src/queue/claim.ts"],
  "fallback": ["src/queue/"],
  "dependencies": ["schema/jobs.sql", "package-lock.json"],
  "obligations": [{
    "rule": "FR-7",
    "invariant": "OnlyCurrentHolderAcknowledges",
    "actions": ["Claim", "Expire", "Reclaim", "Acknowledge"],
    "negativeControl": "omit-owner-check",
    "adapter": "delivery-fixture",
    "observation": "affectedRows"
  }]
}
```

The active writer generates the files through the normal agent workflow. The CLI prepares a structured brief, validates returned artifacts and supplies bounded diagnostics to that writer. A model endpoint is optional. Without a writer or permitted generator, keep the brief pending and support manually authored files.

The trusted registry resolves adapter IDs to approved argument vectors and isolation profiles. An ID in a proposed manifest carries no permission. Draft a rule map before generating TLA+. Enumerate preconditions, effects, unchanged variables, linearization points and excluded events. For the example, use two workers, one job and at least two lease generations. Demonstrate a successful acknowledgement and the attempted stale one. Run a mutant against an isolated copy. Require the intended invariant and a witness reaching the disputed action. Preserve originals and the failed trace when repair limits expire.

Use the current writer lane and rescope before promoting staged files into its diff. Peer review covers the proposal, generated artifacts and implementation together. Tracked contracts become authoritative only through the repository's normal approval and landing path. For local storage require an independent recorded acceptance of the exact manifest and artifact digests before atomic promotion. If independent review is unavailable, retain a candidate.

## C · Evidence pipeline

1. Resolve immutable base and head, full affected set and accepted policy. Hash the inputs before execution. Separate per-contract work from the lane's review request.
2. Check prose ranges and pins. Check model structure and coverage. Run TLC in a private directory with a verified tool digest and paired configuration. Forbid executable extensions and unsafe file access. Parse completion, invariant failures, trace, explored states, depth and resource exhaustion. Process exit alone is insufficient.
3. Run controls separately. Capture action sequences using symbolic actors and synthetic identifiers. Invoke the authorized adapter in an isolated clean snapshot with no credentials, network or production state. Validate the adapter's structured observations against each rule. In the example require zero rows updated by A and one by B. Treat missing observations as partial. No isolation means no execution.
4. Key the work lock by repository, contract, phase and input digest. Use nonce ownership, heartbeat and conservative reconciliation as in [026](026-harness-evolution.md). Never hold the handoff lock during a check. Waiters observe. Reuse a finished phase only after checking its receipt, output digest, applicability, trust and expiry. Start with a 24-hour maximum, shortened by local policy. Give each execution an absolute deadline. Initial ceilings are two simultaneous checks, five minutes and 512 MiB per checker, 1 MiB of retained diagnostic text per stream. Mark truncation. Preserve a bounded structured witness. If a witness cannot be retained, record the failure and evidence gap.
5. Stage results privately, verify inputs again and atomically publish. An interrupted or superseded worker cannot publish current success. Maintain a manifest digest for the ordered set of results. Preserve independent findings even when another check fails.

A phase receipt includes schema, repo ID, contract and obligation IDs, phase, input and output hashes, execution commit, tool versions and digests, trust policy, environment fingerprint, seed, limits, actual timing, counts, observations, verdict and trace handle. The review binding adds claim ID, request and attempt when available, reviewed base and head, assessment digest, ordered receipts and disposition. Checkpoint logic in `review/checkpoint.mjs` currently supports scoped test commands. Reuse its evidence rules without broadening its command allowlist. Never accept a foreign unsigned report as local success.

## D · Peer review and exact-head behavior

The pre-handoff skill calls the native assessment and check once. The underlying `needs-review` transition must also handle callers that skip the skill. Reuse fresh work or publish a pending or unavailable summary within the remaining budget. A pending result is visible to reviewers. Require explicit advisory disposition of remaining gaps at verdict time. No waiting indefinitely for unavailable tools.

Use one renderer for structured handoff, CLI and `buildReviewerDispatchPrompt` in `local_review.mjs`. Bind the digest to the active review attempt on dispatch. Recheck under the handoff lock via the continuity guard before accepting a disposition. Late evidence changes invalidate the old disposition, prompt the live peer to refresh and preserve completed work. A changed revision follows existing re-review rules. Never mark findings resolved from a report-only runner. PR checks independently bind the exact remote head under existing repository policy. No external destination receives local-only evidence without explicit authorization.

## E · Rollout and rollback

| Pilot | First modeled risk | Evidence required before expanding claims |
| --- | --- | --- |
| ai_sales | Single use and expiry of reset tokens | Synthetic predicate checks are partial. Exercise concurrent consumption through the store on disposable PostgreSQL before claiming transaction coverage |
| CallieBrain | Fresh runs survive repair, stale remote runs stay unknown | Run ledger fixtures only. Reproduce competing closes. No nightly command, live sources or wiki writes |
| BrianBrain | Receipt-based selection survives restart | Vary content independently of timestamps and replay packet selection after restart |
| MiniBrain | Approval cannot use obsolete evidence or publish twice | Exercise approval races, changed evidence and interruption between commit and publication |

Pilot names identify scenarios only. Keep actual profiles, private paths and evidence in their own repositories. Ship synthetic fixtures upstream. Require parity of rule mapping, outcomes and gaps on both passing and faulty examples. Preserve any stronger existing check. On divergence leave the pilot authoritative. For approved cutover disable only the identified pilot trigger, retain a recovery record, verify one native invocation and restore the previous trigger if verification fails. Rehearse disabling native checks while retaining model history. Required enforcement is a separate design decision.
