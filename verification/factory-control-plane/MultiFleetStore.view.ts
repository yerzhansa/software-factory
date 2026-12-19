/** Variables of MultiFleetStore.tla that this view reads (one TLC state). */
export type MultiFleetStoreVars = {
  f1Lane: string;
  f1QState: string;
  qCond1: string;
  qCond2: string;
  f2Lane: string;
  hcT1Live: boolean;
  recPc: string;
};

export const title = "Multi-Fleet Per-File State Store, Lane & Question Reconcile";
export const colors: Record<string, string> = { start: "blue", live: "yellow", reconciled: "teal" };
export const state = (v: MultiFleetStoreVars): string =>
  `f1(${v.f1Lane},q=${v.f1QState}[${v.qCond1},${v.qCond2}]) f2(${v.f2Lane}) hc=${v.hcT1Live ? "live" : "dead"} rec=${v.recPc}`;
export const group = (v: MultiFleetStoreVars): string =>
  v.f1Lane === "stale" ? "reconciled" : v.hcT1Live ? "live" : "start";
export const step = (a: string): string => a;
