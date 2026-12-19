---
name: verify-factory-control-plane
description: "Formally verify the Factory v3 hc control plane (fleet/state.ts, fleet/spec-review.ts, fleet/next-milestone.ts, fleet/governor.ts, fleet/governor.json, fleet/workspaces.json) against concurrency, terminal-lifecycle, admission-control, and report-parsing invariants using TLA+ (TLC) and generated-input JS checks. Use whenever editing those files or .claude/skills/spec-pr/SKILL.md, before merging control-plane changes, or when investigating lost state updates, leaked hc terminals, duplicate orchestrators, or false spec-review passes."
---

<!-- factory-paths -->
> **Paths.** This skill verifies the factory repository `~/.software-factory` (`software-factory`). All paths below are relative to `~/.software-factory` unless absolute.

# Verify Factory Control Plane

Formally checks the Factory v3 `hc` (`herdr-core`) control plane across six small modular TLA+ models (TLC `1.7.4` on Java `temurin-25`; each of the 46 property runs takes ~1 second, over 19 to 2,242 distinct states) plus bounded generated-input checks that run the real code: parser functions, the `hc` JSON contract, and every `hc` call site end to end with a fake `hc`.

## Sync Commit & Coverage Record

- **Last confirmed sync commit:** `HEAD` (update after each verified change)
- **Rule:** Move this commit hash forward **only** after you have diffed every covered file from this commit to `HEAD`, confirmed every model and parser check describes the new code, rerun the verification, and confirmed any updated passing property can still fail on a broken variant.

| Verification unit | Files and functions covered | What it guards |
|---|---|---|
| `verification/factory-control-plane/StateStore.tla` (+ `.cfg`, `.view.ts`) | `fleet/state.ts` (`withFileLock`, `updateStateFile`, `set-lane`, `answer`); `fleet/spec-review.ts` (`setLane`, `setQuestion`, `ready`) | Locked concurrent updates never lose human gates, erase lane statuses, resurrect answered questions, or roll back `answeredCount`. |
| `verification/factory-control-plane/MultiFleetStore.tla` (+ `.cfg`, `.view.ts`) | `fleet/state.ts` (per-fleet `~/.fleet/fleets/*.json`, `reconcileFleet` locked `hc ls` snapshot + timestamp fence, `reconcileQuestions` locked version/condition fence); `fleet/questions.ts` (`evaluateDoneWhen`, `upsertQuestion`) | Independent per-fleet locks prevent cross-fleet clobbering; locked `reconcile` never marks a live lane stale and eventually cleans up exited lanes; `reconcile-questions` never auto-answers a question unless every `doneWhen` condition evaluated true and the topic version still matches. |
| `verification/factory-control-plane/SlotLock.tla` (+ `.cfg`, `.view.ts`) | `fleet/slot-lock.ts` (`tryAcquireSlot`, `releaseSlot`, `getSlotStatus` over `slots.lock` + `slots.json`) | At most `MAX_SLOTS=2` concurrent heavy runs; atomic stale-PID reclamation prevents slot stealing on crash; live waiters always finish without deadlock. |
| `verification/factory-control-plane/VerificationGateAndMessaging.tla` (+ `.cfg`, `.view.ts`) | `fleet/state.ts` (`set-gate`, `checkReadyToMerge`), `.claude/skills/fleet/SKILL.md`, `.claude/skills/coordinator/SKILL.md` | No premature ready-to-merge on single or umbrella PRs; repair pushes invalidate old-SHA passes; peer chat bounded to `MAX_PEER_TURNS=3` then escalates; fresh reviewers stay strictly isolated from builders. |
| `verification/factory-control-plane/MilestoneHandoff.tla` (+ `.cfg`, `.view.ts`) | `fleet/next-milestone.ts` (`buildAgentName`, `matchWorkspaceByPath`, `findExistingLiveMilestoneTerminal`, `cleanupTerminal`, `checkGovernorResult`, `main`); `fleet/governor.ts` (`getLiveHcAgentCount` and its critical check); `fleet/governor.json` (`limits.maxConcurrentLanes`); `fleet/workspaces.json` (`gitAllowed`) | Serialized milestone launches check the resource governor (RAM, disk, and `maxConcurrentLanes`), block `spec-pr` on `gitAllowed: false` personal workspaces via either `--workspace` or `--cwd`, clean up `--outlive-parent --keep` terminals on prompt-delivery failure, and allow at most one live orchestrator per milestone. |
| `verification/factory-control-plane/SpecReviewLifecycle.tla` (+ `.cfg`, `.view.ts`) | `fleet/spec-review.ts` (`buildReviewerName`, `findLiveReviewers`, `cleanupTerminal`, `setLane`, `review`); `.claude/skills/spec-pr/SKILL.md` (exit-code & resume handling in "3. Review rounds") | Spec-review rounds respect `MAX_ROUNDS`, never overwrite a completed `round-<n>.md`, clean up `hc` terminals on completion/error/unblocking, keep at most one live reviewer per PR, clear stale `blocked` questions, resume blocked rounds cleanly without `--name` collisions, and avoid protocol deadlocks. |
| `verification/factory-control-plane/check-parsers.ts` (+ `check-hc-call-sites.ts`, `check-hc-reply-sites.ts`, `fixtures/hc/*.json`, `hc-fixtures.ts`, `fake-hc.ts`) | `fleet/spec-review.ts` (`readReport`, `missingFromSpec`, `buildReviewerName`, `findLiveReviewers`, `review` launch and wait loop); `fleet/next-milestone.ts` (`buildAgentName`, `slugify`, `findExistingLiveMilestoneTerminal`, `main` launch); `fleet/hc-contract.ts` (`decodeHcLs`, `decodeHcLsFor`, `decodeHcGet`, `decodeHcWait`, `decodeHcRunResult`, `decodeHcFields`, `readHcLaunch`, `parseHcJson`); `fleet/state.ts` (`updateStateFile` NonEmpty guard, `reconcileFleet`, gates); `fleet/governor.ts` (`getLiveHcAgentCount`, `--enforce`); `herdr-plugin/bin/fleet-view-tui.ts` (`getHcSnapshot`, `fetchBlockedDetail`) | Generated-input checks on the real code (no static RegExp verifier exists): valid `hc --name` syntax, clean reports pass, high-confidence `P0`/`P1` findings never false-pass (with or without severity labels or leading pipes), and shorthand ranges (`B1–B3`, `B1-B3`, `B1 to B3`) never mask missing ADR coverage. Fixture-backed `hc` JSON contract: valid payloads decode, malformed ones are rejected. Each `hc ls` call site, end to end with a fake `hc`: an unusable reply makes the governor fail closed (never `docker pause`), the duplicate guard refuse, reconcile skip with `hcError`, the TUI say "hc unavailable"; one entry with a broken read field is counted (governor), refused (guard), skipped whole (reconcile) or skipped alone (spec-review, TUI); drift in an unread field changes nothing. Each `hc run` / `hc get` / `hc wait` call site, end to end: drift in fields it never reads gives the same decision as the untyped code (a readable `first_message.sent: false` always kills and removes hc's address; the spec-review wait loop keeps its blocked, timeout and resume decisions; the TUI keeps the blocked detail). `updateStateFile(fn, "")` is rejected; `null` falls back. |

## Step 1: Check Whether Your Change Touches Verified Code

Run this from `~/.software-factory`:

```bash
git diff --stat HEAD~1 -- \
  fleet/state.ts \
  fleet/questions.ts \
  fleet/spec-review.ts \
  fleet/next-milestone.ts \
  fleet/slot-lock.ts \
  fleet/governor.ts \
  fleet/governor.json \
  fleet/hc-contract.ts \
  .claude/skills/spec-pr/SKILL.md
```

Also inspect working-tree edits (`git status --short`) and check whether any covered logic was moved or renamed into a new file under `fleet/` or `.claude/skills/`.

- If **nothing** in the covered code or state-file protocol changed, you do not need to update the models; run Step 2 for a quick check.
- If **any** covered file changed, inspect the exact diff before running Step 2:
  1. **Check step granularity:** Did a lock (`withFileLock` on `state.json` or `.launch.lock`) get removed or narrowed? Did a guard (`checkGovernorResult`, `matchWorkspaceByPath`, `findExistingLiveMilestoneTerminal`, `cleanupTerminal`, `findLiveReviewers`, `MAX_ROUNDS`, `fs.existsSync(report)`) move or weaken?
  2. **Update the matching `.tla` model from the code BEFORE interpreting a pass.** A TLA+ model checks what the model describes, not the JavaScript directly. (Parser checks in `check-parsers.ts` import and execute the real JS functions directly.)

## Step 2: Run the Verification

One command runs all six TLA+ models (pinned to `tla2tools@1.7.4` on `java@temurin-25`, `-workers 1 -fp 0 -lncheck final`) and the real JS parser, contract and call-site checks (about 75 seconds in a local run on a Mac: the 45 TLC runs take about 25 seconds, then the checks that start the real scripts take about 50 seconds; with another heavy job running, those checks took 54 to 152 seconds, and on a CI runner about 15 seconds):

```bash
node ~/.software-factory/verification/factory-control-plane/verify.ts
```

Fast single-target options during iteration:

```bash
node ~/.software-factory/verification/factory-control-plane/verify.ts --model StateStore
node ~/.software-factory/verification/factory-control-plane/verify.ts --model MultiFleetStore
node ~/.software-factory/verification/factory-control-plane/verify.ts --model SlotLock
node ~/.software-factory/verification/factory-control-plane/verify.ts --model VerificationGateAndMessaging
node ~/.software-factory/verification/factory-control-plane/verify.ts --model MilestoneHandoff
node ~/.software-factory/verification/factory-control-plane/verify.ts --model SpecReviewLifecycle
node ~/.software-factory/verification/factory-control-plane/verify.ts --parsers-only
```

- Exit code `0`: all 75 checks (46 TLA+ safety/liveness/deadlock properties + 29 real JS parser, contract and call-site checks) passed.
- Exit code `1`: one or more invariants, temporal properties, or parser checks failed.
- Exit code `2`: tool setup or TLA+ syntax error (verify `mise` has `java@temurin-25` and `tla2tools@1.7.4`, or set `JAVA` and `TLA2TOOLS`).

## Step 3: Read Every TLA+ Result with `/statechart`

Always inspect every TLA+ result using the pstack **`/statechart`** skill against the `.tla`, `.cfg`, and `.view.ts` files in `verification/factory-control-plane/`:

- `StateStore.tla` / `StateStore.cfg` / `StateStore.view.ts`
- `MultiFleetStore.tla` / `MultiFleetStore.cfg` / `MultiFleetStore.view.ts`
- `SlotLock.tla` / `SlotLock.cfg` / `SlotLock.view.ts`
- `VerificationGateAndMessaging.tla` / `VerificationGateAndMessaging.cfg` / `VerificationGateAndMessaging.view.ts`
- `MilestoneHandoff.tla` / `MilestoneHandoff.cfg` / `MilestoneHandoff.view.ts`
- `SpecReviewLifecycle.tla` / `SpecReviewLifecycle.cfg` / `SpecReviewLifecycle.view.ts`

`/statechart` translates every violated invariant, temporal property, or deadlock into its shortest counterexample path in plain words, and draws the full Mermaid statechart when all rules hold (the six models have 19 to 2,242 distinct states).

## Properties Proved (All 6 Models: 46 Properties; 29 Parser and Call-Site Checks)

### StateStore (`31` distinct states)
- **`TypeOK` & `NoDeadlock`** — Locked temp-file `renameSync` keeps `fleet/state.json` schema-valid and allows all writers to finish.
- **`NoLostHumanGate`** — Once `spec-review.ts ready` commits a human gate alert, no concurrent write deletes it.
- **`NoLostLaneUpdate`** — Once `state.ts set-lane` commits a lane's status, no concurrent write erases it.
- **`AnsweredQuestionNeverResurrects`** — Once `state.ts answer` clears a question, no concurrent writer brings it back.
- **`AnsweredCountMonotonic`** — `answeredCount` never decreases after `state.ts answer` increments it.

### MultiFleetStore (`2,242` distinct states; liveness `242`)
- **`TypeOK` & `NoDeadlock`** — Per-fleet state files stay schema-valid and every writer finishes.
- **`ReconcileNeverKillsLiveLane`** — `reconcile` never marks a lane with a live `hc` terminal stale.
- **`IndependentFleetLocks`** — A second fleet never interferes with the first fleet's lock or state.
- **`StaleOnlyAfterRunning`** — `reconcile` marks a lane stale only if that lane existed.
- **`NoPrematureAutoAnswer`** — `reconcile-questions` never auto-answers a question unless every `doneWhen` condition evaluated true (`"met"`) and the question's topic version still matches inside the fleet lock (cannot resolve on partial/unknown conditions or after a concurrent topic replace).
- **`DeadLaneEventuallyReconciled`** *(liveness)* — A lane recorded as running whose terminal is gone is eventually marked stale.

### SlotLock (`356` distinct states)
- **`TypeOK` & `NoDeadlock`** — The slot table stays schema-valid and no waiter deadlocks.
- **`BoundedConcurrency`** — At most 2 live workers hold heavy slots at once.
- **`NoSlotStealing`** — Every live holder is still the recorded owner of its slot, with a matching token.
- **`DistinctLiveSlots`** — Two live holders never share a slot.
- **`AllLiveWorkersEventuallyFinish`** *(liveness)* — Even when a holder is killed with SIGKILL, every other worker finishes.

### VerificationGateAndMessaging (`1116` distinct states; the two liveness properties `116`)
- **`TypeOK` & `NoDeadlock`** — Gate and message state stay valid and the protocol never deadlocks.
- **`NoPrematureReady`** — A PR is never ready to merge unless every required gate passed at the current `headSha`.
- **`SingleAndUmbrellaEquallyGated`** — Single PRs and umbrella PRs follow the same completeness rule.
- **`PeerChatBounded`** — Peer-to-peer chat never exceeds `MAX_PEER_TURNS`.
- **`ReviewerStrictlyIsolated`** — Fresh reviewers and verifiers stay isolated from builders.
- **`PeerChatEventuallyTerminates`** & **`EventuallyReadyToMerge`** *(liveness)* — Peer chat always ends (resolved or escalated), and under fair gate runs a PR eventually becomes ready to merge.

### MilestoneHandoff (`35` distinct states)
- **`TypeOK` & `NoDeadlock`** — Every milestone handoff attempt reaches a settled end state with `.launch.lock` released.
- **`GovernorCheckedBeforeLaunch`** — Under default flags (no `--skip-governor`), no `hc` terminal starts without first passing `governor.ts --check`.
- **`NamedPersonalBlocksSpecPr`** & **`CwdOnlyPersonalBlocksSpecPr`** — Personal workspaces with `gitAllowed: false` never launch `spec-pr`, whether selected by `--workspace` or `--cwd`.
- **`NoOrphanedKeepTerminal`** — When `first_message.sent === false`, `next-milestone.ts` kills and removes its `--outlive-parent --keep` terminal before exiting `2`. The model does not read the code: `::NextMilestoneCleansUpUndeliveredLaunch` checks the same rule on the real script, also when fields it never reads drift.
- **`AtMostOneLiveOrchestrator`** — At most one live `hc` orchestrator runs for the same milestone at any time.
- **`GovernorRespectsMaxLanes`** — `governor.ts --check` enforces `governor.json`'s `maxConcurrentLanes` under `.launch.lock` with no TOCTOU gap.

### SpecReviewLifecycle (`19` distinct states)
- **`TypeOK` & `NoDeadlock`** — Every review path (including blocked → answer → resume) completes without deadlocking.
- **`RoundBoundRespected`** — Review never launches past `MAX_ROUNDS` (4 in code, bounded to 2 here).
- **`NoDuplicateReportOverwrite`** — A completed round's `round-<n>.md` is never overwritten.
- **`NoLeakOnPassOrFindings`** & **`NoLeakOnDeliveryOrRunError`** — Normal completions, prompt-delivery failures, errors, and timeouts clean up their `hc` terminal. `::SpecReviewCleansUpUndeliveredReviewer` checks the delivery-failure cleanup on the real script.
- **`AtMostOneLiveReviewer`** — At most one `spec-reviewer` terminal is live per PR across all rounds.
- **`NoUnreapedFinishedOnExit`** & **`FinishedReviewerEventuallyReaped`** *(temporal property under resume fairness)* — Once a blocked reviewer is answered via `hc send` and finishes writing its report, re-running `--round <n>` reaps the terminal and parses its report (`term[r] = "finished"` is transient only until resumed, replacing the pre-fix unresumable leak check at `90bf5c5`).
- **`NoStaleBlockedQuestion`** — Moving the review lane out of `blocked` clears the `NEEDS YOU` question atomically.
- **`NoBlockedRetryNameCollision`** — Retrying `--round <n>` after exit `3` resumes the live terminal instead of failing on duplicate `hc --name`.

### Real JS Parser Checks (`check-parsers.ts`, 29/29)
- **`HcNameFormatValid`**, **`CleanReviewReportPasses`**, **`NoFalsePassOnLabeledP0P1Severity`**, **`NoFalsePassOnPipeLessGfmTable`**, **`RangeNotationNeverCountsAsCoverage`**, **`SlugifyBoundedAndNonEmpty`**, **`CheckReadyGateMatrixMatchesSkill`**, **`CarryGateRequiresPriorPassAndReason`**, **`ClampPlaywrightWorkersUnderConcurrency`**, **`NeedsYouSurfacesBlockedHcAndLanesWithoutDupes`**.
- State paths: **`UpdateStateFileRejectsEmptyStatePath`**, **`NullStatePathFallsBackAsBefore`**, **`RegistryWorkspacesIgnoresNonObject`**.
- `hc` JSON contract: **`HcJsonContractFixtures`**, **`HcStatusFromDecodedPayloads`**, **`HcParseFallsBackOnBadOutput`**, **`HcLsForChecksOnlyReadFields`**, **`HcReplyReadersMatchOldReads`**.
- `hc ls` call sites, end to end (`check-hc-call-sites.ts`): **`GovernorFailsClosedOnUnusableHcPayload`**, **`GovernorEnforceNeverPausesForHc`**, **`DuplicateGuardRefusesOnHcDecodeFailure`**, **`ReconcileSkipsOnUndecodableHcLs`**, **`SpecReviewKeepsReadableReviewers`**, **`FleetViewTuiSkipsUnreadableHcEntries`**.
- `hc run` / `hc get` / `hc wait` call sites, end to end (`check-hc-reply-sites.ts`): **`NextMilestoneCleansUpUndeliveredLaunch`**, **`NextMilestoneRunReadsOnlyItsFields`**, **`SpecReviewCleansUpUndeliveredReviewer`**, **`SpecReviewProgressReadsOnlyItsFields`**, **`FleetViewTuiReadsOnlyStatusFromHcGet`**.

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

- **Bounds:** `StateStore` checks 3 concurrent writers (`spec-ready`, `set-lane`, `answer`) over 1 existing question, 1 new gate, and 1 lane. `MilestoneHandoff` checks up to 2 invocations (`MaxLanes = 1`) and 3 workspace modes. `SpecReviewLifecycle` bounds `MAX_ROUNDS` to 2 (code uses 4) for 1 PR with weak fairness on the caller resuming a finished blocked round per `spec-pr/SKILL.md` "3. Review rounds" (exit code 3). `check-parsers.ts` checks a finite generated grammar.
- **Assumptions:** POSIX `mkdirSync` lock creation and `fs.renameSync` on the same filesystem are atomic; `hc ls --json` reflects terminals started before `.launch.lock` is released; `--keep` terminals stay live until `hc kill` + `hc rm`.
- **Not covered by this skill:** `.claude/hooks/secret-and-safety-guard.ts` (covered by `/verify-safety-guard`), live `hc` daemon internals, remote `--on <machine>` SSH failures, `herdr-app` GUI docking, and `fleet-view-tui.ts` ANSI rendering.
