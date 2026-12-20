---
name: clean-room-rebuild
description: Rebuild the behavior of an existing product, API, or feature in our own stack without copying its code, text, or assets. Use when the user asks to clone, replicate, reverse engineer, rebuild, or "make our own version of" a SaaS app, web UI, protocol, or API, or to copy the 20% of an incumbent product that matters. Runs a legal gate, black-box observation into a labeled behavior spec, a spec firewall, an obligation ledger, a test-first build in a separate session, and a parity check. Not for explaining a binary you own (use reverse-engineer-anything) or for ordinary feature work.
---

# Clean-Room Rebuild

## Goal

Ship our own implementation of a target's *behavior*, with proof that it behaves the same where it must, and a record that shows nothing protected crossed over. Copyright protects expression (code, text, images, distinctive look). It does not protect function, methods of operation, or ideas. The method below keeps us on the function side and makes that provable.

The method has two sides with a wall between them:

- **Study side.** Observes the target. Writes a behavior spec. Never writes product code.
- **Build side.** Reads only the reviewed spec. Never sees the target, its captures, or its code.

In btrain, run each side in its own lane, owned by different agents (for example Claude studies and Codex builds). One agent may not hold both roles for the same target.

## Rules

- **Prefer integration over cloning.** If the target has a public API, an export, a webhook, or an open data format that does the job, stop and propose the integration. A rebuild is for the case where the incumbent is too costly, too clunky, or missing the feature.
- **Scope to what matters.** Name the features to rebuild before observing anything. "Every feature" is not a scope.
- **Our account, our data, normal use.** Observe only through an account we hold lawfully, with test data we own. No fake or extra accounts. No other customers' data.
- **No circumvention.** Never bypass auth, paywalls, rate limits, bot detection, CAPTCHAs, DRM, or license checks. Never fuzz or load-test a production service we do not own. Fuzz only our own build.
- **No decompiling into the build.** Decompiled code, minified bundles, and source maps may be read on the study side only when the ToS and law allow it, and only to describe behavior in prose. Nothing from them goes into the spec as code.
- **Agent calls are not a data pipeline.** Fetch public docs, help centers, and changelogs with deterministic scripts. Use the agent to read and summarize what was fetched, not to crawl.
- **Fail closed.** Unknown, skipped, truncated, or contradictory evidence never counts as a pass.
- **Stop and ask** when the ToS forbids reverse engineering, scraping, or competitive use, when authorization is unclear, or when the target holds personal data you would have to look at. Record the human's decision in the provenance log. A human decision never unlocks the circumvention rule above; that one is a hard stop.

## Workflow

Use two folders that do not overlap, so each side can lock its own:

- **Study folder**, outside the shared repo and outside the build sandbox: `legal-gate.md`, `provenance.md`, `spec.md`, and `captures/` (reduced HARs, screenshots, scenario scripts). The study lane picks its location and records it only in the study lane. This skill names no default location, because the build session reads this skill too. The build session must not be able to list or read the folder's parent. Name the folder with an opaque `<study-id>`, not the target's name, so the build session cannot work out its path from the spec title. Keep captures and screenshots here only; they never enter the repo.
- **Build folder** `<build-folder>` in the repo, for example `research/rebuilds/<target>-build/` (or under `specs/` in spec-driven repos): a copy of the approved `spec.md`, its `spec.sha` hash file, and `ledger.md`. The build side reads only this folder and the product code, never the study folder.

Never write the study folder's path into anything the build session loads: the build folder, the build lane's handoff, the PR, or product code. Name it only in the study lane.

Check PR flow before the first claim. It is on only when `.btrain/project.toml` sets `[pr_flow].enabled = true` and does not set `[features].pr_flow = false`. In either mode, every lane in this skill commits on its own branch, never on the base branch, so only reviewed work reaches the base. With PR flow on, peer `btrain handoff resolve` moves a lane to `ready-for-pr`, and the lane keeps its locks until its PR merges. With PR flow off, peer `btrain handoff resolve` is final and releases the lane's locks; the lane owner then merges the reviewed commits into the base branch the way the repo merges reviewed work, and pushes the base branch. The build lane is the exception in both modes: it is published only by squash (Phase 5), never by a merge commit or a rebase merge, whatever the repo's usual merge style. The steps below say where the two modes differ.

### Phase 0. Intake and legal gate (study side)

1. Ask for, or find in the conversation: the target (product, version, URL), the exact features to rebuild, our target stack, and any docs, HAR files, logs, or screenshots the user already has.
2. Check for an integration path first: public API, exports, webhooks, data formats. If one covers the scope, recommend it and stop unless the user still wants the rebuild.
3. Fill [references/legal-gate.md](references/legal-gate.md): which ToS we accepted, the clauses on reverse engineering, scraping, and competitive use, the account used, and the source of every input. A **hard stop** answer ends the work. Any other red answer stops the work until a human decides.
4. Open `provenance.md`: a dated, append-only log of every input, who saw it, and every artifact that crossed the wall.

### Phase 1. Black-box observation (study side)

1. Write a question checklist: for each in-scope feature, what must we know (inputs, outputs, states, errors, permissions, limits) and what evidence would answer it.
2. Read public sources first: docs, help center, API reference, changelog, videos, published specs. Then observe the running product through our own account.
3. Record each user flow as a Playwright scenario with stable step IDs. Record a HAR of the scenario (`recordHar`). Take screenshots of each state.
4. Reduce captures before they are kept. Strip cookies, auth headers, tokens, and storage values. Reduce JSON bodies to field names and types. Group requests into `METHOD origin /path/{param}` templates. Never commit a raw HAR.
5. Write `spec.md` with [references/behavior-spec-template.md](references/behavior-spec-template.md). Describe behavior in our own words: features, routes, UI state machines, API surface, validation, error and empty states, permissions, limits. Label every claim **observed**, **inferred**, or **unknown**, with an evidence reference (scenario step, screenshot, doc URL).
6. Mark each observed quirk **keep** (users rely on it) or **drop** (bug we will not copy). A characterization test locks in what it sees, so decide before the build side tests it.
7. Revisit the checklist. Mark each question answered, partial, or unresolved. Do not call the spec complete while an in-scope question is unresolved; move it to an explicit open item.

### Phase 1.5. Spec firewall (a third agent or the human)

A reviewer who is neither the study author nor the builder checks `spec.md` for leaked expression:

- copied sentences, labels, or help text beyond short functional names;
- code, CSS values, SQL, regexes, or config lifted from the target;
- images, icons, fonts, or other assets;
- a description of distinctive look (trade dress) instead of function;
- any credential, token, or personal data.

Fix and re-review until clean. Record the approved spec's content hash (`git hash-object spec.md`) in `provenance.md`. Then the firewall reviewer copies `spec.md` into the build folder and writes the same hash to `spec.sha` beside it. Only that version crosses the wall.

- Only the firewall reviewer writes `spec.md` and `spec.sha` in the build folder, and it writes `spec.sha` only after comparing the copy with the hash in `provenance.md`. So `spec.sha` is the firewall reviewer's confirmation. Each issue or re-issue is its own short issue lane: the firewall reviewer claims exactly `<build-folder>/spec.md` and `<build-folder>/spec.sha`, commits both in one issue commit, and takes that lane through review until its locks are released. With PR flow on, that is when its issue PR merges. With PR flow off, it is the peer's `resolve`, and the firewall reviewer then merges the issue commit into the base branch and pushes it right away, because the pair is unlocked from `resolve` until that merge. No lane other than an issue lane ever claims either file. Do not open the next issue lane until the issue commit is on the base branch. The build lane then merges the base branch to pick up the issued spec. The build lane does not lock or edit either file, so a re-issued spec never overlaps its locks. A mismatch, or any change to either file, is fixed only by a new firewall issue, never by editing `spec.sha`.
- Before using the spec, the build side checks its copy against `spec.sha` in its own folder, never against the study folder. A mismatch stops the build side until the firewall reviewer re-issues the spec. Matching files only show that the pair agrees. Only issue lanes edit the pair, and their commits reach the base branch only after the issue lane's peer review (through a merged issue PR with PR flow on, or merged by the firewall reviewer after `resolve` with PR flow off), so the build side also checks that the last commit to touch the pair is already on the base branch, that the working files have no uncommitted changes, and that they match the base branch's current pair, so a superseded issue fails. That holds after a squash or rebase merge too, and needs no Git author, which any session can set. The build lane records these checks in its `Verification run` as its own checks; that record is never the firewall reviewer's confirmation:

  ```bash
  test "$(git hash-object <build-folder>/spec.md)" = "$(cat <build-folder>/spec.sha)"
  git diff --quiet HEAD -- <build-folder>/spec.md <build-folder>/spec.sha
  git fetch origin <base>
  git diff --quiet "origin/<base>" -- <build-folder>/spec.md <build-folder>/spec.sha   # the current issue, not a superseded one
  issue=$(git log -1 --format=%H -- <build-folder>/spec.md <build-folder>/spec.sha)
  git merge-base --is-ancestor "$issue" "origin/<base>"   # reached the base after the issue lane's review
  ```

- At each issue or re-issue and at close-out, the firewall reviewer compares the build folder's `spec.sha` and `git hash-object` of its `spec.md` with the hash in `provenance.md`, on the study side, and records the result in `provenance.md`. The build side never writes `spec.sha`, so a matching pair whose last commit reached the base branch after the issue lane's review means the firewall reviewer confirmed that version.

A content hash names the spec without depending on the commit that records it.

### Phase 2. Architecture and obligation ledger (build side)

1. Split the spec into modules, each with a strict input/output contract (zod, pydantic, or typed interfaces) and a dependency graph that sets the build order.
2. Write `ledger.md` in the build folder with [references/obligation-ledger.md](references/obligation-ledger.md). Each spec claim to reproduce becomes an obligation with an ID, an owning module, the case types it needs (positive, negative, malformed, empty, permission-denied, concurrency, cancellation), and its fixtures. An obligation closes only when a passing test names its ID.

### Phase 3. Implementation loop (build side)

The build session must not see the target. Deny it the target's domain, for example in the build session's `.claude/settings.local.json`:

```json
{ "permissions": { "deny": ["WebFetch(domain:target.example)"] } }
```

Use the equivalent setting for other agents (a browser blocklist).
This deny pattern is advisory: the build agent can edit its own `settings.local.json`. The wall holds because the study folder is outside the repo and the build sandbox, its path appears nowhere the build session reads, and the spec firewall review (Phase 1.5) and the parity reviewer check what crossed it. Do not add a deny rule that names the study folder's path: the rule itself would tell the build session where to look.

For each module in build order:

1. Write the tests for its obligations first. Run them and see them fail.
2. Write the code from the spec and contracts only.
3. Run the tests. On failure, read the output, find the mismatch, fix, and run again. Loop until every obligation for the module passes.
4. If the spec is wrong or silent, do not guess from memory of the target. File a question to the study side and wait for a spec revision through the firewall.

### Phase 4. Reconciliation and parity (both sides, through the wall)

1. Wire the modules together. Run end-to-end Playwright tests against our app.
2. The study side alone runs the same scenarios against the target and against our build, compares the reduced captures and screenshots, and writes **divergence descriptions only** (never target captures). Divergences go through the Phase 1.5 firewall checks before they reach the build side, the same as a spec revision, because they can carry the target's wording.
3. Close or explicitly accept each divergence. Unknown or truncated comparisons do not pass.

### Phase 5. Distinctiveness and close-out

1. Give the rebuild its own name, branding, and copy. If the repo has a voice or brand skill, write user-facing copy with it.
2. The firewall reviewer (never the build side, and never the study author, who does not write product code) scans our code and UI strings against the study-side captures for long verbatim matches. A long match is the target's expression, so nothing about it goes to the build side: not the text, not file paths or line numbers, not the patch. In either PR-flow mode, the rewrite happens in the build lane itself, before that lane goes to review. With PR flow on, the build lane keeps its locks until its PR merges, so no separate lane could lock those files. With PR flow off, a separate lane after `resolve` would leave the matched lines in reviewed, mergeable history. So: when the build session has finished, it reassigns the build lane's owner to the firewall reviewer before it stops (btrain lets only the current owner change the owner) and, in the same command, name a reviewer who is neither the firewall reviewer nor a build author (`btrain handoff update --lane <id> --owner <firewall reviewer> --reviewer <other peer>`), because btrain refuses an owner who is also the lane's reviewer. The build session stops. Inside the build lane's existing locks, the firewall reviewer rewrites each match that is not a short functional term, in our own words. The matched text is in the branch history twice: as added lines in the build commits and as deleted lines in the rewrite commit. Phase 5 runs after the build session has finished. From the scan on, no build session may read the branch's history or diffs (`git show`, `git log -p`, `git diff <base>...<head>`, the PR diff or commits tab), for build commits and rewrite commits alike. In the same lane, and before the lane goes to review or to a new builder, update any test or fixture that asserts a rewritten string, then run the full suites on the rewritten tree; a failure that needs a behavior change goes back to a new build session as a spec question, never with the matched text. The firewall reviewer, as the lane's owner, reassigns the build lane to that new builder in one command (`btrain handoff update --lane <id> --owner <new builder> --reviewer <other peer>`) so it can edit the locked files; it starts from the current tree and follows the history ban above. That session's commits are new code, so after it finishes, it reassigns the lane back to the firewall reviewer the same way before it stops, then repeat the scan, the rewrite and the full suites over the whole tree. That other peer reviews the lane only after a scan with no new matches and a passing suite run on the rewritten tree. Publish only the rewritten tree, after a scan with no new matches and a passing suite run on that same tree: squash-merge the branch after the rewrite, never with a merge commit or a rebase merge (a squash-merged PR, or, when the repo merges without a PR, `git merge --squash` into the base branch, then one commit and a push of the base branch), so the published history never carries the matched lines, and then delete the unsquashed branch. With PR flow off, the build lane's `resolve` releases its locks, so squash, push and delete the unsquashed branch right away, before any other lane claims those files. If the branch had a pull request, squashing does not remove its refs, so a later build session must not fetch `refs/pull/<n>/head` or the deleted branch. If build work on those files must continue later, start a new build session from the published tree, and do not tell it which lines the rewrite changed.
3. Revisit the Phase 1 checklist and the ledger. Report answered, partial, and unresolved items honestly.
4. After the squash merge, close `provenance.md` with a dated closing entry: the spec content hash the build used, the commit the build branched from, and the published implementation commit, which is the squash commit from step 2. `provenance.md` is outside the repo, so it can name that commit. Never record the pre-squash branch head anywhere: it is the history later build sessions must not read. A handoff field written before the merge cannot hold the squash commit, so if the PR description should name it, edit the description after the merge.

## Acceptance checks

- The legal gate is filled, no hard-stop item is red, and every other red item has a recorded human decision.
- Every spec claim has a label and an evidence reference. No raw HAR, cookie, token, or personal data is committed.
- The firewall review passed, the spec's content hash is in `provenance.md`, and the firewall reviewer recorded that the build folder's `spec.sha` and `spec.md` match it.
- The study folder is outside the repo, and its path appears nowhere the build session reads.
- Every in-scope obligation has an owner, fixtures for each required case type, and a passing test that names its ID.
- End-to-end parity has no unexplained divergence.
- The verbatim-match scan is clean, no matched target text reached the build side, no build session read the branch's history or diffs after the scan, and the matched lines were rewritten before the squash merge that published them.
- The study and build sessions were different agents, and the build session never had the target in context.

## btrain handoff

- The study folder is outside the repo, but a lane claim needs `--files` and a handoff needs a repo diff. So the study lane locks and commits one status file that no other lane uses, `clean-room/<study-id>.md`. It holds only dated status lines and the spec content hash, never anything about the target, the study folder's path, or the captures. Build lane locks `ledger.md` in the build folder `<build-folder>` plus the product code and tests, but not `spec.md` or `spec.sha`. Each issue lane locks only `spec.md` and `spec.sha`. With PR flow on, it holds them only until its own PR merges. With PR flow off, it holds them until its peer resolves it. Phase 5 adds no lane: the firewall reviewer takes over the build lane and its locks, so no two lock sets overlap.
- Study lane hands the firewall review to a reviewer who is not the builder. The build lane's `Verification run` field records the `spec.sha` check it ran.
- Put open spec questions in the build lane's `Remaining gaps`, not in a side channel.

## Related skills

- `reverse-engineer-anything`: rea's evidence-first study method for shipped binaries, packages, bundled JavaScript, and pages you own. Study side only.
- `test-writer`, `integration-test-check`, `tessl__webapp-testing`: build-side tests and Playwright scenarios.
- `secure-by-default`: any rebuilt auth, permission, or mutating route.
