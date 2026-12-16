/** Variables of MilestoneHandoff.tla that this view reads (one TLC state). `pc` and `term` are indexed by run 1 and 2. */
export type MilestoneHandoffVars = { wsMode: string; pc: Record<number, string>; term: Record<number, string> };

export const title = "Milestone Handoff and Admission (next-milestone.ts + governor.ts)";

export const colors: Record<string, string> = {
  idle: "blue",
  running: "yellow",
  settled: "teal",
};

const shortSlot = (pc: string | undefined, term: string | undefined): string | undefined => {
  if (pc === "idle") return "idle";
  if (pc === "blocked_ws") return "blocked (gitAllowed:false)";
  if (pc === "gov_ok") return "gov ok";
  if (pc === "rejected") return "blocked by governor";
  if (pc === "delivered") return "prompt delivered";
  if (pc === "delivery_failed") return "prompt failed (live)";
  if (pc === "failed") return term === "live" ? "exited error (zombie live)" : "exited error (clean)";
  if (pc === "launched") return term === "live" ? "orchestrator live" : "orchestrator done";
  return pc;
};

export const state = (v: MilestoneHandoffVars): string => {
  if (v.wsMode === "personal_named") {
    return `Personal (--workspace): ${shortSlot(v.pc[1], v.term[1])}`;
  }
  if (v.wsMode === "personal_cwd_only") {
    return `Personal (--cwd only): ${shortSlot(v.pc[1], v.term[1])}`;
  }
  return `Code | R1: ${shortSlot(v.pc[1], v.term[1])} | R2: ${shortSlot(v.pc[2], v.term[2])}`;
};

export const group = (v: MilestoneHandoffVars): string => {
  if (v.pc[1] === "idle" && v.pc[2] === "idle") return "idle";
  const settled1 = ["blocked_ws", "rejected", "failed"].includes(v.pc[1] ?? "") || (v.pc[1] === "launched" && v.term[1] === "stopped");
  const settled2 = ["idle", "blocked_ws", "rejected", "failed"].includes(v.pc[2] ?? "") || (v.pc[2] === "launched" && v.term[2] === "stopped");
  if (settled1 && settled2) return "settled";
  return "running";
};

export const step = (action: string, from: MilestoneHandoffVars, to: MilestoneHandoffVars): string => {
  const which = from.pc[1] !== to.pc[1] || from.term[1] !== to.term[1] ? "run 1" : "run 2";
  switch (action) {
    case "WorkspaceGuardBlocks":
      return `${which}: workspace guard blocks spec-pr`;
    case "GovernorRejects":
      return `${which}: governor blocks on RAM or disk`;
    case "GovernorPasses":
      return `${which}: governor allows launch`;
    case "DuplicateGuardRejects":
      return `${which}: duplicate guard rejects launch`;
    case "HcLaunchDelivered":
      return `${which}: hc starts orchestrator and delivers prompt`;
    case "HcLaunchPromptFailed":
      return `${which}: hc starts terminal, prompt not delivered`;
    case "CleanupAndExitOnDeliveryFail":
      return `${which}: cleans up terminal and exits 2`;
    case "FinishLaunch":
      return `${which}: script docks tab and exits 0`;
    case "OrchestratorFinishes":
      return `${which}: orchestrator finishes milestone`;
    case "Done":
      return "handoff settled";
    default:
      return action;
  }
};
