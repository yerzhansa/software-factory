---- MODULE MilestoneHandoff ----
\* Models fleet/next-milestone.ts (matchWorkspaceByPath, findExistingLiveMilestoneTerminal, main) and
\* fleet/governor.ts (getLiveHcAgentCount + its critical check) + fleet/governor.json (limits.maxConcurrentLanes).
\*
\* Exact code mapping:
\*   - matchWorkspaceByPath() + ws?.gitAllowed === false: next-milestone.ts matchWorkspaceByPath + main() spec-pr check
\*     (blocks spec-pr on gitAllowed:false folders for BOTH --workspace AND --cwd only)
\*   - withFileLock(LAUNCH_LOCK, ...) in next-milestone.ts main() serializes:
\*       1) checkGovernorResult() -> governor.ts --check (checks RAM, disk, AND liveAgents < maxConcurrentLanes)
\*       2) findExistingLiveMilestoneTerminal(slug) (blocks duplicate milestone launch)
\*       3) hcRun(["run", "--bg", "--outlive-parent", "--no-parent", "--keep", ...])
\*       4) first_message.sent === false -> cleanupTerminal(address) + exit 2 (main(), inside the launch lock)

EXTENDS FiniteSets, Naturals

Invocations == {1, 2}
MaxLanes == 1  \* Bound representing governor.json limits.maxConcurrentLanes full at 1 live lane

VARIABLES
  wsMode,      \* "code" | "personal_named" | "personal_cwd_only"
  launchLock,  \* 0 (free) | 1 | 2  (fleet/.launch.lock)
  pc,          \* [Invocations -> {"idle", "blocked_ws", "gov_ok", "rejected", "delivered", "delivery_failed", "failed", "launched"}]
  term,        \* [Invocations -> {"none", "live", "stopped"}]
  govChecked   \* [Invocations -> BOOLEAN]

vars == <<wsMode, launchLock, pc, term, govChecked>>

LiveCount == Cardinality({ i \in Invocations : term[i] = "live" })

Init ==
  /\ wsMode \in {"code", "personal_named", "personal_cwd_only"}
  /\ launchLock = 0
  /\ pc = [i \in Invocations |-> "idle"]
  /\ term = [i \in Invocations |-> "none"]
  /\ govChecked = [i \in Invocations |-> FALSE]

CanStart(i) ==
  /\ pc[i] = "idle"
  /\ (wsMode = "code" \/ i = 1)
  /\ (i = 1 \/ pc[1] /= "idle")

\* fleet/next-milestone.ts matchWorkspaceByPath + main() spec-pr check — blocks spec-pr on gitAllowed:false for BOTH --workspace and --cwd
WorkspaceGuardBlocks(i) ==
  /\ CanStart(i)
  /\ wsMode \in {"personal_named", "personal_cwd_only"}
  /\ pc' = [pc EXCEPT ![i] = "blocked_ws"]
  /\ UNCHANGED <<wsMode, launchLock, term, govChecked>>

\* fleet/next-milestone.ts checkGovernorResult() -> governor.ts --check — rejects on RAM/disk pressure, liveAgents >= maxConcurrentLanes, or an unusable hc ls reply
GovernorRejects(i) ==
  /\ CanStart(i)
  /\ wsMode = "code"
  /\ launchLock = 0
  /\ pc' = [pc EXCEPT ![i] = "rejected"]
  /\ UNCHANGED <<wsMode, launchLock, term, govChecked>>

\* fleet/next-milestone.ts checkGovernorResult() -> governor.ts --check — acquires .launch.lock and passes only when LiveCount < MaxLanes
GovernorPasses(i) ==
  /\ CanStart(i)
  /\ wsMode = "code"
  /\ launchLock = 0
  /\ LiveCount < MaxLanes
  /\ launchLock' = i
  /\ pc' = [pc EXCEPT ![i] = "gov_ok"]
  /\ govChecked' = [govChecked EXCEPT ![i] = TRUE]
  /\ UNCHANGED <<wsMode, term>>

\* fleet/next-milestone.ts findExistingLiveMilestoneTerminal() in main() — rejects if another live terminal already owns this milestone
DuplicateGuardRejects(i) ==
  /\ pc[i] = "gov_ok"
  /\ launchLock = i
  /\ LiveCount >= 1
  /\ launchLock' = 0
  /\ pc' = [pc EXCEPT ![i] = "rejected"]
  /\ UNCHANGED <<wsMode, term, govChecked>>

\* fleet/next-milestone.ts main() launch — hc run --outlive-parent --keep succeeds & delivers prompt, releases .launch.lock
HcLaunchDelivered(i) ==
  /\ pc[i] = "gov_ok"
  /\ launchLock = i
  /\ LiveCount = 0
  /\ launchLock' = 0
  /\ pc' = [pc EXCEPT ![i] = "delivered"]
  /\ term' = [term EXCEPT ![i] = "live"]
  /\ UNCHANGED <<wsMode, govChecked>>

\* fleet/next-milestone.ts main() launch — hc run starts --keep terminal, but first_message.sent === false (still holds .launch.lock)
HcLaunchPromptFailed(i) ==
  /\ pc[i] = "gov_ok"
  /\ launchLock = i
  /\ LiveCount = 0
  /\ pc' = [pc EXCEPT ![i] = "delivery_failed"]
  /\ term' = [term EXCEPT ![i] = "live"]
  /\ UNCHANGED <<wsMode, launchLock, govChecked>>

\* fleet/next-milestone.ts main() + cleanupTerminal() — cleanupTerminal(address) kills+removes --keep terminal, releases .launch.lock, exits 2
CleanupAndExitOnDeliveryFail(i) ==
  /\ pc[i] = "delivery_failed"
  /\ launchLock = i
  /\ launchLock' = 0
  /\ pc' = [pc EXCEPT ![i] = "failed"]
  /\ term' = [term EXCEPT ![i] = "none"]
  /\ UNCHANGED <<wsMode, govChecked>>

\* fleet/next-milestone.ts main() after the launch lock — docks in Herdr.app, atomically updates state.json, exits 0
FinishLaunch(i) ==
  /\ pc[i] = "delivered"
  /\ pc' = [pc EXCEPT ![i] = "launched"]
  /\ UNCHANGED <<wsMode, launchLock, term, govChecked>>

\* Launched orchestrator completes its milestone and exits.
OrchestratorFinishes(i) ==
  /\ pc[i] = "launched"
  /\ term[i] = "live"
  /\ term' = [term EXCEPT ![i] = "stopped"]
  /\ UNCHANGED <<wsMode, launchLock, pc, govChecked>>

Done ==
  /\ launchLock = 0
  /\ pc[1] \in {"blocked_ws", "rejected", "failed", "launched"}
  /\ (pc[1] = "launched" => term[1] = "stopped")
  /\ pc[2] \in {"idle", "blocked_ws", "rejected", "failed", "launched"}
  /\ (pc[2] = "launched" => term[2] = "stopped")
  /\ UNCHANGED vars

Next ==
  \/ \E i \in Invocations :
       \/ WorkspaceGuardBlocks(i)
       \/ GovernorRejects(i)
       \/ GovernorPasses(i)
       \/ DuplicateGuardRejects(i)
       \/ HcLaunchDelivered(i)
       \/ HcLaunchPromptFailed(i)
       \/ CleanupAndExitOnDeliveryFail(i)
       \/ FinishLaunch(i)
       \/ OrchestratorFinishes(i)
  \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ wsMode \in {"code", "personal_named", "personal_cwd_only"}
  /\ launchLock \in {0, 1, 2}
  /\ pc \in [Invocations -> {"idle", "blocked_ws", "gov_ok", "rejected", "delivered", "delivery_failed", "failed", "launched"}]
  /\ term \in [Invocations -> {"none", "live", "stopped"}]
  /\ govChecked \in [Invocations -> BOOLEAN]

GovernorCheckedBeforeLaunch ==
  \A i \in Invocations : term[i] /= "none" => govChecked[i] = TRUE

NamedPersonalBlocksSpecPr ==
  (wsMode = "personal_named") => \A i \in Invocations : term[i] = "none"

CwdOnlyPersonalBlocksSpecPr ==
  (wsMode = "personal_cwd_only") => \A i \in Invocations : term[i] = "none"

NoOrphanedKeepTerminal ==
  \A i \in Invocations : pc[i] = "failed" => term[i] /= "live"

AtMostOneLiveOrchestrator ==
  LiveCount <= 1

GovernorRespectsMaxLanes ==
  \A i \in Invocations : (pc[i] = "gov_ok") => (LiveCount < MaxLanes)

====
