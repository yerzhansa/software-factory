/** Variables of SpecReviewLifecycle.tla that this view reads (one TLC state). `term` is indexed by round 1 and 2. */
export type SpecReviewLifecycleVars = {
  script: string;
  round: number;
  term: Record<number, string>;
  questionOpen: boolean;
  lane: string;
  failKind: string;
};

export const title = "Spec Review Lifecycle (spec-review.ts)";

export const colors: Record<string, string> = {
  idle: "blue",
  waiting: "yellow",
  blocked: "orange",
  done: "teal",
  failed: "pink",
};

const termsSummary = (t: Record<number, string>): string => {
  const parts: string[] = [];
  if (t[1] !== "none") parts.push(`r1:${t[1]}`);
  if (t[2] !== "none") parts.push(`r2:${t[2]}`);
  return parts.length ? parts.join(" + ") : "no live reviewer";
};

export const state = (v: SpecReviewLifecycleVars): string => {
  const qTag = v.questionOpen && v.lane !== "blocked" ? " [stale question]" : "";
  if (v.script === "idle") return "Idle (no review started)";
  if (v.script === "waiting") return `Round ${v.round}: waiting (${termsSummary(v.term)})${qTag}`;
  if (v.script === "done_pass") return `Round ${v.round}: passed (${termsSummary(v.term)})${qTag}`;
  if (v.script === "done_findings") return `Round ${v.round}: findings (${termsSummary(v.term)})${qTag}`;
  if (v.script === "exited_blocked") return `Round ${v.round}: exited blocked (${termsSummary(v.term)})`;
  if (v.script === "failed") {
    const why = v.failKind === "name_collision" ? "name collision" : "run error";
    return `Round ${v.round}: failed ${why} (${termsSummary(v.term)})${qTag}`;
  }
  return v.script;
};

export const group = (v: SpecReviewLifecycleVars): string => {
  if (v.script === "idle") return "idle";
  if (v.script === "waiting") return "waiting";
  if (v.script === "exited_blocked") return "blocked";
  if (v.script === "done_pass" || v.script === "done_findings") return "done";
  return "failed";
};

export const step = (action: string, from: SpecReviewLifecycleVars, to: SpecReviewLifecycleVars): string => {
  switch (action) {
    case "StartNameCollision":
      return `start round ${to.round}: hc rejects duplicate name`;
    case "StartDelivered":
      return `start round ${to.round}: clean stale and launch reviewer`;
    case "StartDeliveryFailed":
      return `start round ${to.round}: prompt failed and cleaned up`;
    case "ResumeStillBlocked":
      return `resume round ${to.round}: still waiting for human`;
    case "ResumeFinishedPass":
      return `resume round ${to.round}: parse pass and reap reviewer`;
    case "ResumeFinishedFindings":
      return `resume round ${to.round}: parse findings and reap reviewer`;
    case "ReviewPasses":
      return `round ${from.round} passes and cleans up`;
    case "ReviewHasFindings":
      return `round ${from.round} finds P0/P1 and cleans up`;
    case "ReviewErrorsOrTimesOut":
      return `round ${from.round} errors/times out and cleans up`;
    case "ReviewBlocks":
      return `round ${from.round} blocks and script exits 3`;
    case "AnswerBlockedReviewer": {
      const r = from.term[1] !== to.term[1] ? 1 : 2;
      return `human answers round ${r}, reviewer finishes alone`;
    }
    case "Done":
      return "review loop finished";
    default:
      return action;
  }
};
