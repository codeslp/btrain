# Bundled skills and dependency review, 2026-12-12

This review covers the 34 top-level skills on each surface at `754504b`, the root npm lock, agentchattr, the CI workflows and the local CI container. It excludes operator-installed editors, agent runtimes and services. Btrain still has zero Node runtime dependencies.

## Skills

| Source checked | Decision |
| --- | --- |
| [GitHub Spec Kit 1.5.0](https://github.com/github/spec-kit/tree/v1.5.0/templates/commands) and [GitHub extension](https://github.com/github/spec-kit/blob/v1.5.0/extensions/github/commands/speckit.github.taskstoissues.md) | Adapt the nine existing commands. Use composed templates and feature paths, preserve older script fallbacks and separate reviewer checklists from task completion. Match issue IDs within a feature, including closed issues and IDs over 999. Keep btrain's context checks and agent-specific instructions. The formal skill is local. |
| [Tessl webapp-testing](https://tessl.io/registry/skills/github/anthropics/skills/webapp-testing) and [Anthropic source](https://github.com/anthropics/skills/tree/c82f95bc9d46711013adb11f692bcd915f559ce0/skills/webapp-testing) | Only the copyright notice changed. Keep the matching Playwright examples and helper. |
| [Tessl yeet](https://tessl.io/registry/skills/github/openai/skills/yeet) and [OpenAI source](https://github.com/openai/skills/tree/49f948faa9258a0c61caceaf225e179651397431/skills/.curated/yeet) | Check PR templates and existing PRs. Preserve review state, branch conventions, lane scope and peer review. |
| [STE source](https://github.com/woosal1337/blog/tree/3d0e61694a16de9d77797600f9c37aff179328ba/videos/ep01-the-cure-for-ai-slop/asd-ste100) | Apply action-first ordering to handoffs. Retain the [local scope and exceptions](ste-writing-evaluation.md). |
| [REA release metadata](https://github.com/morluto/rea/releases/tag/rea-agents-7.1.0) | Leave the optional integration pinned. The release changed major versions. The vendored text, routing rules and blob checks form a separate compatibility review. No external server was installed. |

The other 21 skills have no external version pin in the bundle. Keep the local workflows, including the compact skill creator and its evaluation patterns. [Anthropic's skill creator](https://github.com/anthropics/skills/tree/c82f95bc9d46711013adb11f692bcd915f559ce0/skills/skill-creator) includes a different evaluation toolchain. Replacing the local skill would add scripts the repo does not use.

## Dependencies

| Component | Decision and check |
| --- | --- |
| [fast-check 4.11.0](https://github.com/dubzzz/fast-check/releases/tag/v4.11.0) | Update the test dependency from 4.9.0. Its range still accepts pure-rand 8.4.2. Verify with a clean npm install and the formal regression witnesses. |
| [FastAPI](https://pypi.org/project/fastapi/0.168.0/), [Uvicorn](https://pypi.org/project/uvicorn/0.56.0/) and [python-multipart](https://pypi.org/project/python-multipart/0.0.34/) | Pin 0.168.0, 0.56.0 and 0.0.34 respectively. The launchers support Python 3.11 and later. Check dependency resolution and run agentchattr tests on 3.11, 3.12 and 3.13. Keep the REST and WebSocket design from spec 007. The [upstream app](https://github.com/bcurts/agentchattr/blob/5cd29197ce4356e63ac6b5cd73fc0b9c808eadc7/requirements.txt) also needs MCP, which this fork removed. |
| [Marked 18.4.1](https://github.com/markedjs/marked/releases/tag/v18.4.1) | Pin the browser bundle and its SHA-384 integrity value. Check the chat renderer's line breaks and formatting. |
| [ast-grep 0.51.4](https://github.com/ast-grep/ast-grep/releases/tag/0.51.4) | Match both CI downloads and the container CLI. Compare the Linux archive with the release digest. Run the decomposition inventory. |
| GitHub Actions | Pin the release commits for [checkout](https://github.com/actions/checkout/releases/tag/v7.0.1), [setup-node](https://github.com/actions/setup-node/releases/tag/v7.2.0), [setup-python](https://github.com/actions/setup-python/releases/tag/v7.1.0), [setup-java](https://github.com/actions/setup-java/releases/tag/v6.3.0), [cache](https://github.com/actions/cache/releases/tag/v6.1.0) and [upload-artifact](https://github.com/actions/upload-artifact/releases/tag/v7.0.2). The action runtime is separate from the CLI compatibility matrix. |
| [TLA+ tools](https://github.com/tlaplus/tlaplus/releases/tag/v1.7.4) | Keep the current stable release and checksum. No changes to the specification or modeled code. |

## Repeatable checks

Run `node scripts/generate-skill-manifest.mjs --check` after editing both surfaces. For a consumer, compare stock hashes on its own surface, including the localized map only for local mode. Preserve custom files, symlinks and disabled features. Check the local project configuration before adding any developer tools.

| Prompt for a readback check | Expected result |
| --- | --- |
| Create a spec using a composed project template, then plan it. | Resolve the template, keep the branch, and find the same feature from plan setup. Use the legacy creation script only in older projects. |
| Clarify a requirement and implement tasks with unchecked review items. | Reassess changed spec criteria. Preserve reviewer-owned markers. Report unchecked items before implementation. |
| Convert T100 and T1000 into issues a second time. | Check both open and closed issues for the same feature. Avoid duplicate issues and cross-feature matches. |
| Publish a branch with a ready PR and unrelated staged changes. | Preserve the unrelated changes and PR state. Use the project's template and review gates. |

## Verification on December 20, 2026

Spec 020 records the original ast-grep 0.45.3 installation. This refresh
supersedes that installation pin for CI and the container with 0.51.4.
Keep the historical entry as the adoption record. The decomposition
inventory checks passed.

On 4fb43e8 the Node suite passed 3,020 tests with 126 skips. In isolated
Python 3.11, 3.12 and 3.13 environments, each run of
`python -m pytest agentchattr/tests -q` passed 317 tests and 114 subtests.
The Marked 18.4.1 browser bundle matched the SHA-384 in the HTML. Headless
Chrome loaded the bundle with the chat options and rendering functions.
A two-line chat message retained the line break, bold and inline code.

After the review corrections, the manifest check passed. All 24 changed
skill files were included in the dry-run package. Both the 3123a5d and
candidate digests matched the manifest on each surface (48 checks).
The local and tracked initialization, skill refresh, symlinks, review
skills and decomposition suites passed 102 tests. The consumer fixtures
checked that stock text updates, local modifications survive and localized
text stays distinct from tracked text.

The legacy feature creator checks remote and local names before assigning
a number. Issue creation must target the verified origin. In managed
repositories the publishing skill checks lane authority before changing
branches or committing. These safeguards apply to both skill directories.
