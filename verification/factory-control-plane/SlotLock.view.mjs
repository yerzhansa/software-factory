export const title = "Heavy-Run Slot Lock (MAX_SLOTS=2) With Crash Recovery";
export const colors = { waiting: "blue", active: "yellow", done: "teal" };
export const state = (v) =>
  `s1=${v.slotHolder?.[1] ?? "?"} s2=${v.slotHolder?.[2] ?? "?"} w=${JSON.stringify(v.workerState)}`;
export const group = (v) => {
  const vals = Object.values(v.workerState || {});
  if (vals.every((x) => x === "done" || x === "crashed")) return "done";
  if (vals.some((x) => x === "holding")) return "active";
  return "waiting";
};
export const step = (a) => a;
