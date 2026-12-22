---
name: speckit-plan
description: Generate technical implementation plans from feature specifications.
  Use after creating a spec to define architecture, tech stack, and implementation
  phases. Use context-scout at deep tier for prior decisions, connected systems, and
  rejected approaches. Creates plan.md with detailed technical design.
compatibility: Requires spec-kit project structure with .specify/ directory
metadata:
  author: github-spec-kit
  source: templates/commands/plan.md
---

# Speckit Plan Skill

## User Input

```text
$ARGUMENTS
```

Consider the user input before proceeding, when it is not empty.

## Outline

1. **Setup**: Run `bash .specify/scripts/bash/setup-plan.sh --json` from repo root and parse JSON for FEATURE_SPEC, IMPL_PLAN, FEATURE_DIR and BRANCH. If FEATURE_DIR is absent, use the parent of FEATURE_SPEC. For single quotes in args like "I'm Groot", use escape syntax: e.g 'I'\''m Groot' (or double-quote if possible: "I'm Groot").

2. **Load context**: Read FEATURE_SPEC and `.specify/memory/constitution.md`. Read IMPL_PLAN and preserve any existing plan decisions.

3. **Execute plan workflow**: Follow the structure in IMPL_PLAN template to:
   - Fill Technical Context (mark unknowns as "NEEDS CLARIFICATION")
   - Fill Constitution Check section from constitution
   - Evaluate gates (ERROR if violations unjustified)
   - Phase 0: Generate research.md (resolve all NEEDS CLARIFICATION)
   - Phase 1: Generate data-model.md, contracts/, quickstart.md
   - Phase 1: Update agent context by running the agent script
   - Re-evaluate Constitution Check post-design

4. **Stop and report**: Command ends after Phase 2 planning. Report branch, IMPL_PLAN path, and generated artifacts.

## Phases

### Phase 0: Outline & Research

1. **Extract unknowns from Technical Context** above:
   - For each NEEDS CLARIFICATION → research task
   - For each dependency → best practices task
   - For each integration → patterns task

2. **Invoke `context-scout` at `deep` tier, then dispatch agents only for residuals**:

   **Local receipt first** · When the repo's `context_scout` feature is on and you hold a lane, run
   `btrain review context --lane <id> --local` and reuse what still applies. When the `unblocked`
   feature is off (`btrain features list`), do not call, install or enable its helper. Continue with
   local sources and record what they cannot answer as a context gap.

   Use the `context-scout` skill to record the deep context assessment.
   For its research step, use this command only when Unblocked is enabled and the helper exists.
   Otherwise record the context gap and research the remaining unknowns locally.

   ```bash
   .claude/scripts/unblocked-context.sh research \
     "<feature name> <one-sentence description> <key unknowns and tech choices>" \
     --effort high --limit 5
   ```

   Mine concrete identifiers from the strongest results, then expand only the decisive
   sources with a focused `search-code` or `get-urls` call. The returned `summary` plus
   cited `sources` often resolve multiple NEEDS CLARIFICATION items in one pass, with
   citations you can copy into `research.md`. Cross-reference against existing ADRs,
   prior specs, and rejected alternatives before committing to a Decision.

   If the helper returns `_skipped`, record the reason and continue with local sources.

   For unknowns and tech choices NOT resolved by the Unblocked pass:

   ```text
   For each remaining unknown in Technical Context:
     Task: "Research {unknown} for {feature context}"
   For each remaining technology choice:
     Task: "Find best practices for {tech} in {domain}"
   ```

3. **Consolidate findings** in `research.md` using format:
   - Decision: [what was chosen]
   - Rationale: [why chosen]
   - Alternatives considered: [what else evaluated]
   - Context receipt: [questions, cited sources, constraints, gaps, durable writeback]

**Output**: research.md with all NEEDS CLARIFICATION resolved

### Phase 1: Design & Contracts

**Prerequisites:** `research.md` complete

1. **Extract entities from feature spec** → `data-model.md`:
   - Entity name, fields, relationships
   - Validation rules from requirements
   - State transitions if applicable

2. **Define interface contracts** (if project has external interfaces) → `/contracts/`:
   - Identify what interfaces the project exposes to users or other systems
   - Document the contract format appropriate for the project type
   - Examples: public APIs for libraries, command schemas for CLI tools, endpoints for web services, grammars for parsers, UI contracts for applications
   - Skip if project is purely internal (build scripts, one-off tools, etc.)

3. **Agent context update**:
   - Use the configured agent-context extension when enabled. Avoid running its hook twice.
   - For legacy projects with the standalone script, run `bash .specify/scripts/bash/update-agent-context.sh claude`.
   - Skip this step if neither integration is installed.
   - Update the appropriate agent-specific context file
   - Add only new technology from current plan
   - Preserve manual additions between markers

**Output**: data-model.md, /contracts/*, quickstart.md, agent-specific file

## Key rules

- Use absolute paths
- ERROR on gate failures or unresolved clarifications
