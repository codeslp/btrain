# Context-scout · Alpha 1.1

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

The default deadline is 15 seconds. Lower it with `--timeout-ms` (1–15000). Ctrl-C requests cancellation. Checks occur between reads and periodically during matching. Synchronous Git and file operations can delay cancellation. Files over 2 MiB and lines over 8,192 characters are skipped. The aggregate read limit is 32 MiB. A gap can mean the answer lies outside the scanned portion. `counts.scanned` counts nonempty text files examined, `skipped` counts eligible files without usable text and `excluded` counts out-of-scope or filtered regular files. Line skips are recorded separately as a gap.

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
