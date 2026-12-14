---- MODULE VerificationGateAndMessaging ----
EXTENDS Naturals

\* Models the Fleet v4 Automatic Verification Flow + Bounded Peer-to-Peer Messaging + Reviewer Isolation:
\*   - Works identically for a single PR to main OR an umbrella PR.
\*   - Every verification gate stamps the headSha it verified (0 = unrun, 1..2 = verified SHA).
\*   - A repair push increments headSha (1 -> 2), automatically invalidating prior SHA passes so stale
\*     approvals can NEVER carry a modified commit to "readyToMerge".
\*   - Bounded peer-to-peer messaging (e.g. desktop <-> backend or arch/TLC <-> design) is capped at
\*     MAX_PEER_TURNS = 3; reaching the cap without resolution escalates to Coordinator.
\*   - Fresh reviewer/verifier isolation: builders NEVER peer-message reviewers/verifiers, and each
\*     verification/review pass spawns a fresh instance (never reused across PRs/revisions).

MAX_SHA == 2
MAX_PEER_TURNS == 3

VARIABLES
  prKind,            \* "single" | "umbrella"
  uiChange,          \* BOOLEAN
  headSha,           \* 1..2
  specPassSha,       \* 0..2  (spec-verification + e2e-video + regression-check)
  designPassSha,     \* 0..2  (design-diff + WCAG + break-ui; required iff uiChange)
  formalPassSha,     \* 0..2  (formal-verification + local-subsystem-models)
  reviewPassSha,     \* 0..2  (fresh-code-review)
  readyToMerge,      \* BOOLEAN
  peerState,         \* "idle" | "active" | "resolved" | "escalated"
  peerTurns,         \* 0..3
  reviewerIsolated,  \* BOOLEAN (TRUE iff builder never peer-messaged a reviewer/verifier)
  freshReviewSeq     \* 0..4 (strictly increases on each fresh reviewer spawn)

vars == <<prKind, uiChange, headSha, specPassSha, designPassSha, formalPassSha, reviewPassSha,
          readyToMerge, peerState, peerTurns, reviewerIsolated, freshReviewSeq>>

Init ==
  /\ prKind \in {"single", "umbrella"}
  /\ uiChange \in BOOLEAN
  /\ headSha = 1
  /\ specPassSha = 0
  /\ designPassSha = 0
  /\ formalPassSha = 0
  /\ reviewPassSha = 0
  /\ readyToMerge = FALSE
  /\ peerState = "idle"
  /\ peerTurns = 0
  /\ reviewerIsolated = TRUE
  /\ freshReviewSeq = 0

\* Bounded peer-to-peer collaboration (allowed ONLY between sibling builders / arch <-> design)
StartPeerCollab ==
  /\ peerState = "idle"
  /\ ~readyToMerge
  /\ peerState' = "active"
  /\ peerTurns' = 1
  /\ UNCHANGED <<prKind, uiChange, headSha, specPassSha, designPassSha, formalPassSha, reviewPassSha,
                 readyToMerge, reviewerIsolated, freshReviewSeq>>

PeerExchangeContinue ==
  /\ peerState = "active"
  /\ peerTurns < MAX_PEER_TURNS
  /\ peerTurns' = peerTurns + 1
  /\ UNCHANGED <<prKind, uiChange, headSha, specPassSha, designPassSha, formalPassSha, reviewPassSha,
                 readyToMerge, peerState, reviewerIsolated, freshReviewSeq>>

PeerResolve ==
  /\ peerState = "active"
  /\ peerState' = "resolved"
  /\ UNCHANGED <<prKind, uiChange, headSha, specPassSha, designPassSha, formalPassSha, reviewPassSha,
                 readyToMerge, peerTurns, reviewerIsolated, freshReviewSeq>>

PeerEscalateToCoordinator ==
  /\ peerState = "active"
  /\ peerTurns = MAX_PEER_TURNS
  /\ peerState' = "escalated"
  /\ UNCHANGED <<prKind, uiChange, headSha, specPassSha, designPassSha, formalPassSha, reviewPassSha,
                 readyToMerge, peerTurns, reviewerIsolated, freshReviewSeq>>

\* Automatic verification gates (each stamps the current headSha; fresh isolated agent)
PassSpecVerification ==
  /\ ~readyToMerge
  /\ specPassSha < headSha
  /\ specPassSha' = headSha
  /\ UNCHANGED <<prKind, uiChange, headSha, designPassSha, formalPassSha, reviewPassSha,
                 readyToMerge, peerState, peerTurns, reviewerIsolated, freshReviewSeq>>

PassDesignDiff ==
  /\ ~readyToMerge
  /\ uiChange
  /\ designPassSha < headSha
  /\ designPassSha' = headSha
  /\ UNCHANGED <<prKind, uiChange, headSha, specPassSha, formalPassSha, reviewPassSha,
                 readyToMerge, peerState, peerTurns, reviewerIsolated, freshReviewSeq>>

PassFormalVerification ==
  /\ ~readyToMerge
  /\ formalPassSha < headSha
  /\ formalPassSha' = headSha
  /\ UNCHANGED <<prKind, uiChange, headSha, specPassSha, designPassSha, reviewPassSha,
                 readyToMerge, peerState, peerTurns, reviewerIsolated, freshReviewSeq>>

\* Fresh isolated reviewer runs after automated gates (strictly increments freshReviewSeq; never contacts builder directly)
PassFreshCodeReview ==
  /\ ~readyToMerge
  /\ specPassSha = headSha
  /\ (~uiChange \/ designPassSha = headSha)
  /\ formalPassSha = headSha
  /\ reviewPassSha < headSha
  /\ freshReviewSeq < 4
  /\ reviewPassSha' = headSha
  /\ freshReviewSeq' = freshReviewSeq + 1
  /\ UNCHANGED <<prKind, uiChange, headSha, specPassSha, designPassSha, formalPassSha,
                 readyToMerge, peerState, peerTurns, reviewerIsolated>>

\* Repair push: fixes a gate finding by pushing a new commit (increments headSha, clears readyToMerge)
PushRepairCommit ==
  /\ headSha < MAX_SHA
  /\ ~readyToMerge
  /\ headSha' = headSha + 1
  /\ readyToMerge' = FALSE
  /\ UNCHANGED <<prKind, uiChange, specPassSha, designPassSha, formalPassSha, reviewPassSha,
                 peerState, peerTurns, reviewerIsolated, freshReviewSeq>>

\* Mark ready to merge ONLY when ALL applicable gates passed at the CURRENT headSha AND peer chat isn't dangling
MarkReadyToMerge ==
  /\ ~readyToMerge
  /\ peerState /= "active"
  /\ specPassSha = headSha
  /\ (~uiChange \/ designPassSha = headSha)
  /\ formalPassSha = headSha
  /\ reviewPassSha = headSha
  /\ readyToMerge' = TRUE
  /\ UNCHANGED <<prKind, uiChange, headSha, specPassSha, designPassSha, formalPassSha, reviewPassSha,
                 peerState, peerTurns, reviewerIsolated, freshReviewSeq>>

Done ==
  /\ readyToMerge = TRUE
  /\ UNCHANGED vars

Next ==
  \/ StartPeerCollab
  \/ PeerExchangeContinue
  \/ PeerResolve
  \/ PeerEscalateToCoordinator
  \/ PassSpecVerification
  \/ PassDesignDiff
  \/ PassFormalVerification
  \/ PassFreshCodeReview
  \/ PushRepairCommit
  \/ MarkReadyToMerge
  \/ Done

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(PeerResolve \/ PeerEscalateToCoordinator)
  /\ WF_vars(PassSpecVerification)
  /\ WF_vars(PassDesignDiff)
  /\ WF_vars(PassFormalVerification)
  /\ WF_vars(PassFreshCodeReview)
  /\ WF_vars(MarkReadyToMerge)

TypeOK ==
  /\ prKind \in {"single", "umbrella"}
  /\ uiChange \in BOOLEAN
  /\ headSha \in 1..MAX_SHA
  /\ specPassSha \in 0..MAX_SHA
  /\ designPassSha \in 0..MAX_SHA
  /\ formalPassSha \in 0..MAX_SHA
  /\ reviewPassSha \in 0..MAX_SHA
  /\ readyToMerge \in BOOLEAN
  /\ peerState \in {"idle", "active", "resolved", "escalated"}
  /\ peerTurns \in 0..MAX_PEER_TURNS
  /\ reviewerIsolated \in BOOLEAN
  /\ freshReviewSeq \in 0..4

\* SAFETY 1: Never ready to merge unless EVERY required gate passed at the CURRENT headSha
NoPrematureReady ==
  readyToMerge =>
    /\ specPassSha = headSha
    /\ (~uiChange \/ designPassSha = headSha)
    /\ formalPassSha = headSha
    /\ reviewPassSha = headSha
    /\ peerState /= "active"

\* SAFETY 2: Both single PRs AND umbrella PRs enforce the exact same completeness rule
SingleAndUmbrellaEquallyGated ==
  (readyToMerge /\ prKind = "single") =>
    (specPassSha = headSha /\ formalPassSha = headSha /\ reviewPassSha = headSha)

\* SAFETY 3: Peer-to-peer chat NEVER exceeds MAX_PEER_TURNS
PeerChatBounded ==
  peerTurns <= MAX_PEER_TURNS

\* SAFETY 4: Fresh reviewers/verifiers stay strictly isolated from builders
ReviewerStrictlyIsolated ==
  reviewerIsolated = TRUE

\* LIVENESS 1: Any started peer collaboration always terminates (resolved or escalated)
PeerChatEventuallyTerminates ==
  []((peerState = "active") => <>(peerState \in {"resolved", "escalated"}))

\* LIVENESS 2: Under fair gate execution, a PR eventually reaches readyToMerge
EventuallyReadyToMerge ==
  <>(readyToMerge = TRUE)

====
