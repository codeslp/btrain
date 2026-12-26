# Specification Quality Checklist: Find and Clear Agent Blockers

**Purpose**: Check that the spec is complete before planning
**Created**: 2026-12-23
**Feature**: [030 — Find and Clear Agent Blockers](../030-agent-blockers.md)

## Content

- [x] The problem is backed by measurements from a real run
- [x] Code locations appear only as evidence for the causes, not as requirements
- [x] All mandatory sections are complete

## Requirements

- [x] No [NEEDS CLARIFICATION] markers remain
- [x] Each requirement can be tested
- [x] Success criteria can be measured
- [x] Each user story can be tested alone
- [x] Edge cases, scope and assumptions are stated
- [x] Conflicts with specs 006 and 029 are resolved in the text

## Open before planning

- [x] The owner approved the spec, including the standing rule in FR-003
- [x] The owner approved FR-035 to FR-047 as written on 2026-12-24, including FR-040
- [ ] The role test has a method for Codex
- [x] Exact check commands were tried in a real factory review

## Release 1 results (2026-12-23)

- [x] SC-001: the replay of the first eight reviews records all 45 refusals, and
      Pronto's refused tests are one blocker
- [x] SC-002: the role test fails for the Pronto reviewer without FR-003 and passes with it
- [x] SC-003: a real Claude review of the third Pronto slice ran ruff and pytest (370
      passed) and gave its verdict. Two reviews ran in a scratch copy, the second one
      with the narrowed reviewer rules
- [x] SC-004: no tried forbidden action was permitted for any role of the holiday charter
- [x] SC-005: the tests of all eight roles took 72 seconds
- [ ] SC-006: the owner has not timed this yet

Known limits: Codex and Cursor roles cannot be tested. Outside factory mode, a
reviewer still has the wider forms of `npm test` and `node --test`, and can write a
file with `git diff --output`. The rules prevent mistakes, not a reviewer that hides
a command on purpose. A repeat review by another lab gets no note about checks that it
was not able to run.
