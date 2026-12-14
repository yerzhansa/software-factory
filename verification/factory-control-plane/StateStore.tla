---- MODULE StateStore ----
EXTENDS Naturals

\* Models concurrent LOCKED read-modify-write updates to fleet/state.json across:
\*   - fleet/spec-review.mjs ready -> setQuestion -> updateStateFile (fleet/state.mjs:57-120)
\*   - fleet/state.mjs set-lane -> updateStateFile (fleet/state.mjs:57-120, 165-182)
\*   - fleet/state.mjs answer -> updateStateFile (fleet/state.mjs:57-120, 200-210)
\*
\* Both scripts share `updateStateFile()` in fleet/state.mjs, which acquires an
\* exclusive POSIX mkdir lock (`${STATE_PATH}.lock`) before fs.readFileSync and
\* releases it only after atomic temp-file write + fs.renameSync.

VARIABLES
  lockOwner,      \* "none" | "spec" | "lane" | "ans"  (${STATE_PATH}.lock)
  diskQ1,         \* TRUE initially: existing open question ("q1") in fleet/state.json
  diskAnswered,   \* 0 | 1: state.answeredCount on disk
  diskQ2,         \* FALSE initially: human gate ("spec-1508") to be posted by spec-review.mjs ready
  diskLane,       \* "none" | "running": lane "part-a" on disk
  specPc,         \* "idle" | "read" | "done"  (fleet/spec-review.mjs ready)
  specSnap,       \* [q1: BOOLEAN, ans: 0..1, lane: {"none", "running"}]
  lanePc,         \* "idle" | "read" | "done"  (fleet/state.mjs set-lane)
  laneSnap,       \* [q1: BOOLEAN, ans: 0..1, q2: BOOLEAN]
  ansPc,          \* "idle" | "read" | "done"  (fleet/state.mjs answer --id q1)
  ansSnap         \* [q2: BOOLEAN, lane: {"none", "running"}]

vars == <<lockOwner, diskQ1, diskAnswered, diskQ2, diskLane, specPc, specSnap, lanePc, laneSnap, ansPc, ansSnap>>

Init ==
  /\ lockOwner = "none"
  /\ diskQ1 = TRUE
  /\ diskAnswered = 0
  /\ diskQ2 = FALSE
  /\ diskLane = "none"
  /\ specPc = "idle"
  /\ specSnap = [q1 |-> TRUE, ans |-> 0, lane |-> "none"]
  /\ lanePc = "idle"
  /\ laneSnap = [q1 |-> TRUE, ans |-> 0, q2 |-> FALSE]
  /\ ansPc = "idle"
  /\ ansSnap = [q2 |-> FALSE, lane |-> "none"]

\* fleet/state.mjs:57-88,111-114 (called by spec-review.mjs:131-135) — acquire lock + readStateUnlocked
SpecReadyRead ==
  /\ lockOwner = "none"
  /\ specPc = "idle"
  /\ lockOwner' = "spec"
  /\ specPc' = "read"
  /\ specSnap' = [q1 |-> diskQ1, ans |-> diskAnswered, lane |-> diskLane]
  /\ UNCHANGED <<diskQ1, diskAnswered, diskQ2, diskLane, lanePc, laneSnap, ansPc, ansSnap>>

\* fleet/state.mjs:103-118 — atomic temp write + renameSync + release lock
SpecReadyWrite ==
  /\ lockOwner = "spec"
  /\ specPc = "read"
  /\ lockOwner' = "none"
  /\ specPc' = "done"
  /\ diskQ2' = TRUE
  /\ diskQ1' = specSnap.q1
  /\ diskAnswered' = specSnap.ans
  /\ diskLane' = specSnap.lane
  /\ UNCHANGED <<specSnap, lanePc, laneSnap, ansPc, ansSnap>>

\* fleet/state.mjs:57-88,111-114 (set-lane) — acquire lock + readStateUnlocked
LaneSetRead ==
  /\ lockOwner = "none"
  /\ lanePc = "idle"
  /\ lockOwner' = "lane"
  /\ lanePc' = "read"
  /\ laneSnap' = [q1 |-> diskQ1, ans |-> diskAnswered, q2 |-> diskQ2]
  /\ UNCHANGED <<diskQ1, diskAnswered, diskQ2, diskLane, specPc, specSnap, ansPc, ansSnap>>

\* fleet/state.mjs:103-118,165-182 — atomic temp write + renameSync + release lock
LaneSetWrite ==
  /\ lockOwner = "lane"
  /\ lanePc = "read"
  /\ lockOwner' = "none"
  /\ lanePc' = "done"
  /\ diskLane' = "running"
  /\ diskQ1' = laneSnap.q1
  /\ diskAnswered' = laneSnap.ans
  /\ diskQ2' = laneSnap.q2
  /\ UNCHANGED <<specPc, specSnap, laneSnap, ansPc, ansSnap>>

\* fleet/state.mjs:57-88,111-114 (answer --id q1) — acquire lock + readStateUnlocked
AnswerRead ==
  /\ lockOwner = "none"
  /\ ansPc = "idle"
  /\ lockOwner' = "ans"
  /\ ansPc' = "read"
  /\ ansSnap' = [q2 |-> diskQ2, lane |-> diskLane]
  /\ UNCHANGED <<diskQ1, diskAnswered, diskQ2, diskLane, specPc, specSnap, lanePc, laneSnap>>

\* fleet/state.mjs:103-118,200-210 — atomic temp write + renameSync + release lock
AnswerWrite ==
  /\ lockOwner = "ans"
  /\ ansPc = "read"
  /\ lockOwner' = "none"
  /\ ansPc' = "done"
  /\ diskQ1' = FALSE
  /\ diskAnswered' = 1
  /\ diskQ2' = ansSnap.q2
  /\ diskLane' = ansSnap.lane
  /\ UNCHANGED <<specPc, specSnap, lanePc, laneSnap, ansSnap>>

Done ==
  /\ specPc = "done"
  /\ lanePc = "done"
  /\ ansPc = "done"
  /\ lockOwner = "none"
  /\ UNCHANGED vars

Next ==
  \/ SpecReadyRead
  \/ SpecReadyWrite
  \/ LaneSetRead
  \/ LaneSetWrite
  \/ AnswerRead
  \/ AnswerWrite
  \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ lockOwner \in {"none", "spec", "lane", "ans"}
  /\ diskQ1 \in BOOLEAN
  /\ diskAnswered \in 0..1
  /\ diskQ2 \in BOOLEAN
  /\ diskLane \in {"none", "running"}
  /\ specPc \in {"idle", "read", "done"}
  /\ lanePc \in {"idle", "read", "done"}
  /\ ansPc \in {"idle", "read", "done"}

NoLostHumanGate ==
  (specPc = "done") => diskQ2

NoLostLaneUpdate ==
  (lanePc = "done") => (diskLane = "running")

AnsweredQuestionNeverResurrects ==
  (ansPc = "done") => ~diskQ1

AnsweredCountMonotonic ==
  (ansPc = "done") => (diskAnswered = 1)

====
