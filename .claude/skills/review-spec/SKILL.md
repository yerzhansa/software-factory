---
name: review-spec
description: Read-only adversarial & product-value review of a feature spec.md after /speckit-specify. Checks user value, vague/untestable requirements, realistic edge cases, security triggers, scope creep, and cross-spec consistency.
---

<!-- factory-paths -->
> **Paths.** This skill runs from any folder. The factory is `~/.software-factory` (linked by `./install.sh`).
> - Paths here that start with `.specify/`, `fleet/`, `.github/` or `.claude/skills/` are in the factory, not in the current project. Use their absolute path.
> - Run factory scripts with the feature folder set, for example `SPECIFY_INIT_DIR=~/.software-factory SPECIFY_FEATURE_DIRECTORY=<absolute feature folder> ~/.software-factory/.specify/scripts/bash/check-prerequisites.sh --json --paths-only`. A folder that the user names wins over `.specify/feature.json`.
> - Paths that start with `specs/` or `docs/` are in the target project. In public repos with gitignored `docs/` (`docsGitignored: true`), specs stay in `specs/<NNN-slug>/` and ADRs stay local in `docs/adr/` — keep local paths, keys, and personal details out of specs.

# `/review-spec` — Stage 1 Spec Review (Read-Only)

Adapted from `arunt14/spec-kit-critique` (MIT) and `ashbrener/spec-kit-red-team` (MIT). See `.claude/skills/review-kit-format.md` for full MIT notice and standard report schema.

## Operating Constraints
- **STRICTLY READ-ONLY.** Do NOT edit `spec.md` or any repo file. Save report to `specs/<feature>/reviews/` ONLY if asked.
- **Run in a fresh context** separate from the agent that drafted `spec.md`.
- **Constitution Authority:** Any conflict with `.specify/memory/constitution.md` is automatically **P0 (High confidence)**.
- Skip basic completeness checks already handled by `/speckit-clarify` and `/speckit-analyze`.

## Steps

1. **Locate & Load Context:**
   - Resolve target feature directory (`$ARGUMENTS`, or run `.specify/scripts/bash/check-prerequisites.sh --json --paths-only`, or inspect latest `specs/*/`).
   - Read `<FEATURE_DIR>/spec.md`, `.specify/memory/constitution.md` (if present), any linked `docs/adr/ADR-*.md`, and **all other `specs/*/spec.md` decision ledgers** in the repo.

2. **Check 1 — User Value & Scope Creep (Product Lens):**
   - Does every user story solve a concrete user problem with outcome-based acceptance criteria (`Given/When/Then`)?
   - Flag solution-in-search-of-a-problem additions, gold-plating, and scope creep beyond the stated goal.
   - Check that undecided items are marked `(Assumed)` or `*(standing autonomy)*` — never silently fabricated.

3. **Check 2 — Untestable & Vague Requirements:**
   - Flag every requirement (`FR-XXX`, `NFR-XXX`, `SC-XXX`, or `D-XXX`) lacking concrete, verifiable pass/fail criteria (e.g. "fast", "clean", "intuitive" without numeric or behavioral bounds).
   - Ensure every critical (`P0/P1`) behavior has an independent test path.

4. **Check 3 — Adversarial Edge Cases & 6 High-Risk Triggers (Red-Team Lens):**
   Scan the spec against the 6 red-team trigger categories (ignore contrived ~1% edge cases unless one of these triggers fires):
   - `money_path` (billing, pricing, quotas, taxes, currency rounding)
   - `regulatory_path` (PII, GDPR, consent, audit disclosures)
   - `ai_llm` (prompt injection, hallucinations, schema drift, cost blowup)
   - `immutability_audit` (deletes, overwrite of append-only logs/ledgers)
   - `multi_party` (roles, approvals, cross-user data leakage, race conditions)
   - `contracts` (API/schema boundaries, backward compatibility, external service outages)

5. **Check 4 — Security & Trust Boundaries:**
   - Check authentication, authorization, secret handling, untrusted input boundaries, and failure-mode degradation.

6. **Check 5 — Cross-Spec Consistency:**
   - Compare every new decision (`D-XXX`) and behavior against existing `specs/*/spec.md` files in the repo; flag contradictions, duplicate responsibilities, or silent overrides that lack a `superseded by` reference.

7. **Output Standardized Report:**
   Follow `.claude/skills/review-kit-format.md` (`PASS` / `CONCERNS` / `BLOCK`, `Severity (P0–P3) × Confidence` table, requirement coverage count). Block ONLY on high-confidence `P0`/`P1` findings.
