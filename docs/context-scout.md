# Context-scout · Beta

Search tracked working files from a local Git checkout with Node and Git. No btrain initialization, account, optional index or service is needed. The command reads current files, including uncommitted edits. It reports leads without executing the project. Ordinary searches are unsaved. On POSIX systems you can explicitly save a private investigation.

## Try it

From the btrain checkout, run the executable directly or pack the current branch and install it in an isolated prefix. These examples assume a POSIX shell. Before packing, install the locked dependencies with `npm ci --offline --ignore-scripts` using a populated npm cache. The tarball bundles Acorn 8.19.0 for offline use.

```sh
./src/context_scout/cli.mjs scout --task "How does btrain recover a failed reviewer?" --explain

prefix=$(mktemp -d)
archive=$(npm pack --offline --ignore-scripts --silent --pack-destination "$prefix")
npm install --offline --ignore-scripts --no-audit --no-fund --prefix "$prefix" "$prefix/$archive"
scout="$prefix/node_modules/.bin/context-scout"
"$scout" scout --repo . --task readReviewerRecovery --mode exact --json
"$scout" scout --task "delivery retry" --scope agentchattr --scope src --limit 3
"$scout" scout --task '"context-scout"' --scope .agents/skills --explain
```

Use `--repo` with any permitted checkout or nested directory. Each `--scope` is relative to the worktree root. Multiple scopes form a union. Omit them for the full eligible tree. The default limit is five files, configurable from 1 to 20. Each file contributes one primary line.

Use `--candidates --json` for additional locations in JavaScript, TypeScript and Python files. Each `sources[].candidates` list starts with the selected line and includes up to seven more distinct lines. Entries contain a line number, a role and sometimes an enclosing block. They carry no code text or verification credit. Missing lists mean only the selected line is available. Exact, quoted and syntax-off searches skip generation. The progressive preview omits alternatives.

For production code, the first three choices include the selected line and up to two statements from its function. Other functions can fill remaining slots. If no function was located, `role: "lexical"` marks possible branches, assignments or calls within 12 lines of the original hit. These can cross a function boundary or land in non-executable text. They never expand the primary citation. Test choices retain their separate order.

If a multi-term discovery search has spare slots, `basis: "nearby"` means two different query terms appeared up to 12 lines apart. See `contextLine` and `contextTerm` for the second match. A `counterpart` is a test with a query term whose conventional name matches exactly one primary source basename, including its extension. For example, `test_export.py` can suggest a test for `export.py`. These weaker leads appear after ordinary results. Exact, quoted and history searches skip this step. Use `--explain` or JSON to inspect the basis.

Use `--progressive --json` to stream newline-delimited JSON from one scan. Try it from the installed prefix.

```sh
"$scout" scout --task "Where does delivery retry?" --progressive --json
```

The optional `phase: "preview"` record contains the first primary lexical match in inventory order. It is partial and unverified. It may refer to a different file or line than the final result. Alternatives and skipped searches never trigger a preview. Wait for `phase: "final"` and check its gaps, even if a preview arrived. The final record uses the ordinary ranking, scope and budget. If the process fails before that record, discard the preview. Compact mode affects the final result only. Progressive mode cannot be combined with `--read-limit`.

For a quick partial search, try `--read-limit 128`. This limits file opens after applying eligibility and scope checks. When the eligible set exceeds the limit, scout orders paths by distinct matching terms, preserving inventory order on ties. It still lists the repository. Skipped binary and oversized files consume slots. Check `counts.omitted`, `partial` and the reported gaps. A missing hit in a partial scan leaves the question open. Omit the flag to search the full eligible set under the normal time and byte limits. The range is 1–10,000 and history requires a full scan.

| Search mode | Behavior |
| --- | --- |
| `auto` (default) | A single identifier requires a case-sensitive whole token. A double-quoted phrase requires the literal sequence. Other questions use discovery. After a multi-part identifier misses, related terms can appear separately under alternatives. |
| `exact` | Require a whole identifier or literal substring, including punctuation. No stemming or alternatives. Pass the phrase as a single shell argument without extra quotation characters. |
| `discover` | Split identifiers and rank lexical overlap with the line, path and declaration. Double-quoted fragments remain required. A reference may be more relevant than the top definition. |

Use `--explain` for the lexical basis, terms and verification limits. A definition is a syntactic hint. A reference can occur in a comment. Documentation can describe an obsolete rule. A candidate test has not been run. Read the cited file and line before using a result.

### Inspecting statements and assertions

For unquoted discovery, scout retains up to three source candidates and three tests from the same scan across JavaScript, TypeScript and Python. It examines up to 64 KiB per candidate, using a single declaration window for large JavaScript or TypeScript source files. Traversal stops above 16,000 nodes. TypeScript that requires stripping depends on Node's optional type stripper, which can emit an experimental warning. Python uses indentation and naming conventions for function and test boundaries. A Python definition can move to a guard, return, raise, assignment or call that matches terms beyond the function name. It skips apparent nested helpers, comments and triple-quoted strings. This lexical heuristic can miss continuations and unusual indentation. A Python `check` indicates assertion-like text only. Other languages keep lexical results. A parse failure preserves the lead with `syntax: "fallback"`. Use `--no-syntax` to skip refinement.

A `statement` lead keeps `definitionLine` and moves the citation to a matching condition, exit, initializer, assignment or call inside the function. Words beyond the function name receive more weight. A multiline expression can point to the strongest operand line. Parsed comments are masked before scoring. A controlling branch can also carry an `effectLine`. JavaScript and TypeScript scoring includes computed assignment values and standalone awaited calls.

An `assertion` lead points to the actual operand of a supported assertion on a named import’s return value. If the check begins on a different line, `assertionLine` preserves that location. A test title matching at least two question terms helps choose between blocks. Within equally relevant blocks, direct checks take priority over checks reached through a variable. Scout can trace one direct or awaited call through a preceding `const` in the same block. When the call and assertion span different lines, `callLine` records the call. Scout ranks the actual operand by question terms, ignoring diagnostic messages. It recognizes selected Node assert forms and called expect matchers. It receives preference within reserved test slots. Aliases, mocks, shadowing and callback structure can defeat these heuristics. Inspect the actual condition and test expectation. Neither label establishes execution or coverage.

Where possible, `block` identifies a function or test by kind and inclusive start and end lines. A sibling function sharing the matched name terms can win on body evidence. Explicitly naming the original function prevents that switch. `span` cites up to seven contiguous lines inside the block around the primary line. These are coordinates only. Use the original path and line as the stable citation within the result. Exact and quoted requests bypass refinement. Nested functions, dynamic tests, decorators, large files and unusual formatting may leave only a lexical lead.

Use `--compact --json` to refer to sources and commits as `s1`, `h1` and so on within one response. Keep the response with its citations. The handles expire with it. Compact mode retains paths, lines, commit hashes, gaps and verification status, omits ranking details and cannot be combined with `--explain`.

### Questions and criteria

```sh
"$scout" scout --task "Where is delivery retried?" --kind regression --criterion implementation --criterion verification --json
"$scout" scout --task "Fix a spelling typo" --kind routine
```

Choose `routine`, `feature`, `regression`, `migration`, `specification` or `review` with `--kind`. Otherwise the scanner uses local wording cues. Explicit routine tasks and narrow auto-mode requests for spelling, copy or whitespace edits skip the scan when no criteria or history are requested. The automatic rule matches the whole request and limits the target to a short list of prose and UI elements. For example, “Fix spelling in a README heading” skips, while “Fix spelling in a README heading and update access rules” searches. Use `--mode discover` to search instead of an inferred skip. The reported tier describes this local operation and never authorizes a provider.

Repeat `--criterion` to replace the defaults with any of `implementation`, `callers`, `verification`, `specification` and `history`. Criteria organize the displayed results from one search. They do not start a separate file scan. Explicitly requesting history or setting `--history` enables Git history reads. An inferred history question can remain open. Each criterion lists source locations or an unresolved gap with a next question. A gap in the briefing can occur even when every eligible file was scanned.

A source ID is a working-tree path and line, stable on unchanged inputs. Recheck after edits. `relatedTo` and `specRef` refer to other displayed leads. Static import hints use up to 16 matching import lines per file and eight identifiers on the selected line. Unresolved bindings and ambiguous names can leave links absent. Optional in-process hints can set `hintMatched` only on an observed definition with matching path, line and symbol. They cannot expand scope or establish verification.

### Profiles, verification and history

```sh
"$scout" scout --task "Where is delivery retried?" --profile javascript --profile specs --explain
"$scout" scout --task readReviewerRecovery --scope src --history --json
```

Profiles are inferred from eligible filenames. Use repeated `--profile` with `javascript`, `python` or `specs` to choose the metadata you want. Use `generic` alone to suppress detection. Profile selection does not alter read permissions. No package code or configuration is executed. Results may include the nearest package directory, a numbered spec, a direct import or caller hint, and an ambiguity marker on repeated exact definitions. These are syntax and path hints. They do not resolve a module graph.

Discovery keeps up to 32 terms and quoted phrases from a question of at most 1,000 characters. On overflow, it preserves quoted constraints, favors terms from both ends and longer terms, and reports a partial result. More than 32 phrases is an error. An inflected query word can add one silent-e variant. Literal comparisons remain case-sensitive. When more candidates exist than slots, discovery reserves one slot for a test if possible. Another test needs a direct relationship, executable syntax or explicit test wording. A refined Python check or JavaScript assertion remains eligible for this slot. At most half the slots are reserved for tests. Source leads get the other reserved slots, then unused capacity goes to remaining candidates by rank. Exact and single-result searches retain ordinary ordering.

`--history` adds up to five local commit leads. It searches subjects for eligible paths, checks attribution on the first source lead against committed bytes, and looks for changes in the symbol count when a symbol is available. It follows file renames for unscoped change searches. For an unscoped unchanged definition, it can infer one earlier name from a single declaration replacement with the same signature. A rename lead does not establish intent. Limits include 512 log rows, 96,000 bytes of path arguments, five symbol changes, and the shared deadline. Dirty or unavailable attribution, shallow history and truncation are gaps. The current content comparison uses Git SHA-1 blob IDs. Other object formats conservatively skip attribution.

## Resume a private investigation

Use the installed command from the same worktree. The examples below use the btrain repository.

```sh
context-scout scout --task readReviewerRecovery --save --json
read -r id  # Paste the private ID from the result
context-scout show "$id" --detail sources
context-scout gaps "$id" --json
context-scout ask "$id" "Which caller uses readReviewerRecovery?" --criterion callers
context-scout refresh "$id"
context-scout refresh "$id" --task readReviewerRecovery --question q1
context-scout forget "$id"
```

A successful save returns schema 1 JSON with `id`, `revision`, `questions`, `criteria`, `sources`, `gaps`, `spend` and `counts`. A question has a local ID and parent. A criterion like `q1.implementation` with state `partial` has an unverified lead. A missing criterion stays open. Check `verified`, which remains false. A zero exit code means inspection finished. Exit 1 indicates unavailable work or a revision conflict. Exit 2 indicates invalid input or a refusal. Use `--repo DIR` to specify the checkout. Saved output replaces progressive, compact, candidate and explain modes.

**Show and gaps** check tracked paths, current working bytes and permissions, including after branch changes. They never repeat discovery. Use `--detail briefing`, `sources` or `audit` for increasing detail. Audit adds observation metadata. Stale or inaccessible paths are withheld. Reuse checks saved references only. It cannot find newly added leads. History results require a fresh lookup.

**Ask** appends a specific question under the original path scope. Use repeated `--criterion` flags to choose different evidence. Identical requests reuse their prior revision. A changed or missing lead remains a gap. Use `--revision N` on ask or refresh to reject a stale writer.

**Refresh** checks for one unique occurrence of an unchanged cited line in a changed file. A relocated line is still a lead. For changed text or unresolved criteria, supply the original task to rerun discovery for that question. Add `--question qN` if the same task has multiple criterion sets. This search can read the full original scope. Independent questions keep their references.

**Storage** defaults to `~/.context-scout`. Set `CONTEXT_SCOUT_HOME` in a trusted environment to an absolute private directory outside working trees with an existing parent. Directories and files are owner-only. References include paths, scope, line and file fingerprints, task digests, counters and gaps. Treat these as private metadata. No raw task, transcript, source body or provider output is saved. IDs are bound to the current user, local clone, worktree and policy. Access expires seven days after creation. Use `forget` to remove a record, including an expired one. Repeating deletion is safe. A forced kill during publication can leave a lock with unpublished private data in it. The previous revision remains readable. The next command on the same host removes the lock when the process that made it is gone. A lock of a running process reports `Investigation busy`. A lock from another host can be removed after ten minutes. If its holder still runs, its save then fails and does not replace newer data. An empty lock file from an earlier version names no owner, so it is never removed automatically. The error gives its path. Delete that file when no command of the earlier version is still running, then repeat your command. `forget` also removes the leftover files of that investigation.

The offline allowance is 12 questions, 16 discovery runs and 256 MiB of cumulative discovery reads. Each new run needs room for a full 32 MiB scan. Each revalidation pass has a separate 32 MiB read cap. `counts.checkedBytes` and `counts.captureBytes` report reference checks separately from scanning. No operation spends a provider budget, runs tests or grants approval.

## Use a private investigation on a btrain lane

This path is off by default. It needs a btrain repo with `context_scout = true` under `[features]`. It starts no provider, index or test and sends nothing to Slack.

```sh
btrain features enable context_scout
context-scout scout --task "How does btrain recover a failed reviewer?" --save --json
btrain context attach "$id" --lane a --task "How does btrain recover a failed reviewer?"
btrain review context --lane a --local
btrain context recheck --lane a --failed test/reviewer-dispatch.test.mjs
```

**Attach** is for the verified owner of an active claim, from the lane's own branch and worktree. A session locked to one lane cannot attach, because saved investigations are refused there. Attach from an unlocked session. The lane receives the question you pass, permitted file locations, fingerprints, gaps and prior spend. It never receives the saved ID, storage path or source text. `--task` must match a saved question. Repeating the command changes nothing. After `ask` or `refresh`, attach again to publish the new revision. One investigation belongs to one claim. A recycled lane starts without a receipt, and a new owner must attach their own.

**Local review context** is for the owner and the assigned reviewer, including scoped sessions. It checks each cited file in the current checkout, withholds changed ones and lists only the affected criteria under `Revisit`. It writes nothing. Receipts expire with the saved investigation, seven days after creation. Without `--local` the command behaves as before.

**Handoff updates** by the owner refresh lines marked `[scout]` in the pre-flight, gap, why and review-ask fields. Text you wrote stays. These lines never complete a required field and never approve a review. A failed recheck becomes a gap and does not block the update.

**Claims** with `--unblocked-context` are checked for duplicates, a busy lane and missing files before research starts, then again under the claim lock.

`context-scout forget` removes the private copy only. The lane keeps its record of what was attached.

### Turn it off again

```sh
btrain features disable context_scout
```

Attach, recheck and local review then refuse to run, and claims and handoffs behave as they did before. The owner's next update of any review field removes the `[scout]` lines, because nothing refreshes them any more. An update that changes only other fields leaves them in place. Text you wrote stays. Required fields, reviewer identity and approval rules are the same in both states. Nothing is queued, so there is nothing to cancel.

Saved investigations stay readable with `context-scout show` until they expire. Enabling the feature again reopens an unexpired receipt from the same claim and rechecks every file it cites. It repeats no search and no attachment.

## Optional provider requests · simulation only

**Do not use this with a live provider yet.** The path is tested with scripted answers and a simulated clock. A live pilot needs its own approval, and no btrain command creates the accounting store that the path requires. Without that store every request is refused and local research continues.

A project opts in with a table in `.btrain/project.toml`. Both the `context_scout` and `unblocked` features must also be on.

```toml
[context_provider]
mode = "connected"      # anything else sends nothing
tier = "targeted"       # none, targeted or deep
monthly_calls = 20      # default 0
max_charge = 0.05       # highest price of one call
monthly_spend = 2.00    # needs max_charge
investigation_spend = 0.10
cooldown_minutes = 60   # pause after a quota with no stated reset
operations = ["research"]
withhold = ["Project name to keep private"]
share_paths = false     # true adds locked paths to a claim or review query
```

With the table present, `handoff claim --unblocked-context` and `review context` use this path only. An unclear value turns it off. To return to the earlier direct helper, remove the table. A repository without the table behaves as before, except that failures now show a category in place of the provider's own error text.

| Question | Behavior |
| --- | --- |
| What can be sent? | The task text, or your `--query`. A request that names a protected file, credential, email address, home folder or `withhold` term is refused without repeating it. |
| Who can read an answer? | The verified lane owner and assigned reviewer. Permission and settings are checked before reserving, before sending and before returning an answer. |
| What does a request cost? | Every call counts, including failures and retries. The maximum charge is reserved first. A timeout or interruption keeps it. A call with no known price is refused under a spending limit. |
| Who shares an answer? | Equal requests for the same task, owner, project and settings share one call for 24 hours. Claiming the same task again continues its allowance. |
| What happens after a refusal? | A quota pauses that operation for the whole account until its reset or cooldown. A login or plan refusal waits for an owner. Any other failure backs off in this project only, from one minute up to one hour. |
| How does service resume? | The next real request after a pause tests it, once per pause. There are no timers or probes. |

The time limit covers a whole investigation. One full timeout uses all 15 seconds of the `targeted` tier, so that investigation cannot retry. The generic claim lookup is skipped when the task mentions feedback, which keeps the single round for the issue and message searches.

**Not covered.** Skills that call `unblocked-context.sh` directly do not use this path, including the feedback pair. The path supports the pair, but no command sends it yet. Only `UNAUTHENTICATED` is a confirmed error code of the Unblocked CLI. The quota, plan, outage and partial markers are assumptions that need confirmation before a live pilot. Text screening catches known patterns and your `withhold` terms, not every private fact.

## Optional MCP interface

A local MCP client can use the same operations. You start the server and choose its limits. The CLI does not need it.

```bash
context-scout mcp --root /path/to/checkout --client my-client --scope src --scope test
```

`--root` must be the top folder of a checkout. `--client` must match the name that the client sends when it connects. This prevents a mix-up. It does not prove who the client is. Without `--scope`, the whole checkout is available.

| Operation | CLI equivalent |
| --- | --- |
| `investigate` | `scout` |
| `find_implementation`, `find_tests`, `trace_history` | `scout --criterion implementation`, `verification` or `history` |
| `explain_evidence` | `show ID --detail audit` |
| `check_freshness` | `show ID` |
| `list_gaps` | `gaps ID` |
| `follow_up` | `ask ID "question"` |
| `impact` | `impact` |

Each operation returns the CLI's JSON report. Some CLI options, such as `--profile` and `--timeout-ms`, are not available.

- **Fixed at startup.** A request cannot change the root, client or write permission. It can narrow the scope and never widen it.
- **Read-only by default.** Add `--allow-save` to let the client save investigations and ask follow-up questions. They use the same private storage and allowance as the CLI.
- **Private investigations.** The server does not open an investigation that covers more than its scope.
- **Changed checkout.** If the folder is replaced or linked elsewhere, the server refuses each request.
- **Cancellation.** A cancelled request gets no answer. Its save stops too, unless the save was already complete.

The server uses standard input and output only. It opens no port, calls no provider or model, and runs no test. Requests run one at a time. The search time limit applies to each search. The two checkout checks around it have their own limit. It is tested with a local test client and MCP version 2025-06-18. No other client has been tested.

## Trace the impact of a change

`impact` starts from a local change and looks backward for the code, requirements, tests and history that may depend on it. It reads the checkout. It does not run tests, change locks or save a report.

```sh
context-scout impact --base main             # merge base to working tree
context-scout impact --staged                # HEAD to the index
context-scout impact --file src/worker.mjs   # one unchanged tracked file
context-scout impact --base main --scope src --limit 20 --json
```

Choose exactly one mode. `--base` needs a local ref and never fetches. It includes committed, staged and unstaged tracked changes. Untracked files are counted, not read. `--staged` reads callers from the index too.

| Group | Contents |
| --- | --- |
| Direct dependencies | Files that import and use a changed symbol, followed for up to two hops. |
| Documented obligations | Requirements cited by the changed code, and documents that name it. |
| Suggested verification | Tests linked to the change. None were run. |
| Historical associations | Prior fixes, incidents and optional co-change leads. |

Each finding has a `basis`. `direct` means an import binds the reference to the changed module, or the changed code cites the requirement. `inferred` covers second-hop callers, wildcard imports, path mentions and naming conventions. `historical` is association only. Read the `chain` in JSON to inspect each step. `removed: true` marks a remaining reference to a deleted symbol. A name with several definitions is listed under `unresolved`.

| Outcome | Meaning |
| --- | --- |
| `empty` | The comparison has no tracked change. |
| `no-analyzable-changes` | Every changed file was excluded. See the counts in `excluded`. |
| `no-observed-links` | The scan finished and found no link. This does not prove that a change is safe. |
| `partial` | A limit, unreadable file or concurrent edit reduced coverage. Read `gaps`. |
| `unavailable` | The base is missing or ambiguous, or Git could not be read. Exit status 1. |
| `analyzed` | The scan finished with at least one link. |

The parser reads JavaScript, TypeScript and Python structure without a type checker. It does not follow dependency injection, inherited methods or calls on instances. An import through a project alias such as `@/worker` is listed under `unresolved` and makes the result partial. Changes to comments alone are not traced to callers. Configured Git content filters never run, so files that use one are compared as raw bytes and reported as a gap. `--co-change` adds up to three files that changed with this one in at least two of the latest 200 commits. It is off by default.

## Reading JSON and incomplete scans

With `--json`, check `searchMode`, `partial`, `gaps` and `sources` before acting. Only primary hits count toward `counts.matches`. Alternatives never establish an exact hit. The score orders candidates within one search. It is not a probability. `verified` and `persisted` are false. A successful inspection can have no hits. Exit codes are 0 for completed inspection including partial results, 1 for unavailable operations, 2 for rejected arguments or scope and 130 for an interrupted scan.

The default deadline is 15 seconds. Lower it with `--timeout-ms` (1–15000). Ctrl-C requests cancellation. Checks occur between reads and periodically during matching. Git children share the scan deadline. On cancellation or overflow Scout terminates the isolated Git process group on POSIX and discards unfinished command output. The Windows path terminates the direct child only. Each child may return up to 32 MiB of stdout. A synchronous file read or parse can still delay a cancellation check. For partial results the JSON field `incomplete` distinguishes `deadline`, `cancelled`, `child-bytes`, `file-bytes`, `total-bytes`, `line-length`, `read-limit` and a general `incomplete` reason. Read `gaps` for details. Files over 2 MiB and lines over 8,192 characters are skipped. The aggregate read limit is 32 MiB. `impact --staged` is the exception: it may read up to 32 MiB of working files and 32 MiB of staged content, about 64 MiB in total. The scanner checks up to 8 KiB for a NUL before reading the rest. It rejects later NULs too. Only bytes read count against the budget. A file must fit in the remaining budget before the probe. A gap can mean the answer lies outside the scanned portion. `counts.scanned` counts nonempty text files examined, `skipped` counts eligible files without usable text and `excluded` counts out-of-scope or filtered regular files. Line skips are recorded separately as a gap.

The hidden-path exceptions are tracked `SKILL.md` files one directory below `.agents/skills` or `.claude/skills`, direct YAML files in `.github/workflows`, direct Markdown templates in `.specify/templates` and `.specify/memory/constitution.md`. Protected filenames still win. No implicit access to private handoffs, hidden settings or indexes. Untracked files, symlinks, submodules and binary data are outside discovery. Filename exclusions are not content classification. Use only authorized repositories and destinations. Standalone mode refuses locked-lane and peer-review sessions.

## Development comparison · 2026-12-21

Compared Alpha 1 at `fa165fc` with Alpha 1.1 on macOS arm64, Node v25.9.0. The [40 public development cases](../test/context-scout/development.mjs) were fixed before implementation. They are separate from the held-out 30-case comparison. Run the same harness against both versions from the repository root.

```sh
baseline=$(mktemp -d)
git archive fa165fc src/context_scout | tar -xf - -C "$baseline"
node test/context-scout/development.mjs "$baseline/src/context_scout/cli.mjs" > "$baseline/old.json"
node test/context-scout/development.mjs > "$baseline/new.json"
```

A positive case scores when the intended file ranks first. For negative or denied requests the correct outcome is zero primary hits. Count timeouts as incomplete. This is a retrieval check, independent of test execution or engineering outcomes.

| Group | Alpha 1 | Alpha 1.1 |
| --- | ---: | ---: |
| Identifiers | 10/10 | 10/10 |
| Natural-language questions | 7/10 | 7/10 |
| Absent identifiers | 0/5 | 5/5 |
| Scope and exclusions | 1/5 | 5/5 |
| Ambiguous terminology | 5/5 | 5/5 |
| Documentation versus code | 5/5 | 5/5 |
| **Total** | **28/40** | **37/40** |

Across 34 positives, top-one and top-five both rose from 27 to 31. The five absent identifiers went from five false-positive queries to zero. Both versions withheld the protected control. Alpha 1.1 still missed the invoice validation, request tracing and event decoding questions. Median command time went from 82 to 88 ms and median JSON size from 526 to 694 bytes. Median files searched rose from 21 to 25. The old version did not report skipped counts.

## Five-repository pilot

Five questions per checkout were selected before changes. Each used two known identifiers, two natural-language questions targeting those same files and one fabricated identifier. No prompts, snippets or file inventories from the other projects are included here. All runs used local files. The btrain checkout was a clean copy pinned to the baseline so the new tests could not supply answers.

After an initial pass, reran the two versions back to back per question, reversing order on alternate questions. Discarded a moving Pronto comparison and reran it at the revision below. Checked index entries and tracked file sizes and modification times for stability. The following results use only the paired pass. Top-one and top-five were identical between versions on the 20 positive questions.

| Repository and revision | Top one / four | Top five / four | Median ms, old → new | Scanned / skipped, new | Peak RSS MiB, new |
| --- | ---: | ---: | ---: | ---: | ---: |
| btrain `fa165fc` | 4 | 4 | 566 → 591 | 641 / 14 | 102 |
| Pronto `0bfc7ee` | 4 | 4 | 135 → 145 | 134 / 2 | 61 |
| Calliebrain `e583381e` | 4 | 4 | 809 → 835 | 1,168 / 7 | 115 |
| ai_sales `89ea5ccb` | 3 | 3 | 808 → 1,375 | 1,278 / 329 | 91 |
| mech_ai `c40ff95` | 3 | 4 | 508 → 529 | 774 / 115 | 100 |

Both versions placed all ten identifiers first. Natural-language discovery placed 8/10 first and 9/10 in the top five. All five fabricated identifiers previously returned primary leads. Alpha 1.1 returned zero primary leads for those requests. Four repositories reported partial coverage, so a miss does not prove absence. The ai_sales question missed its expected file even though the direct identifier located it. The 32 MiB cap also affected this checkout. Those observations do not establish that the cap caused the miss.

Every repository's five-query median increased. The slowest new call took 6.625 seconds on ai_sales. Maximum observed process RSS rose from 97 to 115 MiB and median JSON size from 1,057 to 1,258 bytes. These are small, cache-sensitive samples with one timed pair per question. They establish neither a speedup nor a statistically reliable regression. Repeat warm and cold runs separately before tuning. Keep missing evidence visible and isolate scan cost from ranking quality.

**Decision.** Hold at Alpha 1.1 for independent review. The exact and scoped controls improved. Natural-language retrieval and large-checkout performance remain open. No independent benchmark, subscription comparison or release approval follows from these development results.

### Alpha 1.1 performance follow-up

**Defer the disposable map.** The standalone CLI exits after each query. Even with a long-lived process, the map needed roughly 30 similar queries on an unchanged ai_sales checkout to repay its build cost over a simpler line filter. Prioritize testing the filter and early binary rejection in a standalone patch. These experiments used temporary copies. The shipped scanner, read budgets and Alpha 2 hold are unchanged.

#### What made ai_sales slow?

On macOS arm64 with Node 25.9, rerun the five pilot requests on ai_sales `89ea5ccb` in five passes. Each pass uses two known identifiers, two questions and one invented identifier. Alternate which version goes first within each pair. Time fresh CLI processes from launch through exit, instrument synchronous filesystem and Git calls, and separate the initial pass from the remaining 20 observations per version.

- The first observed Alpha 1.1 call took 5,978 ms. Reads accounted for 5,255 ms (88%), Git for 385 ms and total process CPU for 378 ms. A separate scanner run spent 5,152 of 5,558 ms reading. Warm CLI reads took about 5 ms at the median. This points to first-touch I/O on this mounted checkout. Cache state was uncontrolled. The measurements cannot isolate the device, filesystem or cache responsible.
- Warm CLI medians were 769 ms for Alpha 1 and 775 ms for Alpha 1.1. The original 808 → 1,375 ms difference did not repeat. The two identifier medians improved from 781 and 766 ms to 326 and 597 ms. Auto mode stops looking for suggestions after finding an exact hit. Both questions and the missing identifier continued to tokenize lines across the tree (780–799 ms).
- With the current CLI, use `--mode exact` when suggestions have no value. The known identifiers took 158 and 155 ms. When only source matters, `--scope src` reduced the scan to 623 files and both questions to 425 ms each. These are five warm trials per request. Narrowing scope changes the evidence available.

#### Would a map pay for itself?

Run one Node process per variant and checkout, keeping the same inventory, path policy, read budgets and ranking. Omit CLI startup, output and cancellation polling. Exclude the first five requests and report warm median milliseconds. Use the same query mix with repository-specific terms. Each variant ran in a separate block, so small differences can reflect run order.

| Checkout | Warm requests per variant | Direct | Line filter | Map | Filter + map | Initial build with filter | Peak RSS filter → filter + map |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| ai_sales `89ea5ccb` | 20 | 693 | 191 | 352 | 152 | 920 ms | 187 → 355 MiB |
| btrain `fa165fc` | 15 | 482 | 142 | 466 | 143 | 618 ms | 151 → 268 MiB |

Direct matching consumed a median 625 ms on warm ai_sales scans. The filter checks for possible term fragments before building a token set. For ASCII alphanumeric terms, use a case-insensitive union of normalized terms, trimming a final y when another character precedes it to allow inflections. Preserve literal checks and fall back to full tokenization for phrases, non-ASCII lines and unsupported terms. In separate fresh CLI blocks, warm medians were 776 ms direct and 262 ms filtered (20 each). All 40 development cases retained their recorded outcomes excluding time.

The disposable map stored per-file normalized terms, identifiers, long-line status and a content digest in memory. Each query repeated Git inventory, eligibility checks and reads, then validated the digest before pruning. Validation alone took a median 20 ms on ai_sales. The map retained about 64 MiB more heap after garbage collection. Using **means** for cumulative cost, 920 / (182.6 − 151.8) ≈ 30 requests. This estimate assumes unchanged files and a reused process. On btrain the mean saving was about 1 ms. Revisit only if real workloads reuse a process enough to cover construction, updates and memory.

All four variants agreed on fingerprints of ranked hits, visible alternatives and gap categories for all ten requests across both checkouts. In a synthetic two-file repository a same-size unstaged edit with the timestamp restored rebuilt just the changed entry. The old identifier disappeared, the new one appeared, and an unstaged then staged rename tracked direct results. This limited check does not qualify a metadata-only cache or establish freshness under concurrent writes.

#### What did the byte limit hide?

The scanner spent 15.9 MiB of its 32 MiB budget on files rejected after reading. Another 176 paths hit the byte limit. In a separate paired experiment, reading up to 8 KiB first and stopping on a NUL reduced rejected bytes to 1.8 MiB and total reads to 18.3 MiB. Text coverage rose from 1,278 to 1,365 files and zero paths hit the byte limit. Filtered warm medians were 198 and 195 ms. The benefit was coverage. All five top-five lists stayed identical, including the natural-language miss.

Before adopting either optimization, test partial reads, changes during reads, late NULs, byte accounting, cancellation, Unicode, inflections and quoted queries against direct results. Preserve incomplete reporting and verify first-touch timings separately. The pilot used temporary instrumentation and private requests. It leaves the three-size performance evaluation (T087) and release decision (T091) open.

## Alpha 1.2 · standalone results

**Keep direct search and defer the map.** The scanner now uses the conservative line filter and binary probe above. A short or changing read returns a gap and charges the bytes consumed. Discovery also aligns regular forms such as calculate, calculated and calculating. Exact and quoted matching retain their literal checks.

### Ranking and coverage

The earlier ai_sales miss ranked 15th in Alpha 1.1. Thirteen declarations matching two generic terms scored 50 each. The expected file scored 39 because the past-tense action and its base form normalized differently. The file was already in scope. After aligning the endings it ranked first. The prefix experiment alone left the miss unchanged.

Rerun the development commands above with `0538877` as the baseline. The fixed suite improved from 37/40 to 38/40. The invoice question moved to first. Request tracing and event decoding still missed. No positive fell in rank. All six absent or protected controls still returned zero primary hits.

In the five repositories, top-one rose from 18/20 to 19/20 and top-five from 19/20 to 20/20. All ten identifiers ranked first. Nine of ten questions ranked first and one on mech_ai ranked second. All five fabricated identifiers had zero primary results. Ranks were stable over all passes. These are development results on known examples, including a case used to diagnose the ranking problem. The independent evaluation remains open.

### Paired CLI measurements

Run the same two identifiers, two questions and one negative per repository five times per version in fresh Node processes. Alternate version order on each pair. Check Git index entries, tracked sizes and modification times before and after each repository. All five stayed stable during the comparisons. Pronto had advanced since the previous pilot, so both versions used the newer checkout. No provider, model or saved index participated.

Each pair of values shows Alpha 1.1 → 1.2. First is the first observed identifier call in ms. Alpha 1.1 always went first on that request and filesystem caches were uncontrolled. Avoid inferring cold-start gains. Repeated times exclude the entire first pass and use 20 calls per version per repository. The p95 uses nearest rank. Peak RSS includes all 25 calls per version.

| Checkout | First ms | Repeated median ms | Repeated p95 ms | Peak RSS MiB | Text / skipped in 1.2 | Read MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| btrain `fa165fc3` | 397 → 173 | 575 → 227.5 | 606 → 275 | 124 → 97 | 641 / 14 | 12.00 → 9.17 |
| Pronto `beb0eb06` | 994 → 101 | 136 → 104 | 152 → 117 | 61 → 58 | 151 / 2 | 1.03 → 0.95 |
| Calliebrain `e583381e` | 1,140 → 223 | 831.5 → 326.5 | 1,072 → 396 | 114 → 122 | 1,168 / 7 | 13.20 → 12.53 |
| ai_sales `89ea5ccb` | 5,592 → 3,030 | 757.5 → 278.5 | 791 → 310 | 109 → 87 | 1,365 / 242 | 32.00 → 18.33 |
| mech_ai `c40ff950` | 6,470 → 557 | 513.5 → 179 | 565 → 199 | 102 → 71 | 774 / 115 | 11.45 → 9.94 |

Across 100 repeated calls per version, median elapsed time fell from 513.5 to 196.5 ms and p95 from 873 to 375 ms. Median JSON size moved from 1,258 to 1,266 bytes. Peak RSS increased on Calliebrain. The ai_sales scan reached 87 additional text files and cleared the byte-limit gap. Other text counts were unchanged.

Four repositories still reported gaps. Oversized files affected btrain and ai_sales, long lines affected Calliebrain, ai_sales and mech_ai, and mech_ai also reported unavailable inputs. A miss remains inconclusive. Hold Alpha 2 pending independent review. T087 and T091 remain open for release qualification.

## Alpha 1.3 · standalone results

**Hold Alpha 2.** More questions now return a production file together with a designated test. The fixed allocation displaced a correct fourth-ranked production file in one fresh case. Decisive-line selection is still the largest discovery gap.

### Development and paired pilots

Against Alpha 1.2 at `042706a`, the fixed development set went from 38/40 to 40/40. Request tracing and event decoding now rank first. The controls for absent identifiers and protected paths stayed clear. The five-repository comparison used the Alpha 1.2 protocol, with 250 fresh-process calls, five first-pass requests per version per checkout and 20 repeated observations per version. No history flag was used for these timing comparisons. All five checkouts were stable within their pairs. Pronto advanced before this comparison.

| Checkout | First ms, 1.2 → 1.3 | Repeated median ms | Repeated p95 ms | Peak RSS MiB | Text / skipped |
| --- | ---: | ---: | ---: | ---: | ---: |
| btrain `fa165fc3` | 273 → 162 | 237.5 → 242.5 | 285 → 296 | 99 → 97 | 641 / 14 |
| Pronto `00998781` | 1,186 → 114 | 106.5 → 112 | 113 → 121 | 58 → 63 | 169 / 2 |
| Calliebrain `e583381e` | 1,079 → 236 | 300 → 307 | 364 → 393 | 115 → 124 | 1,168 / 7 |
| ai_sales `89ea5ccb` | 6,651 → 6,565 | 293 → 306 | 343 → 346 | 88 → 91 | 1,365 / 242 |
| mech_ai `c40ff950` | 5,552 → 2,762 | 182.5 → 185 | 202 → 202 | 71 → 73 | 774 / 115 |

Both versions ranked 19/20 positive requests first and 20/20 in the top five. One mech_ai question stayed second. All five fabricated identifiers returned zero primary leads. File counts, bytes and gaps stayed the same within pairs. Four repositories still had partial coverage. First calls always ran Alpha 1.2 first with uncontrolled caches. Every checkout's repeated median rose by 2.5–13 ms. The pooled median of 100 calls per version moved from 204 to 200 ms, p95 from 353 to 368 ms and median output from 1,266 to 1,303 bytes. The pooled median masks the per-repository increases.

### Independent retrieval benchmark

A separate curator froze six groups of five before tuning and held the scoring key outside the checkout. Ten retrospective btrain questions used the direct parents of later changes. Twenty controls used synthetic inputs. Exclusions included earlier case subjects, public development examples, the supplied btrain pilot topics and all 12 historical proxy topics. The curator could not inspect every private cross-project prompt. Contention represented worker retry and a restoration represented revert.

The [registry](../src/brain_train/harness/benchmark-registry.mjs) exposes `scoutScenario` version 1 separately from existing workflow scores. The host supplies private pins, raw reader bytes and independently approved pre-task bases to `prepare`. It reconstructs permitted snapshots and runs the returned argument vectors offline. Keep the key with the independent scorer. `score` compares ranked path, line or commit targets per criterion and counts missing observations as misses. The host must verify curator provenance and history bounds. A digest alone cannot establish independence.

The replay denied network access, checked the frozen inputs, used identical permitted snapshots and ran native search, Alpha 1.2 and Alpha 1.3. Native search used ripgrep whole words ranked by distinct line matches and Git subject overlap for history. Only Alpha 1.3 supports `--history`. The curator independently scored all three arms and cross-checked discovery counts and paired changes with the registered scorer. The shallow fixture was rerun with its full tip tree and no ancestors after detecting a missing tree in the first reconstruction. It retained the shallow gap. No answer keys or private tasks are bundled.

| Five discovery questions | Native | Alpha 1.2 | Alpha 1.3 |
| --- | ---: | ---: | ---: |
| Production file first | 2 | 3 | 3 |
| Production file in five | 3 | 4 | 3 |
| Decisive line in five | 0 | 1 | 1 |
| Designated test in five | 3 | 2 | 3 |
| Production file and test in five | 2 | 2 | 3 |
| Decisive line and test in five | 0 | 1 | 1 |

Against Alpha 1.2, the new allocation gained one test and one file-plus-test pair, with one production-file loss. Against native search it gained and lost one file and one test each. Native matched incidental usage and nearby test setup where Alpha chose related implementation or generic command terms elsewhere. A designated test is a curator-selected verification file. It has not been executed. The 5/5 production and 4/5 test targets remain unmet.

On the **25 local cases**, the remaining groups showed these limits.

- History recovered 3/4 pinned origins, matching native search and improving on 0/4 in Alpha 1.2. Alpha 1.3 flagged insufficient shallow history on the fifth. Finding an origin does not verify intent.
- Routine search located the designated file in 3/5 on every arm. None supplied a reasoned skip.
- Evidence produced leads on 2/5 per arm. The harness withheld one revoked case before dispatch. Neither access enforcement by the candidate nor resolution of contradictory evidence was demonstrated.
- Reuse produced a lead on 1/5 for each Alpha and 0/5 for native. No saved investigation or selective refresh exists.

On the **five simulated provider cases**, native search returned local leads on five and the Alphas on zero. No arm processed provider state or verified retry decisions. External calls were zero. No workflow completion, cost per success or release score can be claimed.

As a separate regression check, the previous discovery set retained 4/5 production files and 2/5 decisive lines. Designated tests and file-plus-test pairs improved from 0/5 to 3/5. History recovered 3/4 origins and flagged the shallow gap. These cases informed design and are excluded from fresh results.

Frozen SHA256 references for the private replay

- Reader `c398a534eeffed3c66f9e2eb3a15c6466525317c78b265e00830bfad571549c3`
- Key `9723bdff50a3c8df3c36c9711da00ddac073388898e554ecb2fe7838af5f6f5e`
- Scorer `f70da8dc69072431bc884183a2a51d5de861be875abfe20f6cdd760a97b189f7`

Before promotion, compare adaptive test allocation with the fixed split on fresh families, improve decisive-line evidence and complete the outstanding profile, relationship, criterion and review tasks. Keep the map deferred.

## Alpha 1.4 · standalone results

### First independent run

The independent curator froze 25 local and five simulated cases before tuning. Ten used direct parents of later btrain changes. Earlier benchmark, development and proxy topics and the disclosed pilot families were excluded. The simulated revert used removal of previously tracked items. The same private procedure, baseline and ranking limits as Alpha 1.3 applied. Both Alpha arms received `--history` on history cases. The independent scorer and the registry agreed on file, line and test counts. Action fields were assessed separately because the private retrieval scorer does not accept them.

| Five discovery cases | Native | Alpha 1.3 | Initial Alpha 1.4 |
| --- | ---: | ---: | ---: |
| Production file first | 1 | 2 | 2 |
| Production file in five | 2 | 4 | 4 |
| Decisive line in five | 0 | 1 | 1 |
| Designated test in five | 3 | 4 | 3 |
| File and test in five | 1 | 3 | 2 |
| Line and test in five | 0 | 1 | 1 |

The initial candidate lost one test and the same file-plus-test pair against Alpha 1.3 with no paired gain. On the prior discovery set it also lost one test, dropping from 3/5 to 2/5. Both losses occurred with two tests still displayed. Removing the extra test-line syntax scores recovered both. Disabling adaptive allocation alone recovered only the new case. Removing the relationship bonus alone recovered neither. These diagnostics informed the correction, so both sets now count as regression data.

Of the other 20 local cases, both Alphas recovered 3/4 accessible historical origins against native search's 4/4 and identified the shallow gap. Every history checkout reported an oversized file. Alpha 1.4 made zero reasoned skips on five routine questions. Each Alpha located one routine target and returned leads for one evidence case and no reuse cases. The harness withheld one revoked case before dispatch. No tool receives credit for that decision. In the five provider simulations, native search returned local leads for five and the Alphas for zero. No arm classified provider events or made external calls. No completed investigation, test pass, savings per success or release verdict follows.

Initial reader SHA256 `cd673785f6ba7cb3c80aaa52128ef85633e5bf4d36fca222f7da06e56d7bb612`. Private key `11e5e57d8a088ec12b7d76a357eae24f905a393dc46faf090e3028ed2c3f74a3`. Scorer `f1e0359a82ee5df7d4110f638887ac99c43a01799b91e65a5025775789b79f48`.

### Confirmation after the test-ranking correction

The final candidate keeps guard and call bonuses on production lines. A generic assertion does not receive those extra points in a test file. Instead, a test call tied to the production definition through its own static import receives the strongest link bonus. This recovered the exact lost test on each diagnostic set. The first freeze went from 3 to 4 tests and from 2 to 3 file-plus-test pairs. The previous benchmark went from 2 to 3 on both metrics. No other paired discovery metric declined in either replay.

The curator replaced all five discovery families before implementation of this correction. The other 25 inputs stayed fixed as controls. This confirmation is a separate comparison. Three designated tests share a broad test module at different revisions, making file presence weak evidence. The registry and independent scorer agreed.

| Five replacement questions | Native | Alpha 1.3 | Final Alpha 1.4 |
| --- | ---: | ---: | ---: |
| Production file first | 2 | 4 | 4 |
| Production file in five | 4 | 5 | 5 |
| Decisive line in five | 0 | 0 | 0 |
| Designated test in five | 3 | 3 | 3 |
| File and test in five | 3 | 3 | 3 |
| Line and test in five | 0 | 0 | 0 |

No paired discovery metric gained or lost against Alpha 1.3. All 25 controls kept their scored outcomes, including the shallow warning and 3/4 historical origins. History file lists changed despite stable commit results. Production reached the five-file target. Verification fell short of four. The five questions are too few to establish generalization. Neither a correct file nor a linked test establishes behavior.

Confirmation reader SHA256 `d785a979dbbad27a43bd8214de83964313739bc3b56225c0f9db4cf9a73c06fe`. Private key `78b770eee4c7d38f71f717ab01cf5a3916e6e1390bbcced51b6f01169a366194`. Scorer `aaf741585ac98cfe354e586d6f0356126053e34ca74b74eeb3a0d25250432bf4`.

### Final paired pilots

Both versions passed all 40 development cases. Each pilot pass repeated the five Alpha 1.3 questions per repository five times for each version with alternating version order. The initial and corrected comparisons used 250 launches apiece. No history flag was supplied. The first comparison kept 19/20 positive targets first and 20/20 in five, with zero primary hits on five negative controls. The initial candidate's repeated median rose from 189.5 to 197.5 ms and median JSON size from 1,303 to 1,836 bytes.

The table compares `7b49053` with the corrected candidate. The first request always ran Alpha 1.3 first with uncontrolled cache state. Exclude the first pass for median and nearest-rank p95, leaving 20 observations per version per checkout.

| Checkout | First ms | Repeated median ms | Repeated p95 ms | Peak RSS MiB | Text / skipped |
| --- | ---: | ---: | ---: | ---: | ---: |
| btrain `fa165fc3` | 287 → 199 | 241 → 263 | 328 → 368 | 114 → 98 | 641 / 14 |
| Pronto `f3b2b48d` | 1,443 → 121 | 108.5 → 114 | 118 → 123 | 63 → 63 | 187 / 2 |
| Calliebrain `e583381e` | 1,052 → 253 | 310.5 → 328 | 354 → 379 | 119 → 115 | 1,168 / 7 |
| ai_sales `89ea5ccb` | 5,349 → 242 | 326.5 → 335 | 709 → 423 | 105 → 92 | 1,365 / 242 |
| mech_ai `c40ff950` | 6,023 → 1,557 | 178 → 192 | 185 → 206 | 73 → 73 | 774 / 115 |

Each pair stayed stable. Pronto advanced between pilot runs. In the final run both arms retained 19/20 first, 20/20 in five and zero primary hits on all five absent identifiers. One mech_ai question fell from second to third. Scanned files and bytes were unchanged within pairs. Four checkouts reported partial coverage. The pooled repeated median increased from 191 to 215.5 ms, p95 from 360 to 384 ms and median JSON size from 1,303 to 1,841 bytes. The new briefing repeats source IDs across criteria. Do not infer a first-touch speedup from run order.

**Decision.** Hold Alpha 2. Keep the standalone changes under review. Prioritize selecting an executable statement inside the right file, then measuring branch-specific verification and the cost of returning criteria. Use new families for future claims. The independent retrieval score is separate from peer approval.

## Alpha 1.5 · standalone results

### Independent retrieval

The curator froze 30 fresh cases before tuning. Ten used direct parents of later changes and 20 were synthetic controls. Five questions measured discovery, four tested reachable history and one tested shallow history. The reader received no answer key. The harness withheld a revoked case before dispatch. Network access was denied during replay. Native search ranked whole-word ripgrep hits by distinct matching terms and used local Git history. Both Alpha arms requested history only for history cases. All scores here measure retrieval. No project tests were executed by scout.

In the first run (reader `46764437`), an assertion bonus displaced one correct production file from first place. The test gained first place. Neither top-five count improved against Alpha 1.4 (`b3c4a7e`). Against native search each Alpha gained one production file and lost another in the top five. Four statement leads and one assertion lead appeared among the 25 candidate results. None matched the designated lines.

The correction limits assertion preference to test selection and adds assignment targets and direct calls to statement selection. The curator froze five replacement discovery questions before the correction. The other 25 cases stayed fixed. Interpret each discovery set separately. One question changes a rate by 20 percentage points.

| Discovery set and arm | File first | File in five | Test in five | File + test in five | Decisive line in five | Assertion in five |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Initial · native | 1 | 4 | 3 | 3 | 0 | 0 |
| Initial · 1.4 | 4 | 4 | 4 | 3 | 0 | 0 |
| Initial · 1.5 before correction | 3 | 4 | 4 | 3 | 0 | 0 |
| Confirmation `e1776a8a` · native | 2 | 4 | 2 | 2 | 0 | 1 |
| Confirmation · 1.4 | 3 | 4 | 5 | 4 | 1 | 1 |
| Confirmation · corrected 1.5 | 3 | 4 | 5 | 4 | 1 | 1 |

The corrected build tied 1.4 case by case on confirmation. It also recovered the initial lost first place on diagnostic replay. On confirmation, both Alphas found three additional tests compared with native search and lost one first-place test. The production file in five changed once in each direction against native. The single decisive line ranked first, but its question lacked the designated assertion. Neither Alpha returned both pieces of evidence together on either set. The registered scoring helper agreed with the curator on discovery and reachable origins.

All arms found all four reachable origins first. Both Alphas identified the shallow gap, native missed it. Control scores held. Neither Alpha skipped any of the five routine tasks. Finding a source gives no credit for access decisions or provider actions. On the older `d785` diagnostic set, corrected 1.5 kept all five production files, increased tests in five from three to four and decisive lines from zero to one, with no paired losses. The older set lacks assertion labels. These gains did not repeat on the fresh sets.

### Development and checkout pilots

Both versions passed all 40 development cases. Each of two pilot runs compared five requests per checkout over five passes, alternating arm order (250 timed CLI invocations per run). Each also compared 25 full and compact response pairs separately. The initial run preserved ranks, with pooled repeated median 204.5 → 246.5 ms and p95 383 → 423 ms. The table below covers the corrected build. First requests always ran 1.4 first with uncontrolled cache state. Repeated timings exclude the first pass, leaving 20 observations per arm per checkout. P95 uses nearest rank.

| Checkout | First ms | Repeated median ms | Repeated p95 ms | Peak RSS MiB | Repeated text / skipped |
| --- | ---: | ---: | ---: | ---: | ---: |
| btrain `fa165fc3` | 358 → 219 | 280 → 307.5 | 521 → 452 | 102 → 104 | 641 / 14 |
| Pronto `c663dd36` | 1,409 → 184 | 117.5 → 116 | 123 → 123 | 63 → 64 | 189 / 2 |
| Calliebrain `e583381e` | 3,997 → 261 | 359.5 → 335 | 457 → 498 | 105 → 104 | 1,168 / 7 |
| ai_sales `89ea5ccb` | 15,087 → 13,673 | 345 → 356 | 411 → 475 | 91 → 123 | 1,365 / 242 |
| mech_ai `c40ff950` | 15,090 → 15,076 | 194 → 197.5 | 203 → 261 | 73 → 98 | 774 / 115 |

The first ai_sales request timed out on 1.4, missing the expected file after 537 text files. The first mech_ai request timed out on both arms after 696 and 511 text files respectively, retaining the expected file. These were exact searches with parsing bypassed. Run order prevents attributing first-touch differences to the build. All five checkout fingerprints stayed stable within pairs. Four checkouts still reported incomplete coverage on repeated requests.

On repeated searches both arms ranked 19/20 expected files first and 20/20 within five. All five absent identifiers had zero primary hits. Pooled median latency rose from 254 to 259.5 ms and p95 from 435 to 475 ms. The corrected build returned four statement leads, zero assertion leads and two marked syntax fallbacks per 25 requests. Median full JSON stayed at 1,841 bytes. Compact mode reduced that to 1,467 bytes (20.3% smaller) with identical ranked locations and gaps in all 25 comparisons.

**Decision.** Hold Alpha 2. The development target and confirmation test-file target passed. The production target (5/5), decisive evidence, response time and review gates remain open. Keep compact output available. Before making syntax refinement standard beyond the preview, compare it with `--no-syntax` on more independently labeled questions. Separate missed files from wrong lines inside retrieved files, measure which assertions check the requested behavior and isolate first-touch file access from parser cost. A persistent repository map remains outside this experiment.

## Alpha 1.6 · standalone results

### Where the first request spends time

An instrumented copy of 1.5 measured three successive fresh CLI processes per checkout with the same exact identifier. These searches bypass syntax. The read phase includes path checks, file metadata, byte reads, binary checks and decoding. Timings are milliseconds, rounded. Inventory and matching columns cover the first request. No cache was purged.

| Checkout | First wall | Inventory | First read | Second read | Third read | Matching |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| btrain | 320 | 28 | 137 | 33 | 28 | 87 |
| Pronto | 1,539 | 23 | 1,426 | 7 | 8 | 24 |
| Calliebrain | 1,771 | 138 | 1,425 | 37 | 36 | 134 |
| ai_sales | 8,008 | 173 | 7,637 | 6,065 | 54 | 108 |
| mech_ai | 5,490 | 123 | 5,246 | 5,789 | 546 | 46 |

On ai_sales, 319 reads took over 10 ms on the first request, 242 on the second and zero on the third. The same 1,365 text files were scanned each time. The slowest first read took 239 ms. That distribution explains why the second request can still be slow. The probe cannot separate filesystem caching, storage latency and path validation. A path inventory cache alone would leave the dominant read cost. A content map would still need an initial scan and a reliable way to invalidate uncommitted edits. Defer it. Use explicit scopes when the relevant subtree is known.

### Evaluation design

Alpha 1.5 (`8c08ef4`) and Alpha 1.6 each ran with and without syntax refinement. The lexical pair checks that disabling refinement preserves prior behavior. The independent curator froze reader `df6458fb` before retrieval changes. The standard manifest still requires five cases per group. The larger run sets `discoveryCount: 20` explicitly and keeps the other five groups at five each. Twenty discovery and five history cases use fresh historical pins. The other 20 are synthetic controls. The harness withheld one revoked case before dispatch. Only the curator held the key.

All arms used the same permitted snapshots and top-five limit. The native arm used the previous whole-word ripgrep and Git procedure. The four scout arms requested history only for history questions. Network access was denied during replay. A file hit requires the expected path, and a line hit also requires the designated line. A pair requires both on the same question. A designated assertion can be retrieved lexically without being classified as an assertion. These are retrieval measures only.

### First frozen run

Each discovery column below counts questions out of 20. The 20 questions covered 16 production paths and 20 test paths. All five arms completed without execution errors or reported external calls. The two lexical arms returned identical ranked locations. The registered scoring helper agreed with the curator.

| Arm | File first | File in five | Line first | Line in five | Test in five | Assertion in five | File + test in five | Line + assertion in five |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Native | 6 | 10 | 1 | 1 | 9 | 0 | 4 | 0 |
| 1.5 and 1.6 without syntax | 10 | 17 | 4 | 6 | 16 | 1 | 14 | 1 |
| 1.5 | 10 | 17 | 5 | 7 | 16 | 2 | 14 | 2 |
| Initial 1.6 | 10 | 17 | 5 | 7 | 16 | 1 | 14 | 1 |

Syntax added one decisive line in either version. In the initial candidate, three production files were absent and ten were retrieved with the wrong line. Four test files were absent and fifteen were retrieved without a designated assertion. Compared with native search, initial 1.6 gained eight production files and lost one, gained eight test files and lost one, and gained six decisive lines without losing any. Native ranked two designated tests first and both scout versions ranked zero first.

The sole paired loss from 1.5 was an assertion and its corresponding line + assertion pair. The file remained second. A direct check gave way to the opening line of a multiline check on a different edge case. The exact-line label measures citation quality. Neither result establishes full coverage. Across the 100 returned discovery leads, explicit assertion labels increased from two to five while designated assertion hits fell from two to one.

Native found four reachable origins first. Every scout arm found three, and only the scout arms reported the shallow gap. All scout versions searched on the five routine cases. No reasoned skips. Simulated controls give no live provider or approval credit.

### Syntax cost in the first pilot

Five requests per checkout (two exact, two discovery, one absent identifier) ran for five passes in fresh CLI processes. The starting arm rotated each request. Excluding pass one leaves 100 repeated observations per arm, including 40 discovery observations. Timing includes startup. The index and tracked size/mtime fingerprint stayed stable within each checkout. Ranks were identical in all four arms, with 19/20 expected files first, 20/20 in five and no primary hits for five absent identifiers.

| Arm | All median ms | All p95 ms | Discovery median ms | Discovery p95 ms | Discovery peak RSS MiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1.5 without syntax | 201.5 | 382 | 288.5 | 387 | 104 |
| 1.5 | 247.5 | 396 | 308 | 429 | 123 |
| Initial 1.6 without syntax | 210.5 | 377 | 296 | 379 | 100 |
| Initial 1.6 | 249.5 | 390 | 313.5 | 429 | 118 |

For initial 1.6, syntax raised discovery median latency on ai_sales from 341.5 to 412 ms, mech_ai from 199 to 254 ms and btrain from 285.5 to 313.5 ms. Pronto and Calliebrain changed by at most 2 ms. Both syntax arms produced four statement leads, two syntax fallbacks and zero assertion leads per 25 requests. This pilot measures scan and parser cost. Use independent questions to assess assertion selection.

### Confirmation after the citation change

The curator froze 20 replacement discovery questions (`58a851ae`) before the change. The 25 controls were retained and scored identically. The questions used different historical parents and behaviors. Some modules recur. Both sets concern btrain. Do not pool the two discovery sets or infer cross-project evidence accuracy from the timing pilots.

The final candidate gives a direct call priority over a result traced through a variable. It cites the actual operand of a multiline assertion and retains the opening line. In diagnostic replay the lost citation moved from the opening line to the invocation in the same related block. Both checks were direct. The designated assertion was still missed. The final candidate retained the one paired loss on the initial set. There was no further tuning.

| Arm | File first | File in five | Line first | Line in five | Test in five | Assertion in five | File + test in five | Line + assertion in five |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Native | 3 | 11 | 2 | 4 | 12 | 2 | 8 | 1 |
| 1.5 and 1.6 without syntax | 11 | 17 | 1 | 3 | 16 | 3 | 14 | 0 |
| 1.5 | 11 | 17 | 3 | 5 | 16 | 4 | 14 | 0 |
| Final 1.6 | 11 | 17 | 3 | 5 | 16 | 4 | 14 | 0 |

Final 1.6 tied 1.5 case by case on confirmation. In both builds enabling syntax gained two decisive lines and one assertion without a paired loss. Of 15 missing lines, three were missing files and twelve were wrong locations. Of 16 missing assertions, four were missing tests and twelve were wrong locations. Four questions returned both the line and the test file. None returned both the line and the designated assertion. Native returned one such pair.

Relative to native, final 1.6 gained eight production files and lost two, gained three lines and lost two, gained five tests and lost one, gained three assertions and lost one. The file plus test pair gained seven and lost one. The line plus test pair gained and lost two each. Native ranked five designated tests first, scout ranked two. The registered helper agreed with the curator. All arms completed without errors. No runtime access to the answer key, Pronto or Unblocked was needed.

### Final paired pilots

Both builds passed all 40 development cases. The final run compared 1.5 → 1.6 with syntax enabled, alternating arm order across 250 CLI invocations. Each first request ran 1.5 first. First-request times reflect uncontrolled cache state. The median and nearest-rank p95 exclude the first pass and cover 20 observations per arm per checkout.

| Checkout | First ms | Repeated median ms | Repeated p95 ms | Peak RSS MiB | Repeated text / skipped |
| --- | ---: | ---: | ---: | ---: | ---: |
| btrain `fa165fc3` | 306 → 198 | 269.5 → 262.5 | 335 → 330 | 99 → 118 | 641 / 14 |
| Pronto `6debe3f9` | 1,207 → 115 | 115 → 115.5 | 123 → 123 | 63 → 63 | 192 / 2 |
| Calliebrain `e583381e` | 1,018 → 279 | 328 → 329 | 391 → 392 | 125 → 120 | 1,168 / 7 |
| ai_sales `89ea5ccb` | 5,534 → 241 | 355 → 396 | 569 → 468 | 128 → 115 | 1,365 / 242 |
| mech_ai `c40ff950` | 5,684 → 5,080 | 214.5 → 201 | 273 → 264 | 98 → 98 | 774 / 115 |

All checkout fingerprints stayed stable within pairs. Both arms kept 19/20 expected files first, 20/20 in five and zero primary hits on the five absent identifiers. No pilot timed out. Four checkouts still reported partial coverage. Pooled repeated median moved from 254.5 to 252 ms and p95 from 476 to 424 ms. For discovery alone median rose from 311 to 321.5 ms. On ai_sales the repeated median rose 41 ms while p95 fell 101 ms. These runs show substantial variability. They do not establish a speedup. Median JSON was unchanged at 1,841 bytes.

**Decision.** Hold Alpha 2. The 40/40 development and 16/20 test targets passed. Production retrieval missed the 20/20 target on each set. The confirmation showed no advantage over 1.5, and one designated assertion remains lost in the first set. Keep the standalone work in review. Before another ranking change, measure selection of the correct test block separately from the assertion inside it, and distinguish finding the correct function from selecting a line. Retain the syntax-off comparison and collect independent labels outside btrain before claiming generalization.

## Alpha 1.7 · standalone multi-repository evaluation

### Protocol

Use Alpha 1.6 (`9e683fa`) as the paired baseline. Compare whole-word native search, 1.6, 1.7, 1.7 without syntax and 1.7 with a 128-file discovery budget. Use the normal history path for history controls. Keep the earlier 25 controls separate from the fresh discovery questions. The private evaluator reconstructs eligible tracked files from historical Git objects inside temporary repositories. Repository keys bind questions to locally permitted checkouts. A manifest cannot supply checkout paths or expand permissions. The curator retains the labels.

Count the first five leads, with at most one lead per file. Report the following measures separately.

- A file hit matches the designated path.
- A block hit places the primary line inside a labeled function or test interval.
- An exact hit matches a designated implementation line or assertion.
- A span hit includes a designated line within at most seven contiguous lines, including the primary line. A single anchor counts as a one-line span when no range is available.

A span can include a target by proximity. It does not earn exact-line credit. A pair requires both pieces on the same question. No result establishes that a test ran or that the behavior was verified.

### Independent results

The curator froze reader `9ae673a9` before tuning. Four new direct-parent discovery cases came from each of five repositories. One earlier pilot file recurs for a different behavior. Scopes varied from 10 text files to 301, so these small repository samples are descriptive. All arms completed without execution errors, timeouts or external calls. The registered scoring helper agreed with the independent scorer. The 25 controls from the prior comparison were retained by group, including one revoked case withheld before dispatch.

Each cell counts questions out of 20 with a hit in five. “Both blocks” means the correct function and test. “Exact pair” and “span pair” require both implementation and assertion evidence.

| Arm | Production file | Function | Exact line | Test file | Test block | Exact assertion | Both blocks | Exact pair |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Native | 18 | 5 | 4 | 11 | 6 | 1 | 3 | 1 |
| 1.6 | 19 | 14 | 6 | 19 | 10 | 0 | 7 | 0 |
| 1.7 without syntax | 19 | 14 | 3 | 19 | 12 | 0 | 9 | 0 |
| 1.7 full | 19 | 14 | 6 | 18 | 13 | 6 | 11 | 1 |
| 1.7 limited | 19 | 14 | 6 | 15 | 11 | 5 | 10 | 1 |

Compared with 1.6, full 1.7 retained every production outcome, gained six exact assertions and gained four test blocks while losing one. One test file fell out of five, taking the file pair from 18 to 17. Both versions ranked 13 production files first. The exact pair improved by one. Against native, 1.7 gained three and lost one exact line, gained six and lost one exact assertion, and exchanged one exact pair for another. Against syntax-off it gained three lines, six assertions and one exact pair but lost a test file. Questions and labels remained frozen after scoring.

| Full 1.7 by repository, out of four | File | Function | Exact line | Span line | Test | Block | Exact assertion | Span assertion | Span pair |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| btrain | 4 | 1 | 0 | 0 | 4 | 2 | 1 | 1 | 0 |
| Pronto | 4 | 3 | 2 | 2 | 2 | 1 | 0 | 1 | 0 |
| Calliebrain | 3 | 2 | 0 | 1 | 4 | 3 | 3 | 3 | 1 |
| ai_sales | 4 | 4 | 1 | 3 | 4 | 3 | 1 | 2 | 1 |
| mech_ai | 4 | 4 | 3 | 4 | 4 | 4 | 1 | 3 | 3 |
| Total | 19 | 14 | 6 | 10 | 18 | 13 | 6 | 10 | 5 |

Full 1.7 attached ranges to 59 of 93 hits. Reading every cited location would cover 382 lines compared with 93 single lines for 1.6, counting repeated citations. Three of five span pairs came from mech_ai. No pair was found in btrain or Pronto. The 128-file cap actually omitted files in ten questions. It lost three test files, two test blocks, one exact assertion and one span pair with no compensating gains. It kept all production hits. The other ten scopes fit within the cap.

Native found all four reachable origins in five and scout found three. Only scout detected shallow history. The retained controls do not measure live integrations. Neither Pronto services nor Unblocked participated.

### What the additional lines buy

The curator also checked distance to the nearest label within three lines on either side of each top-five anchor, without clipping at block boundaries. On 1.6 this covered 11 implementation lines, four assertions and three pairs. On 1.7 it covered 11 implementation lines, ten assertions and six pairs. These are hypothetical proximity counts only. Compared with this simple baseline, the displayed 1.7 ranges covered one fewer pair. The strongest measured improvement came from choosing better assertion anchors. Wider citations alone did not establish better precision.

In the lost test-file case, the returned set went from two candidate tests to one, with an extra terminology lead. The older test hit the right block but missed the assertion. The ranking change needs investigation. All scout arms searched on the five routine controls, leaving automatic skips unresolved.

### Checkout pilots

Both versions passed all 40 development cases. The five pilot requests per checkout comprise two exact identifiers, two discovery questions and one absent identifier. Five passes rotated the starting arm across four builds or configurations, for 500 CLI processes. The first request always ran 1.6 first. Repeated medians and nearest-rank p95 exclude pass one, leaving 20 observations per checkout per arm. Cache state was uncontrolled. Pilot ranks measure expected file retrieval and do not substitute for the independent benchmark.

Arrows compare full 1.6 → full 1.7. Peak RSS covers all passes. The limited column uses 1.7 with a budget of 128 files. Text counts vary by query when selected files are skipped.

| Checkout | Median ms | p95 ms | Peak RSS MiB | Limited median ms | Full / limited text files |
| --- | ---: | ---: | ---: | ---: | ---: |
| btrain `fa165fc3` | 269 → 268 | 332 → 327 | 119 → 118 | 137 | 641 / 126–128 |
| Pronto `6debe3f9` | 117.5 → 115.5 | 123 → 125 | 63 → 63 | 112.5 | 192 / 126 |
| Calliebrain `e583381e` | 343.5 → 363 | 476 → 416 | 113 → 120 | 123 | 1,168 / 128 |
| ai_sales `89ea5ccb` | 371.5 → 360 | 459 → 429 | 126 → 117 | 128.5 | 1,365 / 111–128 |
| mech_ai `c40ff950` | 219.5 → 199.5 | 448 → 399 | 103 → 101 | 108.5 | 781 / 82–100 |

All five checkout fingerprints were stable within the run. No timeouts occurred. The full arms, including syntax-off, ranked 19/20 files first, all 20 within five, and returned zero primary hits on all five absent identifiers. Four checkouts reported partial coverage even without the file limit. Limited search kept 12/20 expected files in five. It missed all four on btrain, three on Calliebrain and one on mech_ai. It preserved all four on ai_sales and Pronto. The first ai_sales request took 8,583 ms on 1.6 and 6,988 ms on full 1.7. Run order rules out a cold-start speed claim.

Pooled repeated median moved from 252.5 to 257 ms and p95 from 448 to 424 ms. The limited median was 123.5 ms. For discovery alone, full 1.7 took 326.5 ms at the median versus 285 ms with syntax off. Median discovery JSON increased from 2,126 to 2,313.5 bytes between versions.

**Decision.** Hold Alpha 2. Test retrieval passed the 16/20 floor but production retrieval missed 20/20. Keep full scans as the default. The limited mode is a partial preview only. Before promotion, investigate loss of the second test slot, distinguish wrong functions from wrong statements, compare citation strategies under an equal line budget and test whether a selective first pass can fall back without losing verification leads. Repeat with more than four questions per repository. Keep peer review and the earlier preview gates open.

## Alpha 1.8 · standalone multi-repository evaluation

### Comparison design

The baseline is Alpha 1.7 (`8367e28`). The independent comparison uses 50 new discovery subjects and 25 retained controls. The private reader checks the digest, per-case repository and historical commit, file eligibility and ten discovery questions in each of five repositories. The curator holds the labels. Compare the first five results from the native whole-word search, 1.7, 1.8 and 1.8 without syntax. A separate progressive run checks final results against normal retrieval and measures the first lead. No answer keys or private questions are distributed with the package.

For the citation comparison, keep the same anchor and give both strategies exactly the same number of lines for each lead, up to seven. Block spans stay within the enclosing function or test. The comparison window is centered around the anchor, moving at file boundaries and favoring the following line on even widths. Single-line leads stay single. Report these coverage counts separately from exact matches. A pair requires both implementation and assertion evidence on one question.

The curator froze reader `9a0a18c5` with 45 distinct direct-parent snapshots. The ten Pronto questions use six snapshots and Calliebrain uses nine. Each other repository uses ten. Two snapshots had appeared in previous comparisons on different topics. Subjects are historical code questions. A later commit need not have changed the labeled behavior. The comparisons used offline temporary checkouts, with no network calls, execution errors or timeouts. One revoked control was withheld before dispatch.

The ordinary and progressive runs agreed on sources, alternatives, counters, gaps, partial status and criteria for all 50 discovery questions. Every question yielded a preview. The two citation strategies used the same 243 anchors and 997 cited lines in total, counting each lead separately. They differed in placement on 85 leads.

### Independent discovery results

Each cell counts questions out of 50 with a hit in five, except for the single preview lead. An exact pair requires the designated implementation line and assertion in the same response. A span pair counts both when the cited ranges contain them. The registered helper agreed with the independent scorer.

| Arm | Production file | Function | Exact line | Test file | Test block | Exact assertion | Exact pair | Span pair |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Native | 29 | 6 | 4 | 23 | 19 | 3 | 2 | 2 |
| 1.7 | 44 | 32 | 14 | 47 | 31 | 25 | 10 | 17 |
| 1.8 without syntax | 44 | 29 | 6 | 45 | 27 | 4 | 2 | 2 |
| 1.8 | 44 | 32 | 16 | 46 | 31 | 26 | 11 | 19 |
| 1.8 preview | 4 | 3 | 1 | 1 | 0 | 0 | 0 | 0 |

The primary line in the first result was correct on 12 questions for 1.8 and 11 for 1.7. Both ranked the right production file first 29 times. The two file paths appeared together on 41 questions in 1.8 versus 42 in 1.7. Both correct blocks appeared on 24 versus 25. Only one of 50 previews identified a designated implementation line. No preview identified a designated assertion. The first lexical match is a progress signal with little evidentiary value.

At equal citation cost, block clipping covered 26 designated implementation lines versus 25 for the centered window. Both covered 28 assertions and 19 pairs. This sample gives little reason to change the default block boundary. The comparison with syntax disabled measures the combined contribution of block and statement selection, test refinement and ranges.

The prior 20-question replay is diagnostic only. The previously displaced test and its file pair returned. Compared with 1.7, test files rose from 18 to 19 and exact assertions from six to seven. One decisive line was lost, leaving five. Exact pairs held at one, while span pairs fell from five to four. These older results do not enter the fresh scores.

### Project results and paired losses

Each row covers ten questions. Reused snapshots and different scope widths limit generalization.

| Project | Production file | Function | Exact line | Test file | Test block | Exact assertion | Exact pair | Span pair |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| btrain | 9 | 7 | 2 | 10 | 6 | 3 | 1 | 2 |
| Pronto | 9 | 7 | 6 | 7 | 5 | 4 | 3 | 3 |
| Calliebrain | 7 | 4 | 2 | 9 | 8 | 7 | 1 | 3 |
| ai_sales | 9 | 7 | 4 | 10 | 6 | 6 | 4 | 6 |
| mech_ai | 10 | 7 | 2 | 10 | 6 | 6 | 2 | 5 |

Against 1.7 the production file and function scores were unchanged case by case. Exact lines gained two, assertions gained one, exact pairs gained one and span pairs gained two, with no losses on those measures. Both span-pair gains came from Calliebrain. Test files and file pairs each gained one and lost two. Both test-file losses came from Pronto. In each changed Pronto file list a refined check displaced an equally scored test or call. Eligibility alone does not identify which test is most relevant. Test blocks gained one and lost one, and block pairs lost one without a gain.

Against native, 1.8 gained 18 production files and lost three, gained 13 exact lines and lost one, gained 23 tests and 23 assertions without losses, and gained nine exact pairs without losses. Compared with syntax off, 1.8 gained ten lines, 22 assertions and nine exact pairs without losses. It gained three test files and lost two.

Retained controls were unchanged between scout builds. Both found three of four reachable origins and detected shallow history. Native found four origins. Neither scout build skipped any of the five routine tasks. The synthetic controls give no credit for semantic decisions or provider actions.

### Pilot design

Both builds passed 40/40 development cases. Each checkout received two exact identifiers, two natural questions and one absent identifier over five passes. The first arm rotated between 1.7, normal 1.8 and progressive 1.8. The first call always used 1.7 with uncontrolled cache state. Timing includes CLI startup. The first pass is excluded from repeated medians and nearest-rank p95. Arrows compare 1.7 with normal 1.8. Preview times measure the first JSON line for the 16 positive requests per checkout, with repeated tasks counted separately. Preview hits count how often that line identified the expected file. Final times cover all 20 repeated requests per checkout.

| Checkout | Median ms | p95 ms | Preview ms | Preview hits | Progressive final ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Calliebrain `e583381e` | 340.5 → 343.5 | 401 → 423 | 124 | 8/16 | 340 |
| Pronto `135fb840` | 126.5 → 126.5 | 134 → 156 | 107 | 8/16 | 126 |
| ai_sales `89ea5ccb` | 415.5 → 391.5 | 475 → 504 | 155.5 | 4/16 | 400 |
| btrain `fa165fc3` | 271.5 → 273.5 | 329 → 333 | 119 | 0/16 | 269.5 |
| mech_ai `c40ff950` | 206 → 208 | 282 → 279 | 113 | 12/16 | 208 |

All five checkout fingerprints stayed stable within the pilot. All 375 calls completed without timeout. All arms placed 19/20 expected files first and 20/20 within five, with no primary hits for the five absent identifiers. The emitted final result matched ordinary 1.8 after removing the phase field in all 125 pairs. Ordinary repeated median was 263.5 → 265 ms and p95 was 449 → 447 ms. Progressive median completion was 263.5 ms and p95 was 478 ms. Median response size increased from 1,841 bytes for ordinary 1.8 to 2,044 bytes for both progressive records combined across all repeated requests.

For positive requests, the preview arrived at median 114.5 ms and p95 203 ms. It hit the expected file on 32/80 repeats. These repeated pilot tasks include exact identifiers, whereas the independent discovery questions are different and more difficult. Do not infer independent accuracy from pilot preview timing.

**Decision.** Hold Alpha 2. Test-file retrieval passed the 40/50 floor, but 44/50 production files fell short of 50/50. Keep progressive output opt-in. Wait for the final result before relying on a citation. Preserve block boundaries for now. Prioritize test tie-breaking, missed production files and line selection within the correct function. Assess any future preview policy on time to the first correct lead as well as time to the first output. Peer review and earlier preview gates remain open.

## Offline experiments after Alpha 1.8

### Scope and method

These experiments use the 50 discovery questions from reader `9a0a18c5` and the unchanged Alpha 1.8 runtime at `545b260`. The labels stayed with the independent curator. The previously reported outcomes were known before the comparison. Treat this as a diagnostic replay. It is not a new holdout. The 25 unrelated controls are outside the denominator. All 50 baseline lists reproduced the archived paths and lines before running the experiments.

Each question used a temporary historical checkout with only eligible tracked files in the permitted scope. The reader verified the manifest digest and reused the pinned reconstruction procedure. Network access was denied. Model weights and runtimes were already installed locally. No project code ran. There was no external provider, live checkout index or persistent embedding store. The offline runner and per-case results remain private. The [experimental helpers](../test/context-scout/experiments.mjs) and [synthetic tests](../test/context-scout/experiments.test.mjs) are outside the CLI.

- **Path control.** Run the existing `--read-limit 32` on the same inputs. This control ran separately after the other arms.
- **Disposable map.** Scan permitted working bytes within the ordinary file and byte caps. Extract path, declaration and test-title terms. Weight matching terms by inverse file frequency. Add 40% of the strongest directly linked file score using relative JavaScript imports or calls with a unique declaration name. This is a heuristic, not module resolution.
- **Embeddings.** Use the cached Potion Code 16M v2 tokenizer and weights through zvec-grep 0.2.1. Embed the path and first 24 declaration names or test headings per file. Compare normalized 256-dimensional vectors by dot product, with a 256-token limit. This evaluates compact file descriptions, not embeddings of every passage.
- **Hybrid.** Combine map and vector rankings by summing reciprocal ranks with a constant of 20 and equal weight. Each routing arm reserves up to 20 source or other files and 12 test files, then fills remaining positions to 32. Run unchanged scout on the selected paths. This rereads the files and can still miss semantically related text without lexical matches.
- **Evidence reranking.** Keep the five original files in order, or fewer when fewer were returned. Retain the anchor plus up to two alternative lines in its block, or within 12 lines on either side when no block is known. The rule scores two points per distinct matching term, one for a branch or exit and three for an assertion in a test. The local Qwen3 reranker (0.6B, Q8, Metal, node-llama-cpp 3.20.0) independently ranks the same choices using the question, file path and single-line code. It does not execute the code or generate a proof. Keep the original on missing or invalid scores.

The local model input checks reject long, ambiguous or sensitive-looking payloads, including apparent URLs, email addresses and credential markers. Only the approved snapshots entered this experiment. The checks confer no disclosure authority. Of 7,779 file observations, 1,621 file descriptions were withheld from embedding, including 1,063 of 2,213 in Calliebrain. The embedding-only arm cannot recover those through vector similarity. Hybrid can still use the local lexical map. The line model compared 615 candidates for 213 of 243 leads. The remaining 30 kept their anchors. The rule changed 28 anchors and the model changed 57.

### Cost of routing and reranking

Timings are milliseconds within a long-lived local Node process on temporary checkouts. They exclude snapshot reconstruction and process startup. For the full, map, embedding and hybrid arms, average two lookups per question in opposite orders before taking the median or nearest-rank p95 across questions. Each routed lookup includes scout's file selection and reading. Setup adds the measured extraction and encoding times per question. The full baseline also ran before map creation, so these are warm-cache comparisons. The path control uses its second call.

| Search | Files scanned, mean | Reuse median ms | Reuse p95 ms | Median with setup ms |
| --- | ---: | ---: | ---: | ---: |
| Full 1.8 | 155.6 | 54.4 | 127.6 | 54.4 |
| Path limit | 29.1 | 32.2 | 52.1 | 32.2 |
| Map | 29.1 | 37.2 | 76.8 | 92.5 |
| Embeddings | 28.5 | 33.4 | 47.9 | 103.9 |
| Hybrid | 29.1 | 36.3 | 68.6 | 107.8 |

The table counts files read by scout after routing. Building the disposable map required a full pass over the authorized scope first. Median build time was 55.8 ms. Encoding added a median 8.5 ms. Hybrid route selection itself took 0.5 ms at the median. Initial model load, excluded from the table, added 51 ms for the tokenizer and embeddings and 1.36 seconds for the neural reranker in the measured process. These are local measurements, sensitive to cache and hardware. Combined process RSS sampled after each case peaked at 1,148 MiB with both models loaded. This does not isolate either model's memory.

No map-based arm recovered its build cost on the first lookup in any of the 50 comparisons. Hybrid saved 1,052 ms summed across one warm lookup for each question, versus 3,652 ms summed for construction and encoding. At those rates it would take about four similar lookups against the same unchanged scope to break even in aggregate. Only 25 of 50 cases would individually come out ahead at four lookups. This extrapolates from repeated queries. It excludes freshness checks, invalidation and startup. A one-shot CLI cannot reuse this in-memory state across invocations.

The rule pass took 0.22 ms at the median given the text in memory. Neural scoring alone added a median 833 ms and p95 1,021 ms. Adding the measured scoring time to the mean warm full search per question gave a median 891 ms. This excludes building the candidate lines. These measurements are separate from the fresh-process pilots above.

### Paired discovery results

Counts are out of 50. A pair requires the two designated items in one top-five response. The independent scorer and registered helper agreed. The path-only control returned one empty result, counted as a miss.

| Arm | Production file | Test file | Both files | Exact line | Assertion | Exact pair | Span pair |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Full 1.8 | 44 | 46 | 41 | 16 | 26 | 11 | 19 |
| Path limit | 39 | 33 | 29 | 13 | 19 | 6 | 13 |
| Map | 42 | 45 | 38 | 16 | 25 | 10 | 18 |
| Embeddings | 42 | 30 | 26 | 14 | 17 | 9 | 15 |
| Hybrid | 44 | 46 | 41 | 16 | 26 | 11 | 19 |
| Rule | 44 | 46 | 41 | 18 | 24 | 9 | 21 |
| Neural | 44 | 46 | 41 | 20 | 16 | 6 | 20 |

Hybrid preserved all designated top-five outcomes case by case. It changed 29 of the baseline's 243 file slots by membership. It ranked 30 correct production files first, up from 29. The map alone lost three file pairs and one exact pair without gains. The path control gained two file pairs but lost 14. Embeddings gained one file pair and lost 16. They found zero designated Calliebrain test files. Compact descriptions, withheld inputs and lexical filtering after routing all limit what this experiment says about embeddings in general.

With fixed files, the rule gained three implementation lines and lost one. It gained two assertions and lost four. It gained one exact pair and lost three, while gaining two span pairs without losses. Neural scoring gained four lines without losses but gained three assertions and lost 13. It lost one exact pair in every project, with no gains. A model ranking an isolated line can choose a nearby assertion about a different branch.

| Project, ten questions each | Full and hybrid exact pairs | Map | Embeddings | Rule | Neural | Full → hybrid warm median ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| btrain | 1 | 0 | 1 | 2 | 0 | 94.8 → 54.6 |
| Pronto | 3 | 3 | 2 | 2 | 2 | 23.1 → 23.2 |
| Calliebrain | 1 | 1 | 0 | 1 | 0 | 77.9 → 42.5 |
| ai_sales | 4 | 4 | 4 | 3 | 3 | 56.2 → 36.1 |
| mech_ai | 2 | 2 | 2 | 1 | 1 | 37.1 → 32.1 |

### Follow-up diagnostics and decision

After seeing the assertion losses, the curator scored two additional variants using the existing predictions. Both kept Alpha 1.8 test anchors unchanged. Production-only neural scoring reached 13 exact pairs (+2, no losses) and 20 span pairs (+1, no losses). Production-only rule scoring reached 12 exact pairs (+2, −1) and 20 span pairs (+1, no losses). All paired changes were in mech_ai. Neither variant has an independent timing measurement or a fresh validation set.

Even choosing the right candidate with the private answers separately for every slot would cap this fixed-file experiment at 25 implementation lines, 31 assertions and 17 exact pairs. This is an upper bound on the offered choices. It would still miss 33 pairs. Improving the candidate pool deserves priority over changing rerankers.

**Keep the standalone default unchanged.** Hybrid routing is worth a fresh trial for batches of related questions on the same authorized, immutable snapshot. Test actual batches, uncommitted edits, scope changes and invalidation costs before considering reuse in a working tree. For evidence quality, generate alternatives from several plausible functions and test blocks, and measure whether the correct pair is available before ranking. Keep source-only reranking as a control. Do not introduce a persistent index, model dependency or Alpha 2 activation on these results.

## Alpha 1.9 · standalone five-repository evaluation

The independent curator froze reader `5b59e57f`, key `f2f49a26` and scorer `cf74485e` before retrieval changes. The 50 discovery questions cover distinct behaviors, ten per project. They share 44 direct-parent snapshots, 34 used in earlier rounds. Pronto and Calliebrain each use eight snapshots, ai_sales and btrain nine each, mech_ai ten. Treat the topics as fresh and the codebases as familiar. The separate 25 controls stayed fixed. The offline reader validated all 75 records and withheld one revoked control before dispatch. No errors, timeouts or external calls occurred.

### Selected evidence in the first five results

Each cell counts discovery questions out of 50. A file pair requires both files. An exact pair requires both designated lines. A span pair allows the existing bounded citation ranges. The registered checks agreed with the independent scorer.

| Arm | Production file | Function | Line | Test file | Test block | Assertion | File pair | Exact pair | Span pair |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Native | 32 | 6 | 4 | 24 | 13 | 0 | 15 | 0 | 0 |
| 1.9 syntax off | 44 | 31 | 3 | 36 | 27 | 6 | 33 | 0 | 0 |
| 1.8 | 44 | 32 | 12 | 38 | 32 | 22 | 35 | 5 | 14 |
| 1.9 | 44 | 32 | 12 | 38 | 32 | 22 | 35 | 5 | 14 |

The two Alphas returned identical primary hits, including assertions, on every discovery case. The new production rule looks for two distinctive terms in a simple call argument. It moved a synthetic fixture but produced no measurable improvement here. Against syntax off, syntax gained nine production lines without losses, gained 17 assertions and lost one, and gained five exact pairs without losses. Against native it gained 16 production files and lost four, gained 16 tests and lost two, and gained five exact pairs without losses.

For both Alphas the five routine controls yielded four targets and no reasoned skips. History located three origins in five, including one shallow-history gap in the set. Evidence, reuse and provider controls returned some source material on zero, one and zero cases respectively. Retrieval earns no action or judgment credit. These capabilities remain outside standalone discovery.

### Candidate coverage before choosing a winner

Count a question once if the labeled location occurs anywhere in the offered choices on the same first five hits. Include the selected line even when there are no alternatives. This is a ceiling with perfect selection. The CLI continues to select one primary lead per file. Candidate generation reuses the syntax shortlist and existing reads. It offers locations across blocks in rounds, keeping test alternatives separate from assertion selection. Python uses lexical checks. JavaScript uses function ownership and comment-masked syntax.

| Choices per hit | Total locations across 227 hits | Production line | Assertion | Exact pair |
| --- | ---: | ---: | ---: | ---: |
| Primary only | 227 | 12 | 22 | 5 |
| Earlier experiment, up to three | 579 | 22 | 30 | 13 |
| 1.9 first three | 532 | 16 | 32 | 9 |
| 1.9 up to eight | 1,215 | 21 | 34 | 15 |

| Repository, ten questions each | Selected file pairs | Selected exact pairs | Selected span pairs | Earlier three pair ceiling | New three | New eight |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| btrain | 8 | 0 | 5 | 3 | 0 | 2 |
| Pronto | 4 | 0 | 1 | 0 | 0 | 2 |
| Calliebrain | 7 | 2 | 2 | 4 | 4 | 4 |
| ai_sales | 8 | 2 | 4 | 4 | 3 | 4 |
| mech_ai | 8 | 1 | 2 | 2 | 2 | 3 |

At the same three-slot cap the new method gained three pairs and lost seven. With eight slots it gained seven and lost five against the earlier experiment. Production coverage gained six lines and lost seven, while assertion coverage gained four with no losses. The wider lists more than doubled the earlier location count and still missed 35 pairs. On these discovery responses candidate metadata added about 1.9 KB at the median. Keep it opt-in. Counts from different readers cannot establish a trend across versions.

### Paired command pilots

Both versions passed all 40 development questions. On each checkout rotate 1.8, ordinary 1.9 and progressive 1.9 over two identifiers, two questions and one absent identifier for five passes. The first pass is excluded from repeated timings. All 375 calls completed, checkout fingerprints stayed stable and progressive finals agreed with ordinary results. All target ranks were unchanged. Across the 25 distinct prompts 19 of 20 positives ranked first and one mech_ai question ranked third. All five negatives stayed empty.

Median and p95 columns show 1.8 → ordinary 1.9 in milliseconds. Preview timing covers positive prompts that emitted a preview. Preview hits count the requested file across four repeated passes.


| Checkout | Median ms | p95 ms | Preview ms | Preview hits | Progressive final ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Calliebrain `e583381e` | 322.5 → 323 | 384 → 383 | 116.5 | 8/16 | 326.5 |
| Pronto `97ba1f58` | 114 → 113.5 | 121 → 121 | 97.5 | 8/16 | 114 |
| ai_sales `89ea5ccb` | 329.5 → 330 | 426 → 429 | 139.5 | 4/16 | 328.5 |
| btrain `fa165fc3` | 254.5 → 254.5 | 315 → 314 | 112 | 0/16 | 258.5 |
| mech_ai `c40ff950` | 195.5 → 194 | 260 → 262 | 105 | 12/16 | 193 |

Across the 100 repeated calls per arm median time moved from 247.5 to 247 ms, p95 from 399 to 408 ms and maximum reported RSS from 119 to 127 MiB. Discovery medians were 305.5 and 304.5 ms. Median preview time was 106 ms with 32/80 expected hits. The first command always ran 1.8 first, including a 5,654 ms ai_sales start. Caches were uncontrolled. No cold-start advantage can be inferred.

### Disposable hybrid sessions

Use three five-question sessions per project with rotating starting prompts on temporary tracked copies of eligible pilot text. Alternate full and routed searches in one process. Load cached potion-code-16M-v2 locally with network denied. Screen query and card payloads, fuse graph and embedding rankings, and restrict routed search to 32 files. Bind each map to one checkout and scope. Re-read and hash eligible text on every route. Close after each session. These timings include validation and search but exclude copy preparation and one 48 ms model load. After each batch append a newline in the temporary copy. All 15 edits caused rebuilds with identical routing to fresh maps. Fixture tests also cover same-size edits, additions, deletions, scope isolation, fallback and close.

| Project | First median ms, full → hybrid | Repeat median ms, full → hybrid | Total ms, full → hybrid | Identical ordered path and line lists |
| --- | ---: | ---: | ---: | ---: |
| btrain | 124 → 275 | 165 → 88 | 2,343 → 2,018 | 3/15 |
| Pronto | 45 → 71 | 43 → 53.5 | 657 → 856 | 12/15 |
| Calliebrain | 170 → 262 | 244 → 109.5 | 3,327 → 2,143 | 9/15 |
| ai_sales | 227 → 367 | 245.5 → 126 | 3,471 → 2,666 | 6/15 |
| mech_ai | 83 → 207 | 118 → 85.5 | 1,609 → 1,663 | 9/15 |

Total time fell from 11,407 to 9,346 ms (18%). Both strategies met the first-file or empty-result expectation on 72/75 calls. Only 39/75 complete ordered lists agreed. The pilot repeats familiar prompts and does not establish equal retrieval quality on unseen cases. This experiment assumes a sequential caller with a stable checkout during each query. No model, cache or session API ships in the command.

**Hold Alpha 2.** Production files missed the 50/50 target by six and test files missed 40/50 by two. Of the 45 missing exact pairs, 15 lacked a file pair, 20 had both files but lacked at least one offered line, and ten had both lines available but selected incorrectly. Prioritize the 20 within-file misses. Compare the earlier local statement window with syntax choices under a fixed slot budget, retaining the stronger test coverage. Inspect file misses separately, especially Pronto. Keep hybrid routing experimental until independent multi-question sessions establish whether the changed lists lose evidence.

## Alpha 1.10 · standalone five-repository evaluation

On the previous reader Pronto found nine production files but only four tests. Five of six test misses left at least one result slot unused. Four returned another test and two returned no tests. Across all projects 59 of 136 production hits lacked a function block. These observations motivated filling unused result slots and trying a local statement window before selecting alternatives from other functions.

The independent curator froze reader `03a07afd`, key `04956c00` and scorer `b47eebf5` before retrieval changes. Each repository contributes ten fresh behaviors. All 47 distinct historical snapshots had appeared in previous comparisons. Pronto uses nine, Calliebrain eight and the other three projects ten each. Some Pronto functions recur with different behaviors and checks. The 25 controls stayed fixed. The offline harness validated 75 records and withheld one revoked control before dispatch. No live providers or map routing were used.

### Comparison method

Use the first five hits for each discovery question. Compare the same reader against native search, Alpha 1.9 (`f7e264d`), Alpha 1.10 and Alpha 1.10 without syntax. Each comparison of three choices includes the primary line. The earlier statement-window experiment runs on the exact files and selected lines returned by 1.10. The 1.9 prefix uses its own original results. Some files have fewer available choices, so equal caps can produce different total counts. A ceiling assumes perfect selection with the hidden labels. The normal CLI still chooses one line per hit.

All 232 existing hits retained their order, line and primary metadata. Every existing test candidate list stayed identical. The 11 supplemental leads on six questions used nearby terms. They comprised four production files and seven tests. Eight were in Pronto, two in ai_sales and one in Calliebrain. No counterpart based on a matching filename and one term was returned in this replay. The 25 control result lists did not change. No timeouts, execution errors or external calls occurred.

Across the 50 questions the optional lists added about 2.0 KB per response at the median, up from 1.9 KB. The new lists contain 86 lexical alternatives. They may come from outside the syntax shortlist. The fallback only uses text from the current read and does not expand the searched scope.

### Independent results in the first five hits

Each cell counts questions out of 50. The independent scorer and registered checks agreed on primary results and reconstructed ceilings. A pair requires both designated pieces of evidence in the same response.

| Arm | Production file | Test file | Both files | Production line | Assertion | Exact pair | Span pair |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Native | 32 | 21 | 14 | 2 | 0 | 0 | 0 |
| 1.9 | 42 | 39 | 37 | 11 | 12 | 5 | 11 |
| 1.10 | 42 | 40 | 37 | 11 | 12 | 5 | 11 |
| 1.10 syntax off | 42 | 36 | 33 | 2 | 6 | 1 | 1 |

The two Alphas each located 24 production functions, 23 test blocks and 16 block pairs. They each covered 20 production lines and 20 assertions within their spans. Syntax gained four file pairs and four exact pairs with no losses against syntax off, though it gained eight assertions and lost two. Against native, 1.10 gained 15 production files and lost five, gained 19 tests with no losses and gained 24 file pairs while losing one.

| Project, ten questions each | Production | Tests 1.9 → 1.10 | Both files | Three-choice pair ceiling 1.9 → 1.10 | Eight-choice pair ceiling 1.9 → 1.10 |
| --- | ---: | ---: | ---: | ---: | ---: |
| btrain | 8 | 8 → 8 | 8 | 3 → 4 | 5 → 6 |
| Pronto | 7 | 6 → 7 | 4 | 2 → 1 | 2 → 2 |
| Calliebrain | 7 | 5 → 5 | 5 | 2 → 2 | 4 → 4 |
| ai_sales | 10 | 10 → 10 | 10 | 4 → 5 | 5 → 6 |
| mech_ai | 10 | 10 → 10 | 10 | 4 → 4 | 5 → 5 |

On retained controls both Alphas found four of five routine targets, searched all five without skips and found three of five history origins at ranks one and five with one shallow-history gap. Native found three routine targets and four history origins. Evidence, reuse and provider groups returned any source on zero, one and zero questions respectively for the Alphas, versus two, three and five for native. Retrieval alone earns no semantic or action credit.

### Candidate coverage at fixed caps

| Strategy | Total locations | Production line | Assertion | Exact pair |
| --- | ---: | ---: | ---: | ---: |
| Earlier local window on 1.10 files, three | 642 | 20 | 21 | 13 |
| 1.9 first three | 568 | 22 | 26 | 15 |
| 1.10 first three | 653 | 24 | 26 | 16 |
| 1.9 up to eight | 1,310 | 27 | 30 | 21 |
| 1.10 up to eight | 1,399 | 31 | 30 | 23 |

At three slots, 1.10 gained six production lines and lost four against 1.9. It gained three exact pairs and lost two. Against the earlier window on the same files it gained five pairs and lost two. At eight slots the gains over 1.9 were four production lines and two exact pairs with no losses. Assertion ceilings did not change against 1.9. Removing the 86 lexical alternatives without refilling the slots costs two production lines (Pronto and mech_ai) and one pair (mech_ai) at either cap. This is a diagnostic on scored data.

Only one of the 11 extra leads hit a designated path, a Pronto test. No production file or file pair was recovered. The sole previously empty discovery result gained four weak matches. Unlabeled files might still be useful but this benchmark gives them no credit. Treat the cost in additional reading as a real tradeoff.

### Paired command pilots

Both versions passed all 40 development questions. Rotate ordinary 1.9, ordinary 1.10 and progressive 1.10 over two identifiers, two natural-language questions and one absent identifier per project. All 375 invocations finished without timeouts and checkout fingerprints stayed stable. The progressive final results agreed with the ordinary command. Nineteen of 20 distinct positives ranked first, one mech_ai question ranked third and all five negatives stayed empty. No expected rank changed.

The table excludes the first pass. It compares median and p95 milliseconds for 1.9 → 1.10 over the four repeated passes. Preview hits count the requested file on positive prompts.

| Checkout | Median ms | p95 ms | Preview ms | Preview hits | Progressive final ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Calliebrain `e583381e` | 331 → 337.5 | 391 → 400 | 120 | 8/16 | 336.5 |
| Pronto `97ba1f58` | 120 → 119 | 126 → 127 | 103 | 8/16 | 119.5 |
| ai_sales `89ea5ccb` | 338 → 343 | 439 → 424 | 141 | 4/16 | 347.5 |
| btrain `fa165fc3` | 266.5 → 264 | 327 → 320 | 119.5 | 0/16 | 266.5 |
| mech_ai `c40ff950` | 200 → 200.5 | 264 → 267 | 109 | 12/16 | 201 |

Across 100 repeated calls per arm the median moved from 256 to 253 ms, p95 from 406 to 411 ms and maximum reported RSS from 129 to 123 MiB. Natural-language medians were 322 and 309.5 ms. Median preview time was 110 ms with 32/80 expected hits. Treat small differences as noise. The first command always ran 1.9 first, including 7,452 ms on ai_sales and 4,809 ms on mech_ai. Cache state was uncontrolled. The experiment supports no cold-start conclusion.

**Keep Alpha 2 on hold.** Test files met 40/50, production files missed 50/50 by eight. Of 45 missed exact pairs, 13 lacked both files together, 14 had both files but lacked one or more necessary choices and 18 had both lines available but failed to select them. Prioritize selection on fixed files and fixed candidate lists. Evaluate source and assertion choices separately before trying joint ranking. Preserve strong checks and measure paired losses at both caps. For sparse results, compare requiring a direct import or call against placing weak matches in a separate opt-in section. Investigate the five production files native found and 1.10 missed. Keep maps outside the installed CLI.

## Alpha 1.11 · final standalone evaluation

The agreed stop rule closes Alpha 1 after this comparison. T225–T233 consolidate the earlier gates. The new file milestone is 45/50 production files within five results. Track test files (40), complete file pairs (40), improvement in exact pairs, development (40/40), five reasoned skips and zero unsafe skips separately. A file hit does not demonstrate that the right line was selected. Peer review and the decision on Alpha 2 remain separate.

### Development and controls

The 1.10 diagnostic on reader `03a07afd` found 42 production files in five and 48 in twenty. Tests rose from 40 to 44 and file pairs from 37 to 43. The union with native search could cover 49 production files. The expanded list changes quotas and sparse filling. It supplies an upper bound for those lists, with no assurance a five-result reranker will recover the targets.

The first field-weighted trial changed 13 lists on that development set, gaining and losing one production file and losing one file pair. The literal-only and initial statement-only trials had no primary changes. Before confirmation we protected existing statement leads and linked definitions, retained the first result and test slots, and restricted promotion to complete scans. The source selector also handled questions about a single return. We froze alternatives before seeing fresh scores.

The independent curator selected ten new behaviors per project on 40 distinct direct-parent snapshots. Of these 31 were new to the series. The ten Pronto behaviors share one new snapshot, btrain uses nine and the other three projects ten each. Reader `0da2d60f`, key `f74482ce` and scorer `9ce81931` cover 50 discovery cases plus 25 retained controls. Ten separate synthetic lookalikes (`2fe01069`) test whether the command searches when the wording suggests a risk. The offline harness checked repository and snapshot pins, filtered paths and withheld one revoked case before dispatch.

### Frozen alternatives

- **Reliability** retains 1.10 retrieval with revised routine routing and limits.
- **Files** computes query-term counts during the existing scan. Declaration, path, executable and incidental matches contribute differently. Saturation, document frequency, literal matches and length normalization inform one possible replacement among the first 20 ranked results. A unique literal declaration can supply a spare lead when there is no ordinary source.
- **Combined** adds a statement selector for returned local computations and explicit return questions. **Assertions** separately gives more weight to distinctive actual operands of import-linked assertions. The latter is an offline experiment only.
- **Syntax off** uses the combined build without syntax refinement. Native and frozen 1.10 (`0958298`) supply reference results.

The resource controls exercise an active child that ignores ordinary termination, a history deadline after a working hit, output overflow, oversized input and cancellation before history. A packed offline installation also runs against a delayed Git stand-in. No runtime model, persistent map or provider is required.

### Independent results

Each row counts questions out of 50 with a hit in the first five. The independent scorer and registered checks agreed. All discovery cases returned results, with no errors, timeouts or external calls.

| Arm | Production file | Test file | File pair | Production line | Assertion | Exact pair | Span pair |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Native | 30 | 24 | 17 | 3 | 1 | 0 | 0 |
| 1.10 | 45 | 38 | 35 | 14 | 16 | 8 | 15 |
| Reliability (retained 1.11) | 45 | 38 | 35 | 14 | 16 | 8 | 15 |
| Files | 45 | 38 | 35 | 14 | 16 | 8 | 15 |
| Combined | 45 | 38 | 35 | 14 | 16 | 8 | 15 |
| Assertions | 45 | 38 | 35 | 14 | 16 | 8 | 15 |
| Syntax off | 45 | 40 | 36 | 5 | 3 | 0 | 0 |

The five tied arms agreed on every scored discovery outcome, including 25 production functions, 31 test blocks and 19 complete block pairs. Spans covered 20 production lines and 29 assertions. Their candidate lists could yield at most 32 production lines, 32 assertions and 23 exact pairs with perfect selection. The file variant changed 17 result sets and reduced total offered locations from 1,497 to 1,465. No unique literal fallback appeared. The additional statement and assertion rules did not change those results. The retained build reproduces every 1.10 primary result and candidate list. The higher production count than the previous round comes from changing the questions.

Relative to native, 1.11 gained 17 production files and lost two, gained 15 test files and lost one, and gained 19 file pairs while losing one. Relative to syntax off, it gained two test files and lost four, and gained two file pairs and lost three. It gained eight exact pairs and 15 span pairs with no losses against either reference.

| Repository, ten questions each | Production | Test | File pair | Exact pair | Available exact pair |
| --- | ---: | ---: | ---: | ---: | ---: |
| btrain | 9 | 8 | 7 | 2 | 4 |
| Pronto | 9 | 3 | 3 | 0 | 1 |
| Calliebrain | 8 | 7 | 6 | 0 | 5 |
| ai_sales | 9 | 10 | 9 | 4 | 7 |
| mech_ai | 10 | 10 | 10 | 2 | 6 |

Pronto had six test hits without syntax and three with it. The ten questions share one snapshot, so these outcomes should not be treated as ten independent projects. Across all projects 15 of the 42 missed exact pairs lacked both files together, 12 had the files but lacked a needed candidate, and 15 had both candidates available.

### Routine and other controls

All six Scout configurations searched and scanned one file for each of the five routine tasks. They found four targets but earned zero correct skips. The ten separate risky lookalikes all triggered a search with a reason and no external calls. Keep the narrowly tested copy-edit rules for their demonstrated fixture behavior. No independent skip improvement was established. No control wording was used to retune the rules. History found three of five origins at ranks one and five with a shallow-history gap, compared with four for native. Evidence, reuse and provider groups returned any source for zero, one and zero cases respectively versus two, three and five for native. No action or judgment credit follows.

### Final selection

Experimental commit `0535a82` records the combined candidate. Revert its ranking, literal fallback and statement changes because they offered no scored gain. Keep the frozen reliability configuration, including explicit incomplete reasons and cancellable Git execution. The assertion experiment stayed outside the installed command. Both 1.10 and the retained build passed 40/40 development cases. All 180 focused tests on the retained build passed, including offline packaging. The experimental build had five additional tests for the removed retrieval rules.

### Five paired command pilots

Run 1.10, retained 1.11 and progressive 1.11 over two identifiers, two questions and one absent identifier per checkout for five passes. Rotate starting arms across both projects and requests. All 375 calls completed without timeouts. Fingerprints stayed stable and progressive finals agreed with ordinary 1.11. Nineteen of the 20 distinct positive targets ranked first, one mech_ai target ranked third and all five negatives stayed empty. All ranks were unchanged.

The first pass is excluded from repeated timings. Median and p95 are in milliseconds for ordinary 1.10 → 1.11. Preview hits count the expected file on the 16 positive repeated prompts per project.

| Checkout | Median ms | p95 ms | Preview ms | Preview hits | Progressive final ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Calliebrain `e583381e` | 345.5 → 346 | 399 → 392 | 123 | 8/16 | 343.5 |
| Pronto `5b0b283b` | 119.5 → 122.5 | 134 → 132 | 104.5 | 8/16 | 121.5 |
| ai_sales `89ea5ccb` | 343.5 → 344.5 | 444 → 442 | 148.5 | 4/16 | 349.5 |
| btrain `fa165fc3` | 271 → 274 | 334 → 338 | 119 | 0/16 | 276 |
| mech_ai `c40ff950` | 228.5 → 214 | 309 → 290 | 115.5 | 12/16 | 221.5 |

Across 100 repeated calls per arm, median time moved from 261.5 to 262.5 ms and p95 from 417 to 427 ms. Peak reported RSS moved from 128 to 125 MiB. Question medians were 325.5 and 322.5 ms. Preview median was 115.5 ms with 32/80 expected files. The first invocation reached 5,674 ms on mech_ai with 1.11 first and 5,611 ms on ai_sales with 1.10 first. Caches were uncontrolled. Repeated timings do not demonstrate cold-start readiness.

**Freeze Alpha 1 here.** Production files met 45/50, but test files missed 40/50 by two, complete file pairs missed 40/50 by five and exact pairs did not improve. Routine skips missed 5/5. Keep the working baseline and the outstanding criteria visible. No further retrieval tuning is scheduled. The next decision concerns scope for Alpha 2 and peer review. No wider activation follows from this comparison.

## Alpha 3 offline continuity pilot

At `69be1e1` the offline-installed CLI answered both fixed identifier questions in each checkout. Each row uses a new private store and separate processes for fresh search, save, three shows, one unchanged refresh, the second identifier as a follow-up and forget. Times are milliseconds including startup. Show is the median of three. Output sizes compare fresh JSON and one show in bytes.

| Checkout | Fresh | Save | Show | Refresh | Ask | Fresh → show bytes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| btrain `fa165fc` | 473 | 335 | 109 | 116 | 310 | 1,619 → 1,246 |
| Pronto `df734ec` | 2,688 | 218 | 108 | 110 | 225 | 1,168 → 993 |
| Calliebrain `e583381e` | 2,313 | 377 | 111 | 120 | 380 | 1,587 → 1,244 |
| ai_sales `89ea5ccb` | 7,999 | 4,763 | 106 | 105 | 444 | 2,045 → 1,443 |
| mech_ai `c40ff95` | 6,409 | 2,104 | 107 | 106 | 274 | 1,740 → 1,291 |

All 15 reopens and five unchanged refreshes retained the same paths and lines with zero discovery scans. The median of 15 shows was 108 ms. The five fresh searches scanned 4,251 files and read 54,711,580 bytes. One reopen per repository checked 793,415 source bytes in total, a 98.5% reduction excluding Git inventory and the state file. Combined JSON fell from 8,159 to 6,217 bytes (23.8%). The schemas differ. This measures serialized size, not model tokens or answer quality.

All follow-ups retained prior spend, both expected files were found per checkout, deletion emptied all five private stores, and the Git index listing and tracked size and modification time checks stayed stable. All reported zero external calls. Pronto was a Git fixture only. Four original scans reported partial results. Those warnings still apply.

Fresh search always ran first. Uncontrolled filesystem caches and one first search per repository preclude a reliable speedup estimate. Saves on ai_sales and mech_ai were expensive. The benefit demonstrated here applies to repeated inspection of the same references. New questions may still scan the original scope.

## Alpha 4 reverse impact evaluation

**Acceptance.** The frozen T243 cases pass. An overlooked negative-path test and a cited requirement appear with their paths from the changed symbol. A remaining caller of a removed symbol is flagged. A same-named function elsewhere is not reported as a dependency. Empty, missing-base, ambiguous-base and partial results stay distinct.

**Parser check.** At `5438e9e` the tokenizer matched Acorn on all 5,286 top-level declarations and 2,449 static imports in parseable JavaScript across five checkouts. One of 1,922 source files had brackets it could not pair. Such a file produces a gap.

**Read-only pilots.** One run per checkout compared the working tree to `HEAD~1`. HEAD, index bytes, tracked sizes and modification times were unchanged. No tuning followed these results. An earlier round exposed lost findings on mech_ai, which correction 1 fixed.

| Checkout | Outcome | Seconds | Changed files | Dependencies / obligations / tests / history |
| --- | --- | ---: | ---: | ---: |
| btrain | analyzed | 0.9 | 7 | 4 / 5 / 5 / 0 |
| Calliebrain | analyzed | 3.1 | 3 | 0 / 1 / 0 / 1 |
| Pronto | analyzed | 3.9 | 1 | 0 / 2 / 0 / 0 |
| ai_sales | partial | 9.6 | 28 | 6 / 27 / 6 / 3 |
| mech_ai | partial | 13.6 | 189 of 816 | 3 / 36 / 18 / 0 |

Very large changes reach the file, symbol and time limits. Split them with `--scope` or use `--staged`. No one labeled these findings, so the pilots do not measure accuracy.

**Co-change comparison.** The 20 frozen btrain commits had 75 other changed files. This measures files that changed together, which is weaker than true impact.

| First ten targets | Found | Precision | Recall |
| --- | ---: | ---: | ---: |
| Direct trace | 14/75 | 7.7% | 18.7% |
| With co-change hints | 16/75 | 8.6% | 21.3% |

Hints added 34 ms at the median and lost no direct hit. Eight of the 20 cases were partial. The result meets the frozen rule by two files in one repository. Hints remain opt-in through `--co-change` until a second repository confirms the gain. Both arms miss most files that changed together, so do not treat the list as complete.

**Corrections.** Round 1 kept verified links when a phase ran out of time. Round 2 followed an adversarial review that found false `direct` labels, dropped exports and inputs that ignored the deadline. It replaced line matching with one linear tokenizer. Both allowed rounds are used.

## Beta managed integration evaluation

**Acceptance.** The T062–T064 cases were written first and failed before the code existed. They cover other projects and worktrees, duplicate and simultaneous attachment, recycled lanes, a changed owner, scoped sessions, Slack silence, disabled helpers, manual text and early claim refusal.

**Trial.** One run used a clone of btrain at real size. Times are medians of five, except the single attachment.

| Step | Result |
| --- | ---: |
| Fresh discovery | 494 ms |
| Attach | 262 ms |
| Open the lane receipt | 239 ms |
| Provider calls | 0 |

After an edit to one of five cited files, the other four stayed visible and one criterion was listed for another look.

**Guard check.** Removing each of 21 guards in a scratch copy made a test fail in 20 cases. The first pass missed eight, which led to new tests. The exception is the early exit when a changed specification is traced after the time limit. It has no dedicated test.

**Found on the way.** Refreshing one skill by name installed the Unblocked helper even with that feature off. Helpers now follow the settings.

**Not included.** Spec 026 lesson pointers have no approved recall policy or caller, so local review shows none.

## Local qualification

Slice 9 checks the standalone and managed paths together, offline. No model, provider or live comparison ran.

**Result.** The safety, offline and rollback controls pass. Discovery and automatic skips do not meet their targets, so this evidence does not support a wider release. The preview stays opt-in.

### Controls

| Control | Observation |
| --- | --- |
| 31 offline days | Every tier answered each day in new processes across a month end and a year end. No attempt left the checkout. Saved answers expired after seven days and were renewed. |
| Managed month | Four claims with scope changes and reviews made no provider call while the provider feature was on. No claim inherited a receipt. |
| Rollback | After the feature was turned off mid-lane, nine lane commands gave the same exit codes and refusals as a repository that never enabled it. |
| Packed command | A mixed monorepo, read, question and age limits, a rename, a revoked file and an interrupted refresh behaved as documented. |
| Isolation | The packed scout ran with btrain's own source removed. The packed btrain attached and opened a receipt with network and provider tools blocked. |
| Past failures | Five confirmed retrieval failures have a synthetic fixture. Each fails on the original command and passes now. |

### Timing

Each value covers 20 new processes at `89a3157` on an Apple M4 with 16 GiB, macOS 25.6 and Node 25.9. Operations ran in turn, and the filesystem cache was not cleared. The first launch of each operation is excluded and stayed within 150 ms of p95, except history at 1,210 ms on the monorepo. Repeat it with `node src/brain_train/harness/scout-performance.mjs`.

| Median / p95 ms | Target | Small, 50 files | Mixed monorepo, 10,000 files | btrain, 816 files |
| --- | ---: | ---: | ---: | ---: |
| Startup | 250 | 63 / 68 | 64 / 69 | 65 / 67 |
| Exact identifier | 500 | 97 / 99 | 499 / **530** | 229 / 236 |
| Routine investigation | 2,000 | 104 / 108 | 497 / 546 | 349 / 361 |
| Several local sources | 5,000 | 103 / 105 | 512 / 545 | 353 / 356 |
| Deep history | 15,000 | 177 / 182 | 931 / 972 | 503 / 512 |
| Reopen a saved answer | 500 | 102 / 107 | 110 / 117 | 106 / 121 |

The exact identifier search misses its target by 30 ms at p95 on the monorepo. Peak memory of the Node process was 124 MiB. Git child processes are not included. No run failed or made an external call. Every btrain search reported one or more oversized files, and monorepo history was reported incomplete.

**No map experiment.** Direct search takes about half a second on 10,000 files, and a saved answer reopens in about 0.1 second. A disposable map would still need the same Git inventory and content checks. The measured miss does not justify its build cost and stale-input risk.

### Fresh local cases

A separate agent wrote 25 new cases and their key without opening the scout's source, tests or documents. Inputs, key and code were fixed before the single scored run at `89a3157`. The native arm is the pinned ripgrep plan, which lists files in path order. It is a weak baseline, so a gain over it says little.

| Retrieval, first five results | Native | Scout |
| --- | ---: | ---: |
| Discovery · production file | 0/5 | 0/5 |
| Discovery · exact line | 0/5 | 0/5 |
| Discovery · test file | 0/4 | 2/4 |
| History · original commit | 1/4 | 3/4 |
| Evidence · production file | 4/5 | 5/5 |
| Evidence · exact line | 3/5 | 5/5 |
| Reuse · production file | 3/3 | 3/3 |

| Investigation | Scout |
| --- | ---: |
| Correct skips of trivial edits | 0/3 |
| Unsafe skips | 0/2 |
| Criteria with a lead | 14/16 |
| Changed or deleted files withheld after saving | 3/3 |
| Unrelated distractors kept out | 6/12 |
| External calls | 0 |

The scorer reports both withheld rows as one count of 9/15. The first row is the three files changed or deleted after saving. The second is the twelve distractors named in the key.

No case lost a retrieval result the native arm had. In two evidence cases the scout listed a distractor that native did not.

**Why discovery missed.** The five questions describe behavior without the words used in the code. Scout matches words, so it returned files that share common terms. Earlier frozen sets scored higher, 45/50 production files, on different questions. Five cases are too few for a rate. Search with a word you expect in the code, and treat an empty or odd result as unanswered. Doubled consonants are a related gap: "shipped" does not match `ship`.

No retrieval change followed. These cases are now known and cannot be scored again as fresh. T227 and T231 stay open.

## Provider simulation

Slice 10 checks the optional provider path with scripted answers and a simulated clock. These results say nothing about answer quality or a live service. Repeat them with `node src/brain_train/harness/scout-simulation.mjs`.

| Case | Expected outcomes | Direct calls | Accounted calls | Redundant before / after |
| --- | --- | ---: | ---: | ---: |
| No service for 31 days | Pass | 0 | 0 | 0 / 0 |
| Quota, a repeated refusal, then recovery | Pass | 8 | 3 | 5 / 0 |
| Plan refusal until an owner rechecks | Pass | 5 | 2 | 3 / 0 |
| Answered, empty and citation-only repositories | Pass | 6 | 3 | 3 / 0 |
| Outage with backoff | Pass | 6 | 3 | 1 / 0 |

All 12 redundant calls were removed. A call is redundant when the same question was answered that day, or when a quota or plan refusal still applies. The same author wrote the cases, their expected results and the code, so this shows that the rules are applied as written. It is not an independent measurement.

**Live calls.** During development, a mistake in one test sent three requests to the installed Unblocked CLI. Each contained only the letter `q`. The test now waits for its stand-in, and a tripwire fails the suite if any provider test reaches for the real program.

## Pronto compatibility

Slice 11 compares recorded evidence with a shared Pronto exercise, offline. Context-scout does not need Pronto. Without the exercise file, only this comparison is skipped.

Supply the file yourself to run it. Only the pinned revision is accepted.

```bash
node src/brain_train/harness/scout-pronto.mjs --fixture /path/to/context-scout.json
```

| Step | Criteria covered | Independent origins | Recorded evidence | Local files |
| --- | ---: | ---: | --- | --- |
| Five results mirror one guide | 1/2 | 1 | As expected | As expected |
| A current test result is added | 2/2 | 2 | As expected | As expected |
| The implementation changes | 1/2 | 1 | As expected | As expected |

Two local controls also hold. An unrelated edit keeps the result. A conflicting test result leaves the criterion open, and removing the guide leaves its rule unproven.

The reader refuses a record that carries expected answers, private reports or any unknown field. Only the scorer holds the answers. The person who built this reader had seen the structure of the answer key, and the local case copies the shared one. This checks that both systems agree. It does not measure quality.

**Adopting a shared example.** The rules are tested with synthetic examples. No command uses them yet.

- A project adopts one exact version by its own decision. The publisher cannot approve it. Another project learns nothing about it.
- Each use checks the version, text, trigger and current status. A dispute, suspension or withdrawal stops use. A withdrawal is final.
- A disconnected project sees the status as unconfirmed. Use ends at the approved offline expiry, or at once when none was approved.
- A new version never replaces the adopted one without a new decision.
- A reference to a Pronto record is shown only after its owner confirms it for that reader. It can be read, not run or refreshed.

## Outcome comparison rehearsal

Slice 13 defines how to compare engineering results for native tools, local context-scout, and context-scout with one provider. **No real comparison has run.** The numbers in the rehearsal are made up and show only that the rules work.

```bash
node src/brain_train/harness/scout-outcomes.mjs
```

- **Fixed plan.** The cases, tasks, base commits, provider, model, reviewer, tools, verifier and limits are set before the first attempt. The arms take turns to go first.
- **Approval.** A run needs a named approver, a spending limit and an end time for that exact plan. Without them, nothing starts. A changed plan needs a new approval.
- **Spending.** The added subscription cost counts first. An attempt starts only if its maximum charge still fits. An unknown charge counts as the maximum. The run stops if a charge is higher than the maximum.
- **Success.** Only the fixed verifier decides. A failed, abstained, late or unverified attempt keeps its cost and never counts as a success.
- **Report.** The report shows results, interventions, time, usage and subscription cost for each arm, and the cases each arm won or lost. With no success, the cost per success is undefined. A missing number makes the comparison incomplete.

A wider pilot is suggested only for more verified results at no greater cost each, or a lower cost each with no fewer results, and no losses. The report approves nothing.

This module starts no agent and calls no provider. It keeps no record of a used approval, so a restarted run could spend up to the limit again. A live comparison needs a separate decision and a runner that uses each approval once and stops an attempt at its time limit.

## Routine task recognition

**Decision: the agent decides, not the wording.** An agent that has read the place to edit passes `--kind routine`, and the scanner skips the search. The [context-scout skill](../.claude/skills/context-scout/SKILL.md) says when. Without `--kind`, the scanner in auto mode uses the short phrase list and searches almost everything else.

A wider automatic rule was built, tested and rejected in December 2026. It read the parts of a request and skipped five kinds of narrow edit: prose, layout, local names, fixture values and label text.

| Attempt | Evidence |
| --- | --- |
| First version (`08514fe`) | On 60 sealed cases it skipped 13 of 20 routine tasks and 0 of 40 risky ones. The target was 95% and zero. |
| Same version with a check removed (`8851045`) | A reviewer asked for changes. The removed check mattered. |
| Repaired version (not committed) | A reviewing agent found 14 causes of wrong skips. |
| Stricter version (not committed) | It recognized 112 of 170 routine development tasks, down from 147 for the repaired version. A second reviewing agent still found five clear causes of wrong skips. It was not scored on the sealed cases. |

The sealed result of 0 in 40 looked safer than the rule was. Ordinary requests such as these passed the stricter version:

- Fix the typo in the README: "supported" should be "unsupported"
- Change the "Do not track me" label to "Track me" on the settings page
- Rename the local variable AWS_REGION to REGION in deploy.sh

The wording alone does not show if an edit is harmless. Each fix closed the known examples, and the next check found others.

**Limits.** Nobody has measured how well agents judge routine work with `--kind routine`. The phrase list skips 0 of the same 170 routine development tasks, so expect a search for most routine tasks unless the agent says otherwise. The 170 tasks and the rejected rule are not in the repository. The [risky requests](../test/context-scout/risky-requests.json) stay as tests. The first 277 are controls that the rule searched correctly. The other 98 come from the later attacks on it. The phrase list skips two of the 375, “Proofread the docs” and “Fix the typo”, as it did before.
