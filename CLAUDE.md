# Software Factory — Multi-Fleet Control Plane (`hc`)

One global agentic software factory working from **any folder** — **1 thin Layer-1 Coordinator** supervising **N independent fleets** (`~/.fleet/fleets/<id>.json`), covering both **code repositories** (`kind: "code"`) and **local non-git tracks** (`kind: "local"`, `gitAllowed: false`, e.g., research, planning, writing).

## Workspace Auto-Discovery (Zero Manual Registration)
- Resolve any folder via `node ~/.software-factory/fleet/resolve-workspace.mjs --cwd <dir>` (auto-detects git root, GitHub remote, `CLAUDE.md`/`AGENTS.md`, `docs/` gitignore status, and merges optional private per-repo overrides from `~/.fleet/repos/<id>.json` or `~/.fleet/workspaces.json` — never committed to public repos).
- **Local non-git fleets (`kind: "local"`, `gitAllowed: false`):** 100% local — never git, worktrees, or PRs. Run read-only `researcher` / writer `hc` lanes updating the track's local `stateFile`.
- **Code fleets (`kind: "code"`):** Create git worktrees inside the target repo at `<repo>/.worktrees/<branch>`. Never `git add -f docs/` when `docsGitignored: true`.

## Core Workflow (on `hc` / `herdr-core`)
1. **Coordinator (`/coordinator`):** One thin long-lived Herdr pane watching all `~/.fleet/fleets/*.json`, checking Claude quota (`fleet/quota.mjs`), steering fleets via 2-level `hc send`, and surfacing only human decisions.
2. **Grill (`/grill-me`):** Normal 1-on-1 interactive chat grounded in live repo docs/code, one question at a time, outputs MADR 4.0 ADR + milestone split (`M1`, `M2`, ...).
3. **Spec PR (`/spec-pr`):** Writes `specs/NNN-<slug>/spec.md`, runs deterministic coverage + `ste-lint.py` + fresh `/review-spec` rounds over `hc` (`fleet/spec-review.mjs`), notifies human to skim behaviors + Mermaid and merge.
4. **Build & Automatic Verification (`/fleet`):** Runs over `hc` with `governor.mjs --check --cwd <repo>` + atomic heavy-run `slot-lock.mjs run -- <cmd>` (max 2 concurrent locally).
   - **Automatic Verification Flow (mandatory on EVERY single PR to `main` AND EVERY umbrella PR):**
     1. `static-and-lint-checks` (Layer 0)
     2. `spec-verification` (all 9 layers of `spec.md` + spot mutations / StrykerJS)
     3. `e2e-video-verification` (real built app + recorded video watched by a fresh blind agent)
     4. `design-diff` (element-by-element parity + boxed `board.png` + WCAG AA + focus + `break-ui`, 100% row triage)
     5. `regression-check` (Carry-Over Keep tests + `design-diff --mode regression --pixel` against `main`)
     6. `local-subsystem-models` (local-only run of affected repo TLA+ models & `verify-*` skills — keeps GitHub CI light)
     7. `formal-verification` (implicit state machines & invariants via `/create-formal-verification-skill` & `/statechart` — TLA+/TLC or `fast-check` + `fc.scheduler()` on real code with planted breaks)
     8. `fresh-code-review` (1 fresh isolated `reviewer` per PR, P0/P1 only, max 3–4 rounds)
   - Every gate stamps `headSha` via `state.mjs set-gate`; merge requires `state.mjs check-ready --sha <headSha>` exit `0`.
5. **Messaging Rules (`hc send`):**
   - **2-level Coordinator ↔ Fleet** messaging + **bounded peer-to-peer** (`desktop ↔ backend`, `arch/TLC ↔ design`, max 3 turns → escalate).
   - **Strict Reviewer Isolation:** Builders NEVER peer-message fresh reviewers or verifiers.
   - **Non-blocking slow watches:** Run `gh run watch` / slow commands via `hc run --bg --rm --no-notify` so Coordinator/Orchestrator stay reachable for incoming `hc send` messages.

## Self-Verification
- Run `bash ~/.software-factory/fleet/check-factory.sh` (or `bash fleet/check-factory.sh` from the repo root) locally to prove all 6 TLA+ models (`StateStore`, `MultiFleetStore`, `SlotLock`, `VerificationGateAndMessaging`, `MilestoneHandoff`, `SpecReviewLifecycle`), 1,200+ safety-guard cases, slot-lock, and parser checks.
