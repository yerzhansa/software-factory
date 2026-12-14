---
name: review-plan
description: Read-only architecture and risk review of plan.md after /speckit-plan. Verifies every spec requirement has a concrete design answer, checks engineering risks, constitution alignment, and spec/plan git merge hygiene.
---

<!-- factory-paths -->
> **Paths.** This skill runs from any folder. The factory is `~/.software-factory` (linked by `./install.sh`).
> - Paths here that start with `.specify/`, `fleet/`, `.github/` or `.claude/skills/` are in the factory, not in the current project. Use their absolute path.
> - Run factory scripts with the feature folder set, for example `SPECIFY_INIT_DIR=~/.software-factory SPECIFY_FEATURE_DIRECTORY=<absolute feature folder> ~/.software-factory/.specify/scripts/bash/check-prerequisites.sh --json --paths-only`. A folder that the user names wins over `.specify/feature.json`.
> - Paths that start with `specs/` or `docs/` are in the target project. In public repos with gitignored `docs/` (`docsGitignored: true`), specs stay in `specs/<NNN-slug>/` and ADRs stay local in `docs/adr/` — keep local paths, keys, and personal details out of specs.

# `/review-plan` — Stage 2 Technical Plan Review (Read-Only)

Adapted from `arunt14/spec-kit-critique` (MIT) and `luno/spec-kit-plan-review-gate` (MIT). See `.claude/skills/review-kit-format.md` for full MIT notice and standard report schema.

## Operating Constraints
- **STRICTLY READ-ONLY.** Do NOT edit `plan.md`, `spec.md`, or any repo file. Save report to `specs/<feature>/reviews/` ONLY if asked.
- **Run in a fresh context** separate from the agent that drafted `plan.md`.
- **Constitution Authority:** Any conflict with `.specify/memory/constitution.md` is automatically **P0 (High confidence)**.

## Steps

1. **Locate & Load Context:**
   - Resolve target feature directory (`$ARGUMENTS`, or `.specify/scripts/bash/check-prerequisites.sh --json --paths-only`).
   - Read `<FEATURE_DIR>/spec.md`, `<FEATURE_DIR>/plan.md`, `<FEATURE_DIR>/data-model.md` (if present), `<FEATURE_DIR>/contracts/` (if present), and `.specify/memory/constitution.md`.

2. **Check 1 — 1:1 Requirement-to-Design Coverage:**
   - Map every functional requirement (`FR-XXX`), non-functional requirement (`NFR-XXX`), and numbered decision (`D-XXX`) in `spec.md` to a concrete component, file, or mechanism in `plan.md`.
   - Flag orphan requirements (no design answer = **P1 High**) and unrequested architecture components not traced to any requirement (over-engineering / scope creep = **P2**).

3. **Check 2 — Engineering Failure Modes & Operational Risks:**
   - **Architecture boundaries:** clear separation of concerns, testability per layer, no circular dependencies or shared mutable state across parallel lanes.
   - **Failure modes:** network/API outages, retries, timeouts, idempotency, partial writes, reversible DB migrations, rollback path.
   - **Performance & scale:** unbounded queries/loops, N+1 patterns, large in-memory buffers, disk/RAM spikes.
   - **Security:** trust boundaries, least privilege, secret handling, injection vectors.

4. **Check 3 — Project Ground Rules & Infra Diagram Audit:**
   - Verify alignment with `.specify/memory/constitution.md`, `AGENTS.md`/`CLAUDE.md` (if present), and existing repo conventions.
   - If the feature touches external services, databases, queues, or streaming infra, verify the plan includes (or request) a concise Mermaid infra diagram showing every called service and data store.

5. **Check 4 — Spec/Plan Merge Gate Status (Informational unless `--enforce-merge`):**
   - Inspect `git status --porcelain` and default branch presence for `spec.md`/`plan.md` so the user knows whether the spec PR has landed on `main` before task breakdown begins.

6. **Output Standardized Report:**
   Follow `.claude/skills/review-kit-format.md` (`PASS` / `CONCERNS` / `BLOCK`, `Severity (P0–P3) × Confidence` table, requirement-to-design coverage count `k/n`). Block ONLY on high-confidence `P0`/`P1` findings.
