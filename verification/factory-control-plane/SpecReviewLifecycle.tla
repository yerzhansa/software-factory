---- MODULE SpecReviewLifecycle ----
\* Models fixed fleet/spec-review.ts (findLiveReviewers, setLane, review) and .claude/skills/spec-pr/SKILL.md ("3. Review rounds")
\* across a bounded 2-round review loop (MAX_ROUNDS = 4 in code, bounded here to 2).
\*
\* Exact code mapping:
\*   - findLiveReviewers(target): review() cleans up any live reviewer from another round
\*   - sameRoundLive resume: re-attaches instead of spawning duplicate, accepts completed round-<r>.md
\*     written by the resumed terminal, reads report, cleans up terminal, clears blocked question (review(), sameRoundLive branch)
\*   - setLane(): clears any stale blocked question whenever status /= "blocked" (spec-review.ts setLane)
\*   - report-exists guard when NOT resuming a live same-round terminal (review(), report-exists check)
\*   - first_message.sent === false / error / timeout -> cleanupTerminal + fail(2) (review(), delivery check + wait loop)

EXTENDS FiniteSets, Naturals

Rounds == {1, 2}

VARIABLES
  script,          \* "idle" | "waiting" | "done_pass" | "done_findings" | "exited_blocked" | "failed"
  failKind,        \* "none" | "delivery_or_run" | "name_collision"
  round,           \* 0 | 1 | 2
  term,            \* [Rounds -> {"none", "working", "blocked", "finished"}]
  report,          \* [Rounds -> BOOLEAN]
  lane,            \* "none" | "verifying" | "blocked" | "running" | "done" | "failed"
  questionOpen,    \* BOOLEAN (NEEDS YOU blocked question in fleet/state.json)
  overwroteReport  \* BOOLEAN (TRUE only if a completed round-<r>.md was overwritten)

vars == <<script, failKind, round, term, report, lane, questionOpen, overwroteReport>>

Init ==
  /\ script = "idle"
  /\ failKind = "none"
  /\ round = 0
  /\ term = [r \in Rounds |-> "none"]
  /\ report = [r \in Rounds |-> FALSE]
  /\ lane = "none"
  /\ questionOpen = FALSE
  /\ overwroteReport = FALSE

\* Next legal round caller may invoke per the exit-code table in spec-pr/SKILL.md "3. Review rounds":
\*   - start round 1 from idle
\*   - retry same round after exit 2 (failed) or exit 3 (blocked, either before or after human answer)
\*   - advance to round + 1 after exit 10 (findings) or exit 3 (blocked)
EligibleFreshRound(r) ==
  /\ r \in Rounds
  /\ term[r] = "none"
  /\ ~report[r]  \* spec-review.ts review() report-exists check rejects when no live same-round terminal and report exists
  /\ \/ (script = "idle" /\ r = 1)
     \/ (script = "done_findings" /\ r = round + 1)
     \/ (script = "failed" /\ r = round)
     \/ (script = "exited_blocked" /\ r = round + 1)

\* spec-review.ts review() — cleans up any stale reviewer from other rounds, clears stale blocked question, starts round r
StartDelivered(r) ==
  /\ EligibleFreshRound(r)
  /\ script' = "waiting"
  /\ failKind' = "none"
  /\ round' = r
  /\ term' = [k \in Rounds |-> IF k = r THEN "working" ELSE "none"]
  /\ lane' = "verifying"
  /\ questionOpen' = FALSE
  /\ UNCHANGED <<report, overwroteReport>>

\* spec-review.ts review() — first_message.sent === false -> cleanupTerminal + clear blocked question + fail(2)
StartDeliveryFailed(r) ==
  /\ EligibleFreshRound(r)
  /\ script' = "failed"
  /\ failKind' = "delivery_or_run"
  /\ round' = r
  /\ term' = [k \in Rounds |-> "none"]
  /\ lane' = "failed"
  /\ questionOpen' = FALSE
  /\ UNCHANGED <<report, overwroteReport>>

\* spec-review.ts review() (sameRoundLive + status === "blocked") — re-running --round r while still blocked re-attaches without name collision, exits 3
ResumeStillBlocked(r) ==
  /\ r \in Rounds
  /\ script = "exited_blocked"
  /\ r = round
  /\ term[r] = "blocked"
  /\ script' = "exited_blocked"
  /\ failKind' = "none"
  /\ term' = [k \in Rounds |-> IF k = r THEN "blocked" ELSE "none"]
  /\ lane' = "blocked"
  /\ questionOpen' = TRUE
  /\ UNCHANGED <<round, report, overwroteReport>>

\* spec-review.ts review() (sameRoundLive + alreadyComplete + readReport/cleanup) — re-running --round r after human answered via hc send:
\* parses completed round-<r>.md, reaps terminal, clears blocked question, exits 0 (pass)
ResumeFinishedPass(r) ==
  /\ r \in Rounds
  /\ script = "exited_blocked"
  /\ r = round
  /\ term[r] = "finished"
  /\ report[r] = TRUE
  /\ script' = "done_pass"
  /\ failKind' = "none"
  /\ term' = [k \in Rounds |-> "none"]
  /\ lane' = "done"
  /\ questionOpen' = FALSE
  /\ UNCHANGED <<round, report, overwroteReport>>

\* spec-review.ts review() (sameRoundLive + alreadyComplete + readReport/cleanup) — re-running --round r after human answered via hc send:
\* parses completed round-<r>.md with P0/P1 findings, reaps terminal, clears blocked question, exits 10
ResumeFinishedFindings(r) ==
  /\ r \in Rounds
  /\ script = "exited_blocked"
  /\ r = round
  /\ term[r] = "finished"
  /\ report[r] = TRUE
  /\ script' = "done_findings"
  /\ failKind' = "none"
  /\ term' = [k \in Rounds |-> "none"]
  /\ lane' = "running"
  /\ questionOpen' = FALSE
  /\ UNCHANGED <<round, report, overwroteReport>>

\* spec-review.ts review() (report settled + readReport/cleanup/setLane) — reviewer passes, cleanupTerminal runs, setLane("done") clears blocked question
ReviewPasses ==
  /\ script = "waiting"
  /\ term[round] = "working"
  /\ script' = "done_pass"
  /\ failKind' = "none"
  /\ term' = [term EXCEPT ![round] = "none"]
  /\ overwroteReport' = (overwroteReport \/ report[round])
  /\ report' = [report EXCEPT ![round] = TRUE]
  /\ lane' = "done"
  /\ questionOpen' = FALSE
  /\ UNCHANGED round

\* spec-review.ts review() (report settled + readReport/cleanup/setLane) — reviewer finds P0/P1, cleanupTerminal runs, setLane("running") clears blocked question
ReviewHasFindings ==
  /\ script = "waiting"
  /\ term[round] = "working"
  /\ script' = "done_findings"
  /\ failKind' = "none"
  /\ term' = [term EXCEPT ![round] = "none"]
  /\ overwroteReport' = (overwroteReport \/ report[round])
  /\ report' = [report EXCEPT ![round] = TRUE]
  /\ lane' = "running"
  /\ questionOpen' = FALSE
  /\ UNCHANGED round

\* spec-review.ts review() (error / finished / idle / timeout branches) — error / exit or idle without report / 60m timeout -> cleanupTerminal + clear blocked question + fail(2)
ReviewErrorsOrTimesOut ==
  /\ script = "waiting"
  /\ term[round] = "working"
  /\ script' = "failed"
  /\ failKind' = "delivery_or_run"
  /\ term' = [term EXCEPT ![round] = "none"]
  /\ lane' = "failed"
  /\ questionOpen' = FALSE
  /\ UNCHANGED <<round, report, overwroteReport>>

\* spec-review.ts review() (status === "blocked" branch) — status === "blocked" -> docks in Herdr, atomically sets lane="blocked" + questionOpen, exits 3
ReviewBlocks ==
  /\ script = "waiting"
  /\ term[round] = "working"
  /\ script' = "exited_blocked"
  /\ failKind' = "none"
  /\ term' = [term EXCEPT ![round] = "blocked"]
  /\ lane' = "blocked"
  /\ questionOpen' = TRUE
  /\ UNCHANGED <<round, report, overwroteReport>>

\* spec-pr/SKILL.md "3. Review rounds" (exit code 3) — human or author answers blocked reviewer via hc send; reviewer finishes and writes round-<r>.md,
\* ready for the caller's resume call to reap it.
AnswerBlockedReviewer(r) ==
  /\ r \in Rounds
  /\ term[r] = "blocked"
  /\ term' = [term EXCEPT ![r] = "finished"]
  /\ overwroteReport' = (overwroteReport \/ report[r])
  /\ report' = [report EXCEPT ![r] = TRUE]
  /\ UNCHANGED <<script, failKind, round, lane, questionOpen>>

Done ==
  /\ \/ (script = "done_pass" /\ \A r \in Rounds : term[r] = "none")
     \/ (round = 2 /\ script \in {"done_findings", "failed"} /\ \A r \in Rounds : term[r] = "none")
  /\ UNCHANGED vars

Next ==
  \/ \E r \in Rounds :
       \/ StartDelivered(r)
       \/ StartDeliveryFailed(r)
       \/ ResumeStillBlocked(r)
       \/ ResumeFinishedPass(r)
       \/ ResumeFinishedFindings(r)
       \/ AnswerBlockedReviewer(r)
  \/ ReviewPasses
  \/ ReviewHasFindings
  \/ ReviewErrorsOrTimesOut
  \/ ReviewBlocks
  \/ Done

\* Weak fairness on resume/reap actions reflects spec-pr/SKILL.md "3. Review rounds", exit code 3 ("re-run the same --round <n> command").
Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ \A r \in Rounds : WF_vars(ResumeFinishedPass(r) \/ ResumeFinishedFindings(r))

TypeOK ==
  /\ script \in {"idle", "waiting", "done_pass", "done_findings", "exited_blocked", "failed"}
  /\ failKind \in {"none", "delivery_or_run", "name_collision"}
  /\ round \in 0..2
  /\ term \in [Rounds -> {"none", "working", "blocked", "finished"}]
  /\ report \in [Rounds -> BOOLEAN]
  /\ lane \in {"none", "verifying", "blocked", "running", "done", "failed"}
  /\ questionOpen \in BOOLEAN
  /\ overwroteReport \in BOOLEAN

RoundBoundRespected ==
  round \in 0..2

NoDuplicateReportOverwrite ==
  ~overwroteReport

NoLeakOnPassOrFindings ==
  (script \in {"done_pass", "done_findings"}) => \A r \in Rounds : term[r] = "none"

NoLeakOnDeliveryOrRunError ==
  (script = "failed" /\ failKind = "delivery_or_run") => \A r \in Rounds : term[r] = "none"

AtMostOneLiveReviewer ==
  Cardinality({ r \in Rounds : term[r] /= "none" }) <= 1

NoStaleBlockedQuestion ==
  (lane /= "blocked") => ~questionOpen

NoBlockedRetryNameCollision ==
  failKind /= "name_collision"

\* Updated promise (replacing transient-blind `term[r] /= "finished"`):
\*   1) Safety: no completed/failed exit leaves ANY finished terminal unreaped.
\*   2) Liveness: any blocked reviewer that finishes after human answer is eventually reaped.
NoUnreapedFinishedOnExit ==
  (script \in {"done_pass", "done_findings", "failed"}) => \A r \in Rounds : term[r] /= "finished"

FinishedReviewerEventuallyReaped ==
  \A r \in Rounds : (term[r] = "finished") ~> (term[r] = "none")

====
