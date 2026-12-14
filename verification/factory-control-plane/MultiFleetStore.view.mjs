export const title = "Multi-Fleet Per-File State Store & Reconcile";
export const colors = { start: "blue", live: "yellow", reconciled: "teal" };
export const state = (v) =>
  `f1(${v.f1Lane}${v.f1Question ? "+q" : ""}) f2(${v.f2Lane}) hc=${v.hcT1Live ? "live" : "dead"} rec=${v.recPc}`;
export const group = (v) =>
  v.f1Lane === "stale" ? "reconciled" : v.hcT1Live ? "live" : "start";
export const step = (a) => a;
