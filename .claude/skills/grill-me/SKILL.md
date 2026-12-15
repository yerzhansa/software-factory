---
name: grill-me
description: Grounded one-question-at-a-time specification interview. Reads workspace CLAUDE.md/AGENTS.md, live code, and domain terms first; asks ONE question per turn with recommended answers; sets ui_change and stateful_arch routing flags; outputs a MADR 4.0 ADR ready for /speckit-specify.
disable-model-invocation: true
---

<!-- factory-paths -->
> **Paths.** This skill runs from any folder. The factory is `~/.software-factory`.
> - Paths here that start with `.specify/`, `fleet/`, `.github/` or `.claude/skills/` are in the factory, not in the current project. Use their absolute path (`~/.software-factory/...`).
> - Run factory scripts with the feature folder set, for example `SPECIFY_INIT_DIR=~/.software-factory SPECIFY_FEATURE_DIRECTORY=<absolute feature folder> ~/.software-factory/.specify/scripts/bash/check-prerequisites.sh --json --paths-only`. A folder that the user names wins over `.specify/feature.json`.
> - Paths that start with `specs/` or `docs/` are in the target project. When `docsGitignored: true`, ADRs stay local in `docs/adr/`. When `specsGitignored: true`, specs also stay local in `specs/<NNN-slug>/` with no Spec PR; otherwise specs ship in a Spec PR (keep local paths, keys, and personal details out of tracked specs).
> - If the factory's `CLAUDE.md` is not in your context, read it first.

# Grill Me (Grounded in Live Docs & Code) -> MADR 4.0 ADR

Combines live-repo grounding and domain modeling with a strict one-question-at-a-time interview and MADR 4.0 ADR output for `/speckit-specify`.

## Operating Rules

0. **Resolve Workspace & Ground in Live Docs/Code FIRST (mandatory before Q1).**
   - Run `node ~/.software-factory/fleet/resolve-workspace.mjs --cwd "$(pwd)"` (or check `~/.fleet/workspaces.json`) to resolve the target workspace (e.g., `my-web-app`, `my-api`, `local-research`, or current repo).
   - Read all `readOnStart` files for that workspace (`CLAUDE.md`, `AGENTS.md`, `STATE.md`, design tokens, existing ADRs/specs/glossary) AND inspect the relevant live source files (use a read-only `Explore` subagent if >5 lookups are needed).
   - **Never ask the user for facts you can verify from the codebase or existing docs.**
   - If the workspace has `gitAllowed: false` (`local`), never suggest GitHub PRs or pushing local notes. If `docsGitignored: true`, never `git add -f docs/`. If `specsGitignored: true`, never `git add -f specs/` or suggest a Spec PR.

1. **One question per turn (strict).** Never dump multiple questions in one message. Ask the single highest-leverage unresolved decision on the current frontier, then wait for the user's answer.

2. **Always provide a recommended answer.** Word each question so a plain `"yes"` accepts your recommendation:

```text
❓ **Q<n>** — **<short title>**: <concise question grounded in what you found in the repo>

➡️ **Recommended:** <concrete recommendation and 1-sentence rationale>
```

3. **Exclude ~1% ultra-rare edge cases.** Do not bloat the interview with contrived ~1% edge cases unless the feature touches safety, money, auth/security, or data loss.

4. **Domain Modeling as you go.** Whenever a domain term is ambiguous, overloaded, or newly introduced (e.g. "Coach Card", "Plan Change", "Custom Workout", "Context Chip"), confirm its exact meaning and record it in the ADR's `Domain Glossary`.

5. **Short coverage & Milestone Split pass before writing the ADR.** Confirm every required dimension (asking 1-by-1 only for uncovered ones):
   - **Success criteria** (measurable pass/fail checks — enforce per-file quality limits and cohesion, NOT arbitrary total-line caps)
   - **Limits & constraints** (perf, tokens, copy cap, cross-repo dependencies like `backend` usage events or website pages)
   - **Realistic edge cases** (empty/loading/error, offline, retries, races, dark/light theme)
   - **Scope boundaries & Automatic Milestone Split (mandatory):**
     - Target **≤5 build parts** and **1 user surface** per shippable milestone.
     - If the agreed scope exceeds **5 parts**, spans **2+ surfaces** (e.g. Chat + Calendar), or mixes a **rewrite** with **new features**, automatically propose a **Milestone Table (`M1`, `M2`, ...)** where each milestone ships independently to `main` in its own `/spec-pr` and its own fresh `/fleet` session.
     - If rewriting a **0-user / pre-launch** surface, recommend replacing cleanly on the epic branch instead of maintaining a throwaway dual-mode feature switch.
   - **Routing flags** (confirm both explicitly):
     - `ui_change: true | false` — Does this change anything the user sees in the UI? *(If `true`, `/fleet` will run `/design-gate` + post-build design parity.)*
     - `stateful_arch: true | false` — Does this touch state machines, concurrency, async flows, auth/OAuth, sync, billing, or DB schema? *(If `true`, `/fleet` will run Architecture + fast modular TLC + infra Mermaid before `/review-plan`.)*
   Mark any secondary detail the user chooses not to pin down as **`(Assumed)`** (or `*(standing autonomy)*`). **Never fabricate undecided sections as settled facts.**

6. **Confirm once, before emitting.** Do not write the ADR until the user confirms shared understanding. In that last question, say whether a yes writes a local gitignored spec (`specsGitignored: true`, no PR) or opens a draft Spec PR (`specsGitignored: false`, and say if the repo is public), then runs fresh `/review-spec` rounds. This is the only go-ahead that the next steps need.

## Output: MADR 4.0 ADR for `/speckit-specify`

Write the ADR to `docs/adr/ADR-NNNN-<slug>.md` (auto-incrementing `NNNN` inside the factory repo, or local gitignored `docs/` if requested) using MADR 4.0 format with direct carry-over sections:

```markdown
---
status: accepted
date: <YYYY-MM-DD>
decision-makers: <user>
target_workspace: <workspace-alias-from-fleet/workspaces.json>
ui_change: <true|false>
stateful_arch: <true|false>
---

# ADR-NNNN: <Feature / Decision Title>

## Context and Problem Statement
<2–4 plain sentences grounded in live repo state.>

## Domain Glossary
- **<Term>:** <exact meaning in this codebase; what it is NOT>

## Decision Drivers
- <Driver 1>
- <Driver 2>

## Considered Options
1. <Chosen option>
2. <Rejected alternative A>

## Decision Outcome
Chosen option: **<Chosen option>**, because <concise rationale>.

### Numbered Decisions Ledger (Carry-Over to `spec.md`)
- **D-001:** <Decision>. Why: <mechanism/constraint>. Rejected: <alternative + concrete proof>. -> ADR-NNNN
- **D-002:** <Decision> *(standing autonomy / (Assumed) if not explicitly decided)*.

## Expected Behaviors (Carry-Over to `/speckit-specify`)
- **B1 (P0/P1):** Given ..., When ..., Then ...
- **B2 (P1):** Given ..., When ..., Then ...

## Milestones (if scope > 5 parts or > 1 surface)
| Milestone | Ships | Est. Parts (≤5) | Depends on |
|---|---|---|---|
| M1 | <Smallest independently shippable value> | <N> | - |
| M2 | <Next capability> | <N> | M1 on `main` |

## Boundaries, Limits & Out of Scope
- **Success criteria:** <measurable checks; no arbitrary total-line caps>
- **Limits / constraints:** <hard bounds + cross-repo deps like backend Worker events>
- **Out of scope:** <explicit exclusions>
```

## Next Step
Start `/spec-pr` with the ADR path in the same turn that saves the ADR (for **Milestone 1 (`M1`) only** when multiple milestones exist — later milestones get their own fresh `/spec-pr` and `/fleet` after `M1` merges to `main`). Do not ask again and do not tell the user to run anything. Keep going until `/spec-pr` says that the spec is ready for the human. It covers `/speckit-specify`, `/humanizer`, `/asd-ste100`, the PR and the `/review-spec` rounds.

Stop after the ADR only if the user said so, or the workspace has `gitAllowed: false`.
