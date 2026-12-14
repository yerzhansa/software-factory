# review-kit — Shared Report Format & MIT Attribution

## Shared Contract (Applies to ALL 5 `review-*` Skills)

1. **Strictly Read-Only.** Never edit, create, or delete project source files, `spec.md`, `plan.md`, or `tasks.md`.
2. **Fresh Unbiased Context.** Run in a **separate agent instance** from the author/implementer. The reviewer receives ONLY the goal + artifacts/diff — never the implementer's summary or conclusion.
3. **Skip Redundancy.** Do not duplicate what `spec-kit`'s built-in `/speckit-analyze`, `/speckit-checklist`, and `/speckit-clarify` already check.
4. **Severity Scale (`P0`–`P3`, aligned with critical-only fixing):**
   - **P0 (Blocker):** Security vulnerability, data corruption/loss, crash, constitution violation, secret leak, missing core behavior.
   - **P1 (Critical):** Broken acceptance scenario, major spec drift, missing test on P0/P1 requirement, serious perf/concurrency bug.
   - **P2 (Medium):** Partial edge-case gap, non-critical deviation, minor test weakness, maintainable-code issue.
   - **P3 (Low):** Cosmetic/style suggestion or optional cleanup.
5. **Confidence Score:** `High (90–100)` · `Medium (60–89)` · `Low (<60)`.
6. **Standardized Verdict:**
   - `PASS` — No high-confidence P0/P1 findings (and `Spec Adherence >= 95%` for `/review-impl`).
   - `CONCERNS` — Medium-confidence P1 or P2 findings worth checking, no merge-blocking P0/P1.
   - `BLOCK` — One or more **high-confidence P0 or P1** findings (or constitution violation / phantom completion).
7. **Stop Rule:** In automated fix loops, fix **P0 and P1 critical/blocker findings only** and stop after **3–4 rounds** (escalate to human if still blocked).
8. **Optional Disk Save:** Output report directly in chat. Save to `specs/<feature>/reviews/<skill>-<YYYYMMDD-HHMMSS>.md` **only when explicitly requested**.

## Standard Output Template

```markdown
# <Review Stage> Report — <Feature / PR>

- **Verdict:** `PASS` | `CONCERNS` | `BLOCK`
- **Requirement Coverage:** `<covered>/<total>` (`<pct>%`)
- **Spec Adherence Score:** `<0–100>%` *(included by `/review-impl` only)*
- **Findings Count:** P0: `<n>` · P1: `<n>` · P2: `<n>` · P3: `<n>`

## Findings (Severity x Confidence)

| ID | Severity | Confidence | Ref (`D-XXX` / `FR-XXX` / `file:line`) | Finding | Concrete Fix |
|---|---|---|---|---|---|
| F-01 | P0 | High (95) | `path/file.ts:42` | ... | ... |

## Requirement Coverage Summary
- Covered: ...
- Gaps / Unverified: ...

## Verdict Rationale & Next Action
<2–3 plain sentences.>
```

---

## Third-Party MIT License Attribution (`NOTICE`)

The 5 `review-kit` skills (`review-spec`, `review-plan`, `review-tasks`, `review-impl`, `review-pr`) were adapted from 8 MIT-licensed open-source extensions from the official `github/spec-kit` community catalog:

1. `arunt14/spec-kit-critique` — Copyright (c) 2026 arunt14 (MIT License)
2. `ashbrener/spec-kit-red-team` — Copyright (c) 2026 Ash Brener (MIT License)
3. `luno/spec-kit-plan-review-gate` — Copyright (c) 2026 Luno (MIT License)
4. `datastone-inc/spec-kit-verify-tasks` — Copyright (c) 2026 spec-kit-verify-tasks contributors (MIT License)
5. `emi-dm/spec-kit-retrospective` — Copyright (c) 2026 emi (MIT License)
6. `ismaelJimenez/spec-kit-verify` — Copyright (c) 2026 Ismael Jimenez (MIT License)
7. `ismaelJimenez/spec-kit-review` — Copyright (c) 2026 Ismael Jimenez (MIT License)
8. `arunt14/spec-kit-staff-review` — Copyright (c) 2026 arunt14 (MIT License)

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions: The above copyright notices and this permission notice shall be included in all copies or substantial portions of the Software. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED.
