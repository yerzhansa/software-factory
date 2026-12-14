---- MODULE SlotLock ----
EXTENDS Naturals, FiniteSets

\* Models fleet/slot-lock.mjs: atomic heavy-run slot pool (MAX_SLOTS = 2) shared by 3 workers.
\* Uses ONE exclusive POSIX mkdir mutex (slots.lock) protecting the slots.json lease table
\* with unique lease tokens + live-PID liveness checks (`process.kill(pid, 0)`).
\*
\* Prevents the classic stale-PID double-delete race where two waiters both see a crashed
\* slot holder and the second waiter deletes the first waiter's brand-new live slot.

Workers == {"w1", "w2", "w3"}
Slots == {1, 2}

VARIABLES
  mutex,          \* "none" | Workers (exclusive slots.lock)
  slotHolder,     \* [Slots -> {"none"} \cup Workers]  (persisted in slots.json)
  slotToken,      \* [Slots -> 0..6]                   (unique monotonic lease token)
  nextToken,      \* 1..6                              (token counter inside slots.json)
  workerState,    \* [Workers -> {"waiting", "holding", "done", "crashed"}]
  workerSlot,     \* [Workers -> 0..2]                 (0 = none)
  workerToken     \* [Workers -> 0..6]

vars == <<mutex, slotHolder, slotToken, nextToken, workerState, workerSlot, workerToken>>

Init ==
  /\ mutex = "none"
  /\ slotHolder = [s \in Slots |-> "none"]
  /\ slotToken = [s \in Slots |-> 0]
  /\ nextToken = 1
  /\ workerState = [w \in Workers |-> "waiting"]
  /\ workerSlot = [w \in Workers |-> 0]
  /\ workerToken = [w \in Workers |-> 0]

\* Acquire a free slot OR atomically reclaim a slot whose holder has crashed (inside exclusive mutex)
AcquireSlot(w, s) ==
  /\ mutex = "none"
  /\ workerState[w] = "waiting"
  /\ nextToken <= 5
  /\ \/ slotHolder[s] = "none"
     \/ (slotHolder[s] \in Workers /\ workerState[slotHolder[s]] = "crashed")
  /\ slotHolder' = [slotHolder EXCEPT ![s] = w]
  /\ slotToken' = [slotToken EXCEPT ![s] = nextToken]
  /\ nextToken' = nextToken + 1
  /\ workerState' = [workerState EXCEPT ![w] = "holding"]
  /\ workerSlot' = [workerSlot EXCEPT ![w] = s]
  /\ workerToken' = [workerToken EXCEPT ![w] = nextToken]
  /\ UNCHANGED mutex

\* Normal release: inside mutex, only clears the slot if BOTH holder and unique token match
ReleaseSlot(w) ==
  /\ mutex = "none"
  /\ workerState[w] = "holding"
  /\ LET s == workerSlot[w] IN
       /\ s \in Slots
       /\ slotHolder' = IF (slotHolder[s] = w /\ slotToken[s] = workerToken[w])
                        THEN [slotHolder EXCEPT ![s] = "none"]
                        ELSE slotHolder
       /\ slotToken' = IF (slotHolder[s] = w /\ slotToken[s] = workerToken[w])
                       THEN [slotToken EXCEPT ![s] = 0]
                       ELSE slotToken
  /\ workerState' = [workerState EXCEPT ![w] = "done"]
  /\ workerSlot' = [workerSlot EXCEPT ![w] = 0]
  /\ workerToken' = [workerToken EXCEPT ![w] = 0]
  /\ UNCHANGED <<mutex, nextToken>>

\* Crash (SIGKILL) while holding a slot — leaves stale entry in slots.json!
\* Allow at most 1 worker crash so live waiters must still make progress.
CrashHolder(w) ==
  /\ workerState[w] = "holding"
  /\ Cardinality({x \in Workers : workerState[x] = "crashed"}) = 0
  /\ workerState' = [workerState EXCEPT ![w] = "crashed"]
  /\ UNCHANGED <<mutex, slotHolder, slotToken, nextToken, workerSlot, workerToken>>

Done ==
  /\ \A w \in Workers : workerState[w] \in {"done", "crashed"}
  /\ UNCHANGED vars

Next ==
  \/ \E w \in Workers, s \in Slots : AcquireSlot(w, s)
  \/ \E w \in Workers : ReleaseSlot(w)
  \/ \E w \in Workers : CrashHolder(w)
  \/ Done

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ \A w \in Workers : WF_vars(ReleaseSlot(w))
  /\ \A w \in Workers, s \in Slots : WF_vars(AcquireSlot(w, s))

TypeOK ==
  /\ mutex \in ({"none"} \cup Workers)
  /\ slotHolder \in [Slots -> ({"none"} \cup Workers)]
  /\ slotToken \in [Slots -> 0..6]
  /\ nextToken \in 1..6
  /\ workerState \in [Workers -> {"waiting", "holding", "done", "crashed"}]
  /\ workerSlot \in [Workers -> 0..2]
  /\ workerToken \in [Workers -> 0..6]

\* SAFETY 1: Never more than 2 live workers holding heavy slots simultaneously
BoundedConcurrency ==
  Cardinality({w \in Workers : workerState[w] = "holding"}) <= 2

\* SAFETY 2: Every live holding worker is STILL the recorded owner of its slot with matching token (no stealing!)
NoSlotStealing ==
  \A w \in Workers :
    (workerState[w] = "holding") =>
      /\ workerSlot[w] \in Slots
      /\ slotHolder[workerSlot[w]] = w
      /\ slotToken[workerSlot[w]] = workerToken[w]

\* SAFETY 3: Distinct live holders never share the same slot
DistinctLiveSlots ==
  \A w1, w2 \in Workers :
    (w1 /= w2 /\ workerState[w1] = "holding" /\ workerState[w2] = "holding") =>
      workerSlot[w1] /= workerSlot[w2]

\* LIVENESS: Even when a slot holder crashes with SIGKILL, every non-crashed worker eventually finishes!
AllLiveWorkersEventuallyFinish ==
  \A w \in Workers : <>(workerState[w] \in {"done", "crashed"})

====
