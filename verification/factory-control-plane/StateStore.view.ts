/** Variables of StateStore.tla that this view reads (one TLC state). */
export type StateStoreVars = {
  specPc: string;
  lanePc: string;
  ansPc: string;
  diskQ1: boolean;
  diskQ2: boolean;
  diskLane: string;
  diskAnswered: number;
};

export const title = "Shared fleet/state.json Concurrent Writes";

export const colors: Record<string, string> = {
  start: "blue",
  in_flight: "yellow",
  complete: "teal",
};

export const state = (v: StateStoreVars): string => {
  const doneCount =
    (v.specPc === "done" ? 1 : 0) +
    (v.lanePc === "done" ? 1 : 0) +
    (v.ansPc === "done" ? 1 : 0);
  const parts: string[] = [];
  if (v.diskQ1) parts.push("old-q");
  if (v.diskQ2) parts.push("gate");
  if (v.diskLane === "running") parts.push("lane");
  parts.push(`ans=${v.diskAnswered}`);
  const writers = [
    `g:${v.specPc[0]}`,
    `l:${v.lanePc[0]}`,
    `a:${v.ansPc[0]}`,
  ].join(" ");
  if (doneCount === 0 && v.specPc === "idle" && v.lanePc === "idle" && v.ansPc === "idle") {
    return "Initial (old-q open, ans=0)";
  }
  return `[${writers}] disk(${parts.join(", ")})`;
};

export const group = (v: StateStoreVars): string => {
  if (v.specPc === "idle" && v.lanePc === "idle" && v.ansPc === "idle") return "start";
  if (v.specPc === "done" && v.lanePc === "done" && v.ansPc === "done") return "complete";
  return "in_flight";
};

export const step = (action: string): string => {
  switch (action) {
    case "SpecReadyRead":
      return "spec-ready reads state file";
    case "SpecReadyWrite":
      return "spec-ready replaces state file";
    case "LaneSetRead":
      return "lane update reads state file";
    case "LaneSetWrite":
      return "lane update replaces state file";
    case "AnswerRead":
      return "answer reads state file";
    case "AnswerWrite":
      return "answer replaces state file";
    case "Done":
      return "all three writes finished";
    default:
      return action;
  }
};
