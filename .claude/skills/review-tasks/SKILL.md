---
name: review-tasks
description: Read-only audit of tasks.md after /speckit-tasks (or post-implementation). Verifies every requirement has both an implementation task and a test task (missing P0/P1 test = MEDIUM/P2), and detects phantom [X] completions backed by missing, dead, or stubbed code.
---

<!-- factory-paths -->
> **Paths.** This skill runs from any folder. The factory is `~/.software-factory` (linked by `./install.sh`).
> - Paths here that start with `.specify/`, `fleet/`, `.github/` or `.claude/skills/` are in the factory, not in the current project. Use their absolute path.
> - Run factory scripts with the feature folder set, for example `SPECIFY_INIT_DIR=~/.software-factory SPECIFY_FEATURE_DIRECTORY=<absolute feature folder> ~/.software-factory/.specify/scripts/bash/check-prerequisites.sh --json --paths-only`. A folder that the user names wins over `.specify/feature.json`.
> - Paths that start with `specs/` or `docs/` are in the target project. In public repos with gitignored `docs/` (`docsGitignored: true`), specs stay in `specs/<NNN-slug>/` and ADRs stay local in `docs/adr/` — keep local paths, keys, and personal details out of specs.

# `/review-tasks` — Stage 3 Task & Phantom-Completion Review (Read-Only)

Adapted from `datastone-inc/spec-kit-verify-tasks` (MIT) and `ismaelJimenez/spec-kit-verify` (MIT). See `.claude/skills/review-kit-format.md` for full MIT notice and standard report schema.

## Operating Constraints
- **STRICTLY READ-ONLY.** Do NOT edit `tasks.md` or any source file. Save report to `specs/<feature>/reviews/` ONLY if asked.
- **Fresh Session Advisory:** Run in a **separate agent instance** from the agent that generated or executed `tasks.md`.
- **Asymmetric Error Model (for phantom detection):** A false flag is cheap; marking a missing/stubbed `[X]` task as verified is a catastrophic failure. When in doubt, flag it.

## Steps

1. **Locate & Load Context:**
   - Resolve target feature directory (`$ARGUMENTS`, or `.specify/scripts/bash/check-prerequisites.sh --json --paths-only`).
   - Read `<FEATURE_DIR>/spec.md`, `<FEATURE_DIR>/plan.md`, and `<FEATURE_DIR>/tasks.md`.

2. **Pass A — Requirement & Test Task Coverage (Pre- and Post-Implementation):**
   - Verify **every requirement (`FR-XXX`, `D-XXX`, user story)** in `spec.md` maps to:
     1. At least one concrete implementation task with explicit file paths/scope, AND
     2. At least one concrete test task (unit/behavioral + E2E where applicable).
   - **Rule:** A missing test task for any **P0/P1 requirement** is flagged at minimum **`P2 (MEDIUM)`** (or **`P1`** if it covers a security/money/data-loss path).
   - Flag tasks that touch overlapping files without explicit dependency ordering (parallel write-collision risk).

3. **Pass B — 5-Layer Phantom-Completion Audit (for every task marked `[X]` / `[x]`):**
   If `tasks.md` contains any completed `[X]` tasks, audit each one through all 5 layers:
   - **Layer 1 (File existence):** Do all referenced file paths exist on disk?
   - **Layer 2 (Git diff cross-reference):** Do referenced files actually appear in branch/working-tree changes?
   - **Layer 3 (Symbol presence):** Are referenced functions/classes/exports/endpoints/DDL symbols actually defined?
   - **Layer 4 (Dead-code / wiring check):** Use `grep -rn` (NOT `git grep`, which misses untracked files) across the repo to confirm new callable code is actually imported/invoked outside its definition site (skip pure config/docs/tests/SQL table DDL).
   - **Layer 5 (Semantic stub check):** Read the referenced files and flag empty bodies, `TODO`/`NotImplementedError`, hardcoded dummy returns, or fake passing tests. Any stub downgrades a mechanically passing task to **PHANTOM / PARTIAL (`P1 High`)**.

4. **Output Standardized Report:**
   Follow `.claude/skills/review-kit-format.md` (`PASS` / `CONCERNS` / `BLOCK`, `Severity (P0–P3) × Confidence` table, requirement-to-task + test-task coverage count, and phantom-task list if any `[X]` tasks were audited).
