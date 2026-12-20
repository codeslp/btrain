---
name: speckit-tasks
description: Break down implementation plans into actionable task lists. Use after
  planning to create a structured task breakdown. Generates tasks.md with ordered,
  dependency-aware tasks.
compatibility: Requires spec-kit project structure with .specify/ directory
metadata:
  author: github-spec-kit
  source: templates/commands/tasks.md
---

# Speckit Tasks Skill

## User Input

```text
$ARGUMENTS
```

Consider the user input before proceeding, when it is not empty.

## Outline

1. **Setup**: Run `bash .specify/scripts/bash/setup-tasks.sh --json` from the repo root.
   If that script is absent, use `bash .specify/scripts/bash/check-prerequisites.sh --json`.
   Parse FEATURE_DIR and AVAILABLE_DOCS. Stop if the installed script fails.
   Retain `TASKS_TEMPLATE_CONTENT` and `TASKS_TEMPLATE` from the JSON for step 4.
   Stop on empty resolved content. When content is present, the optional
   `TASKS_TEMPLATE` path may be empty. Use legacy fallback only for older scripts
   that omit `TASKS_TEMPLATE_CONTENT`.

2. **Load design documents**: Read from FEATURE_DIR:
   - **Required**: plan.md (tech stack, libraries, structure), spec.md (user stories with priorities)
   - **Optional**: data-model.md (entities), contracts/ (interface contracts), research.md (decisions), quickstart.md (test scenarios)
   - Note: Not all projects have all documents. Generate tasks based on what's available.

3. **Execute task generation workflow**:
   - Load plan.md and extract tech stack, libraries, project structure
   - Load spec.md and extract user stories with their priorities (P1, P2, P3, etc.)
   - If data-model.md exists: Extract entities and map to user stories
   - If contracts/ exists: Map interface contracts to user stories
   - If research.md exists: Extract decisions for setup tasks
   - Generate tasks organized by user story (see Task Generation Rules below)
   - Generate dependency graph showing user story completion order
   - Create parallel execution examples per user story
   - Validate task completeness (each user story has all needed tasks, independently testable)

4. **Generate tasks.md**: Use the returned `TASKS_TEMPLATE_CONTENT`. For older scripts,
   read `TASKS_TEMPLATE` or fall back to `.specify/templates/tasks-template.md`.
   Preserve existing task IDs and completed work on regeneration. Include these items.
   - Correct feature name from plan.md
   - Phase 1: Setup tasks (project initialization)
   - Phase 2: Foundational tasks (blocking prerequisites for all user stories)
   - Phase 3+: One phase per user story (in priority order from spec.md)
   - Each phase includes: story goal, independent test criteria, tests (if requested), implementation tasks
   - Final Phase: Polish & cross-cutting concerns
   - All tasks must follow the strict checklist format (see Task Generation Rules below)
   - Clear file paths for each task
   - Dependencies section showing story completion order
   - Parallel execution examples per story
   - Implementation strategy section (MVP first, incremental delivery)

5. **Report**: Output path to generated tasks.md and summary:
   - Total task count
   - Task count per user story
   - Parallel opportunities identified
   - Independent test criteria for each story
   - Suggested MVP scope (typically just User Story 1)
   - Format validation: Confirm ALL tasks follow the checklist format (checkbox, ID, labels, file paths)

Context for task generation: $ARGUMENTS

The tasks.md should be immediately executable - each task must be specific enough that an LLM can complete it without additional context.

## Task Generation Rules

Organize tasks by user story so each story can be implemented and tested independently.

**Bite-sized tasks**: Every task takes an agent about 2-5 minutes to execute and names the files it touches. If a task is too broad (e.g., "Implement the entire service layer"), decompose it into granular steps (e.g., "Define service interface," "Implement data mapping," "Implement validation logic"). Granular tasks reduce context sprawl, simplify reviews, and minimize file lock duration.

**Tests are OPTIONAL**: Only generate test tasks if explicitly requested in the feature specification or if user requests TDD approach.

### Checklist Format (REQUIRED)

Every task follows this format:

```text
- [ ] [TaskID] [P?] [Story?] Description with file path
```

**Format Components**:

1. **Checkbox**: start with `- [ ]` (markdown checkbox)
2. **Task ID**: Sequential number (T001, T002, T003...) in execution order
3. **[P] marker**: Include ONLY if task is parallelizable (different files, no dependencies on incomplete tasks)
4. **[Story] label**: REQUIRED for user story phase tasks only
   - Format: [US1], [US2], [US3], etc. (maps to user stories from spec.md)
   - Setup phase: NO story label
   - Foundational phase: NO story label  
   - User Story phases: MUST have story label
   - Polish phase: NO story label
5. **Description**: Clear action with exact file path. **Ensure the action is granular enough to meet the Bite-Sized Task Rule.**

**Examples**:

- ✅ CORRECT: `- [ ] T001 Create project structure per implementation plan`
- ✅ CORRECT: `- [ ] T005 [P] Define authentication middleware interface in src/middleware/auth.py`
- ✅ CORRECT: `- [ ] T012 [P] [US1] Create User entity schema in src/models/user.py`
- ✅ CORRECT: `- [ ] T014 [US1] Implement User creation validation in src/services/user_service.py`
- ❌ TOO BROAD: `- [ ] T014 [US1] Implement entire UserService in src/services/user_service.py` (violates Bite-Sized rule)
- ❌ WRONG: `- [ ] Create User model` (missing ID and Story label)
- ❌ WRONG: `T001 [US1] Create model` (missing checkbox)
- ❌ WRONG: `- [ ] [US1] Create User model` (missing Task ID)
- ❌ WRONG: `- [ ] T001 [US1] Create model` (missing file path)

### Task Organization

1. **From User Stories (spec.md)** - PRIMARY ORGANIZATION:
   - Each user story (P1, P2, P3...) gets its own phase.
   - Decompose each story into granular, independent increments. Each phase should be independently testable.
   - Map all related components to their story:
     - Models needed for that story
     - Services needed for that story
     - Interfaces/UI needed for that story
     - If tests requested: Tests specific to that story
   - Mark story dependencies (most stories should be independent)

2. **From Contracts**:
   - Map each interface contract → to the user story it serves
   - If tests requested: Each interface contract → contract test task [P] before implementation in that story's phase

3. **From Data Model**:
   - Map each entity to the user story(ies) that need it
   - If entity serves multiple stories: Put in earliest story or Setup phase
   - Relationships → service layer tasks in appropriate story phase

4. **From Setup/Infrastructure**:
   - Shared infrastructure → Setup phase (Phase 1)
   - Foundational/blocking tasks → Foundational phase (Phase 2)
   - Story-specific setup → within that story's phase

### Phase Structure

- **Phase 1**: Setup (project initialization)
- **Phase 2**: Foundational (blocking prerequisites - MUST complete before user stories)
- **Phase 3+**: User Stories in priority order (P1, P2, P3...)
  - Within each story: Tests (if requested) → Models → Services → Endpoints → Integration. **Break these down further if they exceed the 2-5 minute threshold.**
  - Each phase should be a complete, independently testable increment
- **Final Phase**: Polish & Cross-Cutting Concerns
