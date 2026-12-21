# Context-scout · Alpha 1.2

Search tracked working files from a local Git checkout with Node and Git. No btrain initialization, account, optional index or service is needed. The command reads current files, including uncommitted edits. It reports leads without executing the project. Only `scout` is implemented.

## Try it

From the btrain checkout, run the executable directly or pack the current branch and install it in an isolated prefix. These examples assume a POSIX shell.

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

Use `--repo` with any permitted checkout or nested directory. Each `--scope` is relative to the worktree root. Multiple scopes form a union. Omit them for the full eligible tree. The default limit is five files, configurable from 1 to 20. Each file contributes its best matching line.

| Search mode | Behavior |
| --- | --- |
| `auto` (default) | A single identifier requires a case-sensitive whole token. A double-quoted phrase requires the literal sequence. Other questions use discovery. After a multi-part identifier misses, related terms can appear separately under alternatives. |
| `exact` | Require a whole identifier or literal substring, including punctuation. No stemming or alternatives. Pass the phrase as a single shell argument without extra quotation characters. |
| `discover` | Split identifiers and rank lexical overlap with the line, path and declaration. Double-quoted fragments remain required. A reference may be more relevant than the top definition. |

Use `--explain` for the lexical basis, terms and verification limits. A definition is a syntactic hint. A reference can occur in a comment. Documentation can describe an obsolete rule. A candidate test has not been run. Read the cited file and line before using a result.

## Reading JSON and incomplete scans

With `--json`, check `searchMode`, `partial`, `gaps` and `sources` before acting. Only primary hits count toward `counts.matches`. Alternatives never establish an exact hit. The score orders candidates within one search. It is not a probability. `verified` and `persisted` are false. A successful inspection can have no hits. Exit codes are 0 for completed inspection including partial results, 1 for unavailable operations, 2 for rejected arguments or scope and 130 for an interrupted scan.

The default deadline is 15 seconds. Lower it with `--timeout-ms` (1–15000). Ctrl-C requests cancellation. Checks occur between reads and periodically during matching. Synchronous Git and file operations can delay cancellation. Files over 2 MiB and lines over 8,192 characters are skipped. The aggregate read limit is 32 MiB. The scanner checks up to 8 KiB for a NUL before reading the rest. It rejects later NULs too. Only bytes read count against the budget. A file must fit in the remaining budget before the probe. A gap can mean the answer lies outside the scanned portion. `counts.scanned` counts nonempty text files examined, `skipped` counts eligible files without usable text and `excluded` counts out-of-scope or filtered regular files. Line skips are recorded separately as a gap.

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
