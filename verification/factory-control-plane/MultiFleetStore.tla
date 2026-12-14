---- MODULE MultiFleetStore ----
EXTENDS Naturals

\* Models concurrent multi-fleet state updates + live `hc ls` reconciliation in fleet/state.mjs:
\*   - Fleet f1 (~/.fleet/fleets/f1.json) and Fleet f2 (~/.fleet/fleets/f2.json) have independent per-fleet locks.
\*   - A lane launcher sets f1's lane L1 to "running" (recording startedAt timestamp) after launching hc terminal t1.
\*   - A reconciler checks live `hc ls` and cleans up stale "running" lanes on f1.
\*   - CRITICAL DESIGN RULE (caught by TLA+ before coding):
\*       If reconciler snapshots `hc ls` BEFORE acquiring f1's lock without timestamp fencing,
\*       a fresh lane started between the snapshot and lock acquisition would be falsely marked "stale"!
\*       By acquiring f1's lock BEFORE taking the live `hc ls` snapshot (or fencing updatedAt < snapshotAt),
\*       reconcile NEVER marks a live lane stale and ALWAYS cleans up exited lanes.

VARIABLES
  clock,          \* 0..3 monotonic logical clock for start/exit ordering
  lockF1,         \* "none" | "launch" | "reconcile" | "f1_ask"
  lockF2,         \* "none" | "f2_lane"
  hcT1Live,       \* BOOLEAN: whether hc terminal t1 (for f1 lane L1) is currently live
  f1Lane,         \* "none" | "running" | "stale"
  f1LaneTs,       \* 0..3: updatedAt timestamp of f1Lane
  f1Question,     \* BOOLEAN: open human question on f1
  f2Lane,         \* "none" | "running"
  launchPc,       \* "idle" | "spawned" | "done"
  recPc,          \* "idle" | "locked_snap" | "done"
  recSawLive,     \* BOOLEAN: whether reconciler observed hcT1Live inside lock
  recSnapTs       \* 0..3: clock when reconciler took its hc snapshot

vars == <<clock, lockF1, lockF2, hcT1Live, f1Lane, f1LaneTs, f1Question, f2Lane, launchPc, recPc, recSawLive, recSnapTs>>

Init ==
  /\ clock = 0
  /\ lockF1 = "none"
  /\ lockF2 = "none"
  /\ hcT1Live = FALSE
  /\ f1Lane = "none"
  /\ f1LaneTs = 0
  /\ f1Question = FALSE
  /\ f2Lane = "none"
  /\ launchPc = "idle"
  /\ recPc = "idle"
  /\ recSawLive = FALSE
  /\ recSnapTs = 0

\* Step 1 of launching a lane on f1: hc run --bg spawns terminal t1
LaunchSpawnHc ==
  /\ launchPc = "idle"
  /\ clock < 3
  /\ hcT1Live' = TRUE
  /\ launchPc' = "spawned"
  /\ clock' = clock + 1
  /\ UNCHANGED <<lockF1, lockF2, f1Lane, f1LaneTs, f1Question, f2Lane, recPc, recSawLive, recSnapTs>>

\* Step 2: acquire f1 lock, record f1Lane = "running" with current clock, release lock
LaunchRecordState ==
  /\ launchPc = "spawned"
  /\ lockF1 = "none"
  /\ f1Lane' = "running"
  /\ f1LaneTs' = clock
  /\ launchPc' = "done"
  /\ UNCHANGED <<clock, lockF1, lockF2, hcT1Live, f1Question, f2Lane, recPc, recSawLive, recSnapTs>>

\* Terminal t1 exits on its own (or crashes) after being recorded
HcT1Exit ==
  /\ hcT1Live = TRUE
  /\ launchPc = "done"
  /\ clock < 3
  /\ hcT1Live' = FALSE
  /\ clock' = clock + 1
  /\ UNCHANGED <<lockF1, lockF2, f1Lane, f1LaneTs, f1Question, f2Lane, launchPc, recPc, recSawLive, recSnapTs>>

\* Concurrent question posted to f1 (serialized by lockF1, never overwrites f1Lane)
F1AskQuestion ==
  /\ lockF1 = "none"
  /\ ~f1Question
  /\ f1Question' = TRUE
  /\ UNCHANGED <<clock, lockF1, lockF2, hcT1Live, f1Lane, f1LaneTs, f2Lane, launchPc, recPc, recSawLive, recSnapTs>>

\* Concurrent write to independent Fleet f2 (uses lockF2 — NEVER touches f1!)
F2SetLane ==
  /\ lockF2 = "none"
  /\ f2Lane = "none"
  /\ f2Lane' = "running"
  /\ UNCHANGED <<clock, lockF1, lockF2, hcT1Live, f1Lane, f1LaneTs, f1Question, launchPc, recPc, recSawLive, recSnapTs>>

\* Reconciler Step 1: acquire lockF1 FIRST, then snapshot live hc terminals
ReconcileAcquireAndSnap ==
  /\ recPc = "idle"
  /\ lockF1 = "none"
  /\ lockF1' = "reconcile"
  /\ recPc' = "locked_snap"
  /\ recSawLive' = hcT1Live
  /\ recSnapTs' = clock
  /\ UNCHANGED <<clock, lockF2, hcT1Live, f1Lane, f1LaneTs, f1Question, f2Lane, launchPc>>

\* Reconciler Step 2: if f1Lane is "running" and snapshot saw t1 dead (and updatedAt <= snapTs), mark stale & release lock
ReconcileCommit ==
  /\ recPc = "locked_snap"
  /\ lockF1 = "reconcile"
  /\ lockF1' = "none"
  /\ recPc' = "done"
  /\ f1Lane' = IF (f1Lane = "running" /\ ~recSawLive /\ f1LaneTs <= recSnapTs) THEN "stale" ELSE f1Lane
  /\ UNCHANGED <<clock, lockF2, hcT1Live, f1LaneTs, f1Question, f2Lane, launchPc, recSawLive, recSnapTs>>

\* Allow reconciler to re-run after t1 exits so eventual cleanup is checked
ReconcileReset ==
  /\ recPc = "done"
  /\ lockF1 = "none"
  /\ f1Lane = "running"
  /\ ~hcT1Live
  /\ recPc' = "idle"
  /\ UNCHANGED <<clock, lockF1, lockF2, hcT1Live, f1Lane, f1LaneTs, f1Question, f2Lane, launchPc, recSawLive, recSnapTs>>

Done ==
  /\ launchPc = "done"
  /\ f1Question = TRUE
  /\ f2Lane = "running"
  /\ ~hcT1Live
  /\ f1Lane = "stale"
  /\ recPc = "done"
  /\ lockF1 = "none"
  /\ lockF2 = "none"
  /\ UNCHANGED vars

Next ==
  \/ LaunchSpawnHc
  \/ LaunchRecordState
  \/ HcT1Exit
  \/ F1AskQuestion
  \/ F2SetLane
  \/ ReconcileAcquireAndSnap
  \/ ReconcileCommit
  \/ ReconcileReset
  \/ Done

Spec == Init /\ [][Next]_vars /\ WF_vars(ReconcileAcquireAndSnap) /\ WF_vars(ReconcileCommit) /\ WF_vars(ReconcileReset)

TypeOK ==
  /\ clock \in 0..3
  /\ lockF1 \in {"none", "launch", "reconcile", "f1_ask"}
  /\ lockF2 \in {"none", "f2_lane"}
  /\ hcT1Live \in BOOLEAN
  /\ f1Lane \in {"none", "running", "stale"}
  /\ f1LaneTs \in 0..3
  /\ f1Question \in BOOLEAN
  /\ f2Lane \in {"none", "running"}
  /\ launchPc \in {"idle", "spawned", "done"}
  /\ recPc \in {"idle", "locked_snap", "done"}
  /\ recSawLive \in BOOLEAN
  /\ recSnapTs \in 0..3

\* SAFETY 1: A live hc terminal is NEVER falsely marked stale by reconcile
ReconcileNeverKillsLiveLane ==
  hcT1Live => (f1Lane /= "stale")

\* SAFETY 2: Cross-fleet isolation — f2 never interferes with f1 lock or state
IndependentFleetLocks ==
  (lockF2 = "none") \/ (lockF1 /= lockF2)

\* SAFETY 3: Reconcile only marks stale if a lane actually existed
StaleOnlyAfterRunning ==
  (f1Lane = "stale") => (launchPc = "done" /\ ~hcT1Live)

\* LIVENESS: Any dead lane recorded as running is eventually reconciled to stale
DeadLaneEventuallyReconciled ==
  []((f1Lane = "running" /\ ~hcT1Live) => <>(f1Lane = "stale"))

====
