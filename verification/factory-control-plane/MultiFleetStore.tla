---- MODULE MultiFleetStore ----
EXTENDS Naturals

\* Models concurrent multi-fleet state updates + live `hc ls` lane reconciliation + `reconcile-questions`
\* in fleet/state.ts & fleet/questions.ts:
\*   - Fleet f1 (~/.fleet/fleets/f1.json) and Fleet f2 (~/.fleet/fleets/f2.json) have independent per-fleet locks.
\*   - A lane launcher sets f1's lane L1 to "running" (recording startedAt timestamp) after launching hc terminal t1.
\*   - A lane reconciler acquires f1's lock BEFORE snapshotting `hc ls` (timestamp fence) so it never marks a
\*     live lane stale and always cleans up exited lanes.
\*   - A structured question on f1 has two `doneWhen` conditions (qCond1, qCond2 in {"unmet", "unknown", "met"}).
\*     `reconcile-questions` evaluates conditions OUTSIDE lockF1 (recording snapshot version qrVer and qrAllMet),
\*     then commits INSIDE lockF1 ONLY when every condition evaluated "met" AND the topic version still matches
\*     (protecting against a concurrent `ask --topic` replacing the question while `gh` was running).

VARIABLES
  clock,          \* 0..3 monotonic logical clock for start/exit ordering
  lockF1,         \* "none" | "launch" | "reconcile" | "f1_ask"
  lockF2,         \* "none" | "f2_lane"
  hcT1Live,       \* BOOLEAN: whether hc terminal t1 (for f1 lane L1) is currently live
  f1Lane,         \* "none" | "running" | "stale"
  f1LaneTs,       \* 0..3: updatedAt timestamp of f1Lane
  f1QState,       \* "none" | "open" | "auto_answered": structured question lifecycle on f1
  f1QVer,         \* 0..2: version bumped on ask and concurrent topic replace
  qCond1,         \* "unmet" | "unknown" | "met": doneWhen[1] status
  qCond2,         \* "unmet" | "unknown" | "met": doneWhen[2] status
  qrPc,           \* "idle" | "eval": reconcile-questions phase (eval runs outside lockF1)
  qrVer,          \* 0..2: question version observed when reconcile-questions started evaluating
  qrAllMet,       \* BOOLEAN: whether every doneWhen condition evaluated "met"
  f2Lane,         \* "none" | "running"
  launchPc,       \* "idle" | "spawned" | "done"
  recPc,          \* "idle" | "locked_snap" | "done"
  recSawLive,     \* BOOLEAN: whether lane reconciler observed hcT1Live inside lock
  recSnapTs       \* 0..3: clock when lane reconciler took its hc snapshot

laneVars == <<clock, lockF2, hcT1Live, f1Lane, f1LaneTs, f2Lane, launchPc, recPc, recSawLive, recSnapTs>>
qVars    == <<f1QState, f1QVer, qCond1, qCond2, qrPc, qrVer, qrAllMet>>
vars     == <<clock, lockF1, lockF2, hcT1Live, f1Lane, f1LaneTs, f1QState, f1QVer, qCond1, qCond2, qrPc, qrVer, qrAllMet, f2Lane, launchPc, recPc, recSawLive, recSnapTs>>

Init ==
  /\ clock = 0
  /\ lockF1 = "none"
  /\ lockF2 = "none"
  /\ hcT1Live = FALSE
  /\ f1Lane = "none"
  /\ f1LaneTs = 0
  /\ f1QState = "none"
  /\ f1QVer = 0
  /\ qCond1 = "unmet"
  /\ qCond2 = "unmet"
  /\ qrPc = "idle"
  /\ qrVer = 0
  /\ qrAllMet = FALSE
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
  /\ UNCHANGED <<lockF1, lockF2, f1Lane, f1LaneTs, f2Lane, recPc, recSawLive, recSnapTs, qVars>>

\* Step 2: acquire f1 lock, record f1Lane = "running" with current clock, release lock
LaunchRecordState ==
  /\ launchPc = "spawned"
  /\ lockF1 = "none"
  /\ f1Lane' = "running"
  /\ f1LaneTs' = clock
  /\ launchPc' = "done"
  /\ UNCHANGED <<clock, lockF1, lockF2, hcT1Live, f2Lane, recPc, recSawLive, recSnapTs, qVars>>

\* Terminal t1 exits on its own (or crashes) after being recorded
HcT1Exit ==
  /\ hcT1Live = TRUE
  /\ launchPc = "done"
  /\ clock < 3
  /\ hcT1Live' = FALSE
  /\ clock' = clock + 1
  /\ UNCHANGED <<lockF1, lockF2, f1Lane, f1LaneTs, f2Lane, launchPc, recPc, recSawLive, recSnapTs, qVars>>

\* Concurrent structured question posted to f1 (serialized by lockF1, never overwrites f1Lane)
F1AskQuestion ==
  /\ lockF1 = "none"
  /\ f1QState = "none"
  /\ f1QState' = "open"
  /\ f1QVer' = 1
  /\ qCond1' = "unmet"
  /\ qCond2' = "unmet"
  /\ UNCHANGED <<lockF1, laneVars, qrPc, qrVer, qrAllMet>>

\* External world / gh outcomes for doneWhen[1] and doneWhen[2] while question is open
QCond1Change ==
  /\ f1QState = "open"
  /\ \/ (qCond1 = "unmet" /\ qCond1' \in {"unknown", "met"})
     \/ (qCond1 = "unknown" /\ qCond1' = "met")
  /\ UNCHANGED <<lockF1, laneVars, f1QState, f1QVer, qCond2, qrPc, qrVer, qrAllMet>>

QCond2Change ==
  /\ f1QState = "open"
  /\ \/ (qCond2 = "unmet" /\ qCond2' \in {"unknown", "met"})
     \/ (qCond2 = "unknown" /\ qCond2' = "met")
  /\ UNCHANGED <<lockF1, laneVars, f1QState, f1QVer, qCond1, qrPc, qrVer, qrAllMet>>

\* Concurrent `ask --topic` replaces the open question with new unmet conditions and bumps version
F1ReplaceTopic ==
  /\ lockF1 = "none"
  /\ f1QState = "open"
  /\ f1QVer = 1
  /\ f1QVer' = 2
  /\ qCond1' = "unmet"
  /\ qCond2' = "unmet"
  /\ UNCHANGED <<lockF1, laneVars, f1QState, qrPc, qrVer, qrAllMet>>

\* reconcile-questions Step 1 (outside lockF1): evaluate both doneWhen conditions and record snapshot version
ReconcileQuestionEval ==
  /\ f1QState = "open"
  /\ qrPc = "idle"
  /\ qrPc' = "eval"
  /\ qrVer' = f1QVer
  /\ qrAllMet' = (qCond1 = "met" /\ qCond2 = "met")
  /\ UNCHANGED <<lockF1, laneVars, f1QState, f1QVer, qCond1, qCond2>>

\* reconcile-questions Step 2 (inside lockF1): auto-answer ONLY when all conditions were met AND topic version still matches
ReconcileQuestionCommit ==
  /\ qrPc = "eval"
  /\ lockF1 = "none"
  /\ f1QState' = IF (f1QState = "open" /\ qrAllMet /\ qrVer = f1QVer) THEN "auto_answered" ELSE f1QState
  /\ qrPc' = "idle"
  /\ qrVer' = 0
  /\ qrAllMet' = FALSE
  /\ UNCHANGED <<lockF1, laneVars, f1QVer, qCond1, qCond2>>

\* Concurrent write to independent Fleet f2 (uses lockF2 — NEVER touches f1!)
F2SetLane ==
  /\ lockF2 = "none"
  /\ f2Lane = "none"
  /\ f2Lane' = "running"
  /\ UNCHANGED <<clock, lockF1, lockF2, hcT1Live, f1Lane, f1LaneTs, launchPc, recPc, recSawLive, recSnapTs, qVars>>

\* Lane Reconciler Step 1: acquire lockF1 FIRST, then snapshot live hc terminals
ReconcileAcquireAndSnap ==
  /\ recPc = "idle"
  /\ lockF1 = "none"
  /\ lockF1' = "reconcile"
  /\ recPc' = "locked_snap"
  /\ recSawLive' = hcT1Live
  /\ recSnapTs' = clock
  /\ UNCHANGED <<clock, lockF2, hcT1Live, f1Lane, f1LaneTs, f2Lane, launchPc, qVars>>

\* Lane Reconciler Step 2: if f1Lane is "running" and snapshot saw t1 dead (and updatedAt <= snapTs), mark stale & release lock
ReconcileCommit ==
  /\ recPc = "locked_snap"
  /\ lockF1 = "reconcile"
  /\ lockF1' = "none"
  /\ recPc' = "done"
  /\ f1Lane' = IF (f1Lane = "running" /\ ~recSawLive /\ f1LaneTs <= recSnapTs) THEN "stale" ELSE f1Lane
  /\ UNCHANGED <<clock, lockF2, hcT1Live, f1LaneTs, f2Lane, launchPc, recSawLive, recSnapTs, qVars>>

\* Allow lane reconciler to re-run after t1 exits so eventual cleanup is checked
ReconcileReset ==
  /\ recPc = "done"
  /\ lockF1 = "none"
  /\ f1Lane = "running"
  /\ ~hcT1Live
  /\ recPc' = "idle"
  /\ UNCHANGED <<clock, lockF1, lockF2, hcT1Live, f1Lane, f1LaneTs, f2Lane, launchPc, recSawLive, recSnapTs, qVars>>

Done ==
  /\ launchPc = "done"
  /\ f1QState = "auto_answered"
  /\ qrPc = "idle"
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
  \/ QCond1Change
  \/ QCond2Change
  \/ F1ReplaceTopic
  \/ ReconcileQuestionEval
  \/ ReconcileQuestionCommit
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
  /\ f1QState \in {"none", "open", "auto_answered"}
  /\ f1QVer \in 0..2
  /\ qCond1 \in {"unmet", "unknown", "met"}
  /\ qCond2 \in {"unmet", "unknown", "met"}
  /\ qrPc \in {"idle", "eval"}
  /\ qrVer \in 0..2
  /\ qrAllMet \in BOOLEAN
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

\* SAFETY 4: A question is NEVER auto-answered unless EVERY doneWhen condition evaluated true ("met")
NoPrematureAutoAnswer ==
  (f1QState = "auto_answered") => (qCond1 = "met" /\ qCond2 = "met")

\* LIVENESS: Any dead lane recorded as running is eventually reconciled to stale
DeadLaneEventuallyReconciled ==
  []((f1Lane = "running" /\ ~hcT1Live) => <>(f1Lane = "stale"))

====
