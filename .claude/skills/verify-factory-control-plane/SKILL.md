---
name: verify-factory-control-plane
description: "Formally verify the Factory v3 hc control plane (fleet/state.mjs, fleet/spec-review.mjs, fleet/next-milestone.mjs, fleet/governor.mjs, fleet/governor.json, fleet/workspaces.json) against concurrency, terminal-lifecycle, admission-control, and report-parsing invariants using TLA+ (TLC) and generated-input JS checks. Use whenever editing those files or .claude/skills/spec-pr/SKILL.md, before merging control-plane changes, or when investigating lost state updates, leaked hc terminals, duplicate orchestrators, or false spec-review passes."
---

<!-- factory-paths -->
> **Paths.** This skill verifies the factory repository `~/.software-factory` (`software-factory`). All paths below are relative to `~/.software-factory` unless absolute.

# Verify Factory Control Plane

Formally checks the Factory v3 `hc` (`herdr-core`) control plane across three small modular TLA+ models (TLC `1.7.4` on Java `temurin-25`, each finishing in <1 second and ≤35 states) plus bounded generated-input checks directly against the real JavaScript parser functions.

## Sync Commit & Coverage Record

- **Last confirmed sync commit:** `HEAD` (update after each verified change)
- **Rule:** Move this commit hash forward **only** after you have diffed every covered file from this commit to `HEAD`, confirmed every model and parser check describes the new code, rerun the verification, and confirmed any updated passing property can still fail on a broken variant.

| Verification unit | Files and functions covered | What it guards |
|---|---|---|
| `verification/factory-control-plane/StateStore.tla` (+ `.cfg`, `.view.mjs`) | `fleet/state.mjs` (`withFileLock`, `updateStateFile`, `set-lane`, `answer`); `fleet/spec-review.mjs` (`setLane`, `setQuestion`, `ready`) | Locked concurrent updates never lose human gates, erase lane statuses, resurrect answered questions, or roll back `answeredCount`. |
| `verification/factory-control-plane/MultiFleetStore.tla` (+ `.cfg`, `.view.mjs`) | `fleet/state.mjs` (per-fleet `~/.fleet/fleets/*.json`, `reconcileFleet` locked `hc ls` snapshot + timestamp fence) | Independent per-fleet locks prevent cross-fleet clobbering; locked `reconcile` never marks a live lane stale and eventually cleans up exited lanes. |
| `verification/factory-control-plane/SlotLock.tla` (+ `.cfg`, `.view.mjs`) | `fleet/slot-lock.mjs` (`tryAcquireSlot`, `releaseSlot`, `getSlotStatus` over `slots.lock` + `slots.json`) | At most `MAX_SLOTS=2` concurrent heavy runs; atomic stale-PID reclamation prevents slot stealing on crash; live waiters always finish without deadlock. |
| `verification/factory-control-plane/VerificationGateAndMessaging.tla` (+ `.cfg`, `.view.mjs`) | `fleet/state.mjs` (`set-gate`, `checkReadyToMerge`), `.claude/skills/fleet/SKILL.md`, `.claude/skills/coordinator/SKILL.md` | No premature ready-to-merge on single or umbrella PRs; repair pushes invalidate old-SHA passes; peer chat bounded to `MAX_PEER_TURNS=3` then escalates; fresh reviewers stay strictly isolated from builders. |
| `verification/factory-control-plane/MilestoneHandoff.tla` (+ `.cfg`, `.view.mjs`) | `fleet/next-milestone.mjs` (`buildAgentName`, `matchWorkspaceByPath`, `findExistingLiveMilestoneTerminal`, `cleanupTerminal`, `checkGovernorResult`, `main`, lines 54–195, 250–416); `fleet/governor.mjs` (`getLiveHcAgentCount`, lines 53–112); `fleet/governor.json` (`limits.maxConcurrentLanes`, line 10); `fleet/workspaces.json` (`gitAllowed`) | Serialized milestone launches check the resource governor (RAM, disk, and `maxConcurrentLanes`), block `spec-pr` on `gitAllowed: false` personal workspaces via either `--workspace` or `--cwd`, clean up `--outlive-parent --keep` terminals on prompt-delivery failure, and allow at most one live orchestrator per milestone. |
| `verification/factory-control-plane/SpecReviewLifecycle.tla` (+ `.cfg`, `.view.mjs`) | `fleet/spec-review.mjs` (`buildReviewerName`, `findLiveReviewersForPr`, `cleanupTerminal`, `setLane`, `review`, lines 84–136, 200–334); `.claude/skills/spec-pr/SKILL.md` (exit-code & resume handling, lines 45–68) | Spec-review rounds respect `MAX_ROUNDS`, never overwrite a completed `round-<n>.md`, clean up `hc` terminals on completion/error/unblocking, keep at most one live reviewer per PR, clear stale `blocked` questions, resume blocked rounds cleanly without `--name` collisions, and avoid protocol deadlocks. |
| `verification/factory-control-plane/check-parsers.mjs` | `fleet/spec-review.mjs` (`readReport`, `missingFromSpec`, `buildReviewerName`, lines 112–172); `fleet/next-milestone.mjs` (`buildAgentName`, `slugify`, lines 42–60) | Generated-input checks on real JS code (no static JS RegExp verifier exists): valid `hc --name` syntax, clean reports pass, high-confidence `P0`/`P1` findings never false-pass (with or without severity labels or leading pipes), and shorthand ranges (`B1–B3`, `B1-B3`, `B1 to B3`) never mask missing ADR coverage. |

## Step 1: Check Whether Your Change Touches Verified Code

Run this from `~/.software-factory`:

```bash
git diff --stat HEAD~1 -- \
  fleet/state.mjs \
  fleet/spec-review.mjs \
  fleet/next-milestone.mjs \
  fleet/slot-lock.mjs \
  fleet/governor.mjs \
  fleet/governor.json \
  .claude/skills/spec-pr/SKILL.md
```

Also inspect working-tree edits (`git status --short`) and check whether any covered logic was moved or renamed into a new file under `fleet/` or `.claude/skills/`.

- If **nothing** in the covered code or state-file protocol changed, you do not need to update the models; run Step 2 for a quick check.
- If **any** covered file changed, inspect the exact diff before running Step 2:
  1. **Check step granularity:** Did a lock (`withFileLock` on `state.json` or `.launch.lock`) get removed or narrowed? Did a guard (`checkGovernorResult`, `matchWorkspaceByPath`, `findExistingLiveMilestoneTerminal`, `cleanupTerminal`, `findLiveReviewersForPr`, `MAX_ROUNDS`, `fs.existsSync(report)`) move or weaken?
  2. **Update the matching `.tla` model from the code BEFORE interpreting a pass.** A TLA+ model checks what the model describes, not the JavaScript directly. (Parser checks in `check-parsers.mjs` import and execute the real JS functions directly.)

## Step 2: Run the Verification

One command runs all three TLA+ models (pinned to `tla2tools@1.7.4` on `java@temurin-25`, `-workers 1 -fp 0 -lncheck final`) and the real JS parser property checks (~14 seconds total):

```bash
node ~/.software-factory/verification/factory-control-plane/verify.mjs
```

Fast single-target options during iteration:

```bash
node ~/.software-factory/verification/factory-control-plane/verify.mjs --model StateStore
node ~/.software-factory/verification/factory-control-plane/verify.mjs --model MultiFleetStore
node ~/.software-factory/verification/factory-control-plane/verify.mjs --model SlotLock
node ~/.software-factory/verification/factory-control-plane/verify.mjs --model VerificationGateAndMessaging
node ~/.software-factory/verification/factory-control-plane/verify.mjs --model MilestoneHandoff
node ~/.software-factory/verification/factory-control-plane/verify.mjs --model SpecReviewLifecycle
node ~/.software-factory/verification/factory-control-plane/verify.mjs --parsers-only
```

- Exit code `0`: all 31 checks (25 TLA+ safety/liveness/deadlock checks + 6 real JS parser properties) passed.
- Exit code `1`: one or more invariants, temporal properties, or parser checks failed.
- Exit code `2`: tool setup or TLA+ syntax error (verify `mise` has `java@temurin-25` and `tla2tools@1.7.4`, or set `JAVA` and `TLA2TOOLS`).

## Step 3: Read Every TLA+ Result with `/statechart`

Always inspect every TLA+ result using the pstack **`/statechart`** skill against the `.tla`, `.cfg`, and `.view.mjs` files in `verification/factory-control-plane/`:

- `StateStore.tla` / `StateStore.cfg` / `StateStore.view.mjs`
- `MilestoneHandoff.tla` / `MilestoneHandoff.cfg` / `MilestoneHandoff.view.mjs`
- `SpecReviewLifecycle.tla` / `SpecReviewLifecycle.cfg` / `SpecReviewLifecycle.view.mjs`

`/statechart` translates every violated invariant, temporal property, or deadlock into its shortest counterexample path in plain words, and draws the full Mermaid statechart when all rules hold (all three models stay at 19–35 states).

## Properties Proved (All 6 Models + 6 Parser Checks)

### StateStore (`31` distinct states)
- **`TypeOK` & `NoDeadlock`** — Locked temp-file `renameSync` keeps `fleet/state.json` schema-valid and allows all writers to finish.
- **`NoLostHumanGate`** — Once `spec-review.mjs ready` commits a human gate alert, no concurrent write deletes it.
- **`NoLostLaneUpdate`** — Once `state.mjs set-lane` commits a lane's status, no concurrent write erases it.
- **`AnsweredQuestionNeverResurrects`** — Once `state.mjs answer` clears a question, no concurrent writer brings it back.
- **`AnsweredCountMonotonic`** — `answeredCount` never decreases after `state.mjs answer` increments it.

### MilestoneHandoff (`35` distinct states)
- **`TypeOK` & `NoDeadlock`** — Every milestone handoff attempt reaches a settled end state with `.launch.lock` released.
- **`GovernorCheckedBeforeLaunch`** — Under default flags (no `--skip-governor`), no `hc` terminal starts without first passing `governor.mjs --check`.
- **`NamedPersonalBlocksSpecPr`** & **`CwdOnlyPersonalBlocksSpecPr`** — Personal workspaces with `gitAllowed: false` never launch `spec-pr`, whether selected by `--workspace` or `--cwd`.
- **`NoOrphanedKeepTerminal`** — When `first_message.sent === false`, `next-milestone.mjs` kills and removes its `--outlive-parent --keep` terminal before exiting `2`.
- **`AtMostOneLiveOrchestrator`** — At most one live `hc` orchestrator runs for the same milestone at any time.
- **`GovernorRespectsMaxLanes`** — `governor.mjs --check` enforces `governor.json`'s `maxConcurrentLanes` under `.launch.lock` with no TOCTOU gap.

### SpecReviewLifecycle (`19` distinct states)
- **`TypeOK` & `NoDeadlock`** — Every review path (including blocked → answer → resume) completes without deadlocking.
- **`RoundBoundRespected`** — Review never launches past `MAX_ROUNDS` (4 in code, bounded to 2 here).
- **`NoDuplicateReportOverwrite`** — A completed round's `round-<n>.md` is never overwritten.
- **`NoLeakOnPassOrFindings`** & **`NoLeakOnDeliveryOrRunError`** — Normal completions, prompt-delivery failures, errors, and timeouts clean up their `hc` terminal.
- **`AtMostOneLiveReviewer`** — At most one `spec-reviewer` terminal is live per PR across all rounds.
- **`NoUnreapedFinishedOnExit`** & **`FinishedReviewerEventuallyReaped`** *(temporal property under resume fairness)* — Once a blocked reviewer is answered via `hc send` and finishes writing its report, re-running `--round <n>` reaps the terminal and parses its report (`term[r] = "finished"` is transient only until resumed, replacing the pre-fix unresumable leak check at `90bf5c5`).
- **`NoStaleBlockedQuestion`** — Moving the review lane out of `blocked` clears the `NEEDS YOU` question atomically.
- **`NoBlockedRetryNameCollision`** — Retrying `--round <n>` after exit `3` resumes the live terminal instead of failing on duplicate `hc --name`.

### Real JS Parser Checks (`check-parsers.mjs`, 6/6)
- **`HcNameFormatValid`**, **`CleanReviewReportPasses`**, **`NoFalsePassOnLabeledP0P1Severity`**, **`NoFalsePassOnPipeLessGfmTable`**, **`RangeNotationNeverCountsAsCoverage`**, **`SlugifyBoundedAndNonEmpty`**.

## Step 4: Tell a Real Bug from a Modeling Error

When a check fails on a change:

1. **Replay the counterexample step-by-step against the real Node scripts in a temp directory** using `FLEET_STATE_FILE` and a fake `hc` script prepended to `PATH` (never touch the live `Herdr.app` daemon or tracked `fleet/state.json`).
2. If **every step reproduces** in the real code, it is a **real bug** — fix the code or report the counterexample in plain words; never weaken an invariant to make it pass.
3. If a step **cannot happen** in the real code, the **model drifted** — update the `.tla` file from the code and rerun Step 2 and Step 3.

## Step 5: Updating the Verification for an Intended Change

1. Update the `.tla` transitions from the real code diff (keep every indivisible code operation as one TLA+ action, with `file:line` comments).
2. Change an invariant **only** if the intended promise changed on purpose (record old wording, new wording, and evidence).
3. Prove every updated passing property can still fail on a broken variant before trusting a pass.
4. Update the coverage table and **Last confirmed sync commit** in this `SKILL.md` only after confirming the models match the new commit.
5. For drift after commits that skipped this skill, run `/maintain-formal-verification-skill`.

## Bounds, Assumptions, and What Is Not Covered

- **Bounds:** `StateStore` checks 3 concurrent writers (`spec-ready`, `set-lane`, `answer`) over 1 existing question, 1 new gate, and 1 lane. `MilestoneHandoff` checks up to 2 invocations (`MaxLanes = 1`) and 3 workspace modes. `SpecReviewLifecycle` bounds `MAX_ROUNDS` to 2 (code uses 4) for 1 PR with weak fairness on the caller resuming a finished blocked round per `spec-pr/SKILL.md:57`. `check-parsers.mjs` checks a finite generated grammar.
- **Assumptions:** POSIX `mkdirSync` lock creation and `fs.renameSync` on the same filesystem are atomic; `hc ls --json` reflects terminals started before `.launch.lock` is released; `--keep` terminals stay live until `hc kill` + `hc rm`.
- **Not covered by this skill:** `.claude/hooks/secret-and-safety-guard.mjs` (covered by `/verify-safety-guard`), live `hc` daemon internals, remote `--on <machine>` SSH failures, `herdr-app` GUI docking, and `fleet-view-tui.mjs` ANSI rendering.
