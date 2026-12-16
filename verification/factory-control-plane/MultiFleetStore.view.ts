/** Variables of MultiFleetStore.tla that this view reads (one TLC state). */
export type MultiFleetStoreVars = { f1Lane: string; f1Question: boolean; f2Lane: string; hcT1Live: boolean; recPc: string };

export const title = "Multi-Fleet Per-File State Store & Reconcile";
export const colors: Record<string, string> = { start: "blue", live: "yellow", reconciled: "teal" };
export const state = (v: MultiFleetStoreVars): string =>
  `f1(${v.f1Lane}${v.f1Question ? "+q" : ""}) f2(${v.f2Lane}) hc=${v.hcT1Live ? "live" : "dead"} rec=${v.recPc}`;
export const group = (v: MultiFleetStoreVars): string =>
  v.f1Lane === "stale" ? "reconciled" : v.hcT1Live ? "live" : "start";
export const step = (a: string): string => a;
