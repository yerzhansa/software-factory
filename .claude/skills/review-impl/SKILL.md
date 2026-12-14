---
name: review-impl
description: Read-only post-implementation audit comparing code against spec.md, plan.md, tasks.md, and constitution.md. Computes a 0-100 Spec Adherence Score, checks code-to-spec decision markers, and surfaces drift.
---

<!-- factory-paths -->
> **Paths.** This skill runs from any folder. The factory is `~/.software-factory` (linked by `./install.sh`).
> - Paths here that start with `.specify/`, `fleet/`, `.github/` or `.claude/skills/` are in the factory, not in the current project. Use their absolute path.
> - Run factory scripts with the feature folder set, for example `SPECIFY_INIT_DIR=~/.software-factory SPECIFY_FEATURE_DIRECTORY=<absolute feature folder> ~/.software-factory/.specify/scripts/bash/check-prerequisites.sh --json --paths-only`. A folder that the user names wins over `.specify/feature.json`.
> - Paths that start with `specs/` or `docs/` are in the target project. In public repos with gitignored `docs/` (`docsGitignored: true`), specs stay in `specs/<NNN-slug>/` and ADRs stay local in `docs/adr/` — keep local paths, keys, and personal details out of specs.

# `/review-impl` — Stage 4 Implementation-vs-Spec Drift Review (Read-Only)

Adapted from `emi-dm/spec-kit-retrospective` (MIT) and `ismaelJimenez/spec-kit-verify` (MIT). See `.claude/skills/review-kit-format.md` for full MIT notice and standard report schema.

## Operating Constraints
- **STRICTLY READ-ONLY.** Do NOT modify any code or spec files. Save report to `specs/<feature>/reviews/` ONLY if asked.
- **Anti-Confirmation-Bias Rule:** You are given ONLY the goal (`spec.md`, `plan.md`, `tasks.md`, and the codebase/diff) — NEVER rely on the implementer's self-report or summary. Treat every claim as unverified until you see it in code and actual test output.
- **Constitution Authority:** Any violation of `.specify/memory/constitution.md` is automatically **P0 (High confidence)**.

## Steps

1. **Locate & Load Artifacts:**
   - Resolve target feature directory (`$ARGUMENTS`, or `.specify/scripts/bash/check-prerequisites.sh --json --paths-only`).
   - Read `<FEATURE_DIR>/spec.md` (all `FR-XXX`, `NFR-XXX`, `SC-XXX`, `D-XXX`, acceptance scenarios, edge cases), `<FEATURE_DIR>/plan.md`, `<FEATURE_DIR>/tasks.md`, and `.specify/memory/constitution.md`.
   - Inventory all implemented/changed files from `tasks.md` + `git diff main --stat` (plus untracked files).

2. **Requirement-by-Requirement Verification:**
   Classify EVERY requirement (`FR-XXX`, `NFR-XXX`, `SC-XXX`, `D-XXX`) into exactly one status backed by exact `file:line` evidence:
   - `IMPLEMENTED` — fully matches spec behavior + has test evidence
   - `MODIFIED` — implemented with an explicit, justified behavioral variation (must be flagged as a spec-update candidate)
   - `PARTIAL` — partially implemented or missing edge-case/test coverage
   - `NOT_IMPLEMENTED` — missing from code (`P0/P1`)
   - `UNSPECIFIED` — extra functionality built that is NOT in `spec.md` (scope creep)

3. **Compute Exact Spec Adherence Score (Required):**
   ```text
   Spec Adherence % = ((IMPLEMENTED + MODIFIED + (PARTIAL * 0.5)) / Total_Spec_Requirements) * 100
   ```
   *(Exclude `UNSPECIFIED` extras from denominator, but list them separately as drift/scope-creep findings.)*

4. **Check Traceability & Architecture Alignment:**
   - **Code-to-spec markers:** Verify non-trivial classes/functions implementing numbered decisions (`D-XXX` / `PR-X.Y`) carry compact traceability keys (flag AI-slop diff narration comments).
   - **Spec sync:** If behavior diverged from `spec.md`, verify `spec.md` (or a `Deviations from spec` section) was updated in the same change.
   - **Architecture & tests:** Check adherence to `plan.md` boundaries and confirm every `D-XXX` / acceptance scenario has a real behavioral/E2E test (not a tautological mock test).

5. **Verdict Thresholds:**
   - `BLOCK`: Any high-confidence `P0`/`P1` finding, constitution violation, or `Spec Adherence < 80%`.
   - `CONCERNS`: `Spec Adherence 80–94%` or `P2` drift/traceability gaps.
   - `PASS`: `Spec Adherence >= 95%` and zero high-confidence `P0`/`P1` findings.

6. **Output Standardized Report:**
   Follow `.claude/skills/review-kit-format.md`, prominently including the **Spec Adherence Score (0–100%)**, per-requirement matrix, and proposed `spec.md` updates (never applied automatically).
